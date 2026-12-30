/*
 * Off-main-thread diff render boundary (#677 — the last open #399 residue
 * box). The Dev View bundle now owns one module worker that groups and
 * renders large diff pages; the client model in this file is the boundary's
 * contract:
 *
 * - the worker is constructed lazily through an injectable factory, so model
 *   tests drive success, error, timeout and refusal cases without a DOM;
 * - the page crosses the boundary as compact strings and primitive arrays
 *   (`encodeDiffRenderRequest`), not one cloned object per hunk and line;
 * - a worker that cannot be constructed, errors mid-flight, misses its
 *   deadline, or replies with a malformed frame degrades EXACTLY ONCE to the
 *   typed main-thread path — the same pure compute, so the fallback result is
 *   byte-identical to the worker's;
 * - `render` always resolves. There is no silent hang and no unhandled
 *   rejection: every failure lands in a typed outcome the surface can state.
 */
import type { DiffHunk } from '@adea-ai/types/dev-runtime'
import type { DiffRenderReply, DiffRenderRequest, RenderedFileGroup } from './diff-render-protocol'
import { encodeDiffRenderRequest, isDiffRenderReply } from './diff-render-protocol'
import type { RenderedDiffLine } from './source-control-model'

export type { DiffRenderReply, DiffRenderRequest, RenderedFileGroup } from './diff-render-protocol'

function diffPrefix(kind: 'context' | 'add' | 'delete'): string {
  return kind === 'add' ? '+' : kind === 'delete' ? '-' : ' '
}

/** The pure compute for a structured page: group the page into per-file hunk
 *  lists and render each hunk's line payload under the budget. Shared by the
 *  main-thread fallback and tests as the exact result the worker must match. */
export function computeDiffRender(request: {
  hunks: readonly DiffHunk[]
  budgetLines: number
}): readonly RenderedFileGroup[] {
  const { hunks, budgetLines } = request
  const maxLines = Math.max(0, budgetLines - 1)
  const groups = new Map<string, RenderedFileGroup['hunks'][number][]>()
  for (let index = 0; index < hunks.length; index += 1) {
    const hunk = hunks[index]!
    const lines = hunk.lines
    const take = Math.min(lines.length, maxLines)
    const rendered: RenderedDiffLine[] = []
    for (let at = 0; at < take; at += 1) {
      const line = lines[at]!
      rendered.push({
        kind: line.kind,
        text: `${diffPrefix(line.kind)}${line.text}`,
      })
    }
    const entry = {
      index,
      lines: rendered,
      truncated: lines.length + 1 > budgetLines,
    }
    const path = hunk.path.relativePath
    const group = groups.get(path)
    if (group) group.push(entry)
    else groups.set(path, [entry])
  }
  const files: RenderedFileGroup[] = []
  for (const [path, group] of groups) files.push({ path, hunks: group })
  return files
}

/** The first `count` newline-separated lines of an encoded hunk body. */
function takeBodyLines(body: string, count: number): string {
  if (count <= 0) return ''
  let at = 0
  for (let line = 1; line < count; line += 1) {
    const newline = body.indexOf('\n', at)
    if (newline < 0) return body
    at = newline + 1
  }
  const end = body.indexOf('\n', at)
  return end < 0 ? body : body.slice(0, end)
}

/** The worker's pure compute over the compact wire request: groups hunks by
 *  path in first-seen order and truncates each body without expanding the
 *  lines to objects. `decodeDiffRenderReply` on the main thread produces the
 *  exact same `RenderedFileGroup[]` as `computeDiffRender`. */
export function renderDiffWire(request: DiffRenderRequest): DiffRenderReply {
  const { id, budgetLines, paths, hunkPaths, hunkLineCounts, bodies } = request
  const maxLines = Math.max(0, budgetLines - 1)
  const groupOfPath = new Map<number, number>()
  const groups: number[][] = []
  for (let index = 0; index < hunkPaths.length; index += 1) {
    const pathId = hunkPaths[index]!
    let group = groupOfPath.get(pathId)
    if (group === undefined) {
      group = groups.length
      groupOfPath.set(pathId, group)
      groups.push([])
    }
    groups[group]!.push(index)
  }
  const outPaths: string[] = []
  const hunkCounts: number[] = []
  const indices: number[] = []
  const truncated: boolean[] = []
  const outBodies: string[] = []
  for (const members of groups) {
    outPaths.push(paths[hunkPaths[members[0]!]!]!)
    hunkCounts.push(members.length)
    for (const index of members) {
      const count = hunkLineCounts[index]!
      indices.push(index)
      truncated.push(count + 1 > budgetLines)
      const body = bodies[index]!
      outBodies.push(count <= maxLines ? body : takeBodyLines(body, maxLines))
    }
  }
  return {
    id,
    ok: true,
    paths: outPaths,
    hunkCounts,
    indices,
    truncated,
    bodies: outBodies,
  }
}

function splitBodyLines(body: string): readonly RenderedDiffLine[] {
  if (body.length === 0) return []
  const lines: RenderedDiffLine[] = []
  let start = 0
  for (;;) {
    const end = body.indexOf('\n', start)
    const text = end < 0 ? body.slice(start) : body.slice(start, end)
    const first = text.charCodeAt(0)
    lines.push({
      kind: first === 43 ? 'add' : first === 45 ? 'delete' : 'context',
      text,
    })
    if (end < 0) break
    start = end + 1
  }
  return lines
}

/** Expands a validated worker reply into the pane's exact rendered payload. */
export function decodeDiffRenderReply(
  reply: Extract<DiffRenderReply, { ok: true }>
): readonly RenderedFileGroup[] {
  const { paths, hunkCounts, indices, truncated, bodies } = reply
  const files: RenderedFileGroup[] = []
  let flat = 0
  for (let file = 0; file < paths.length; file += 1) {
    const count = hunkCounts[file]!
    const hunks: RenderedFileGroup['hunks'][number][] = []
    for (let hunk = 0; hunk < count; hunk += 1) {
      hunks.push({
        index: indices[flat]!,
        lines: splitBodyLines(bodies[flat]!),
        truncated: truncated[flat]!,
      })
      flat += 1
    }
    files.push({ path: paths[file]!, hunks })
  }
  return files
}

/** How the last render was actually produced. `worker` is the off-thread
 *  path; `main-thread` is the typed degraded fallback (worker unavailable,
 *  errored, timed out, or refused). */
type DiffRenderMode = 'worker' | 'main-thread'

export type DiffRenderOutcome = Readonly<{
  files: readonly RenderedFileGroup[]
  mode: DiffRenderMode
}>

/** The minimal worker surface the model needs. Duck-typed so tests and the
 *  production `Worker` wrapper share one shape (no DOM required). Replies
 *  arrive untyped: the model structurally validates every frame itself. */
export type DiffWorkerHandle = Readonly<{
  post(message: DiffRenderRequest): void
  onReply(handler: (reply: unknown) => void): void
  onError(handler: (error: unknown) => void): void
  terminate(): void
}>

export type DiffWorkerFactory = () => DiffWorkerHandle | undefined

/** Wraps a real module `Worker` into the duck-typed handle. Exported so the
 *  pane's default factory stays one line and tests never touch `Worker`. */
function wrapBrowserWorker(worker: Worker): DiffWorkerHandle {
  // Worker.postMessage takes no targetOrigin (that parameter belongs to
  // Window.postMessage); the bound reference keeps that semantics in one place.
  const postMessage = worker.postMessage.bind(worker)
  return {
    post: (message) => postMessage(message),
    onReply: (handler) => {
      worker.addEventListener('message', (event: MessageEvent) => {
        handler(event.data)
      })
    },
    onError: (handler) => {
      worker.addEventListener('error', (event: ErrorEvent) => {
        handler(event.error ?? event.message)
        event.preventDefault()
      })
    },
    terminate: () => worker.terminate(),
  }
}

function defaultDiffWorkerFactory(): DiffWorkerHandle | undefined {
  try {
    return wrapBrowserWorker(
      new Worker(new URL('./diff-render.worker.ts', import.meta.url), { type: 'module' })
    )
  } catch {
    // Construction can throw (CSP, no Worker on the platform): the typed
    // degraded path answers instead.
    return undefined
  }
}

/** The deadline a worker has to answer one diff page before the model
 *  degrades to the main thread. Long enough for page-sized diffs, short
 *  enough that a wedged worker can never hang a pane. */
const DIFF_RENDER_TIMEOUT_MS = 4_000

/** The main-thread answer: the same pure compute the worker runs. */
function renderOnMainThread(hunks: readonly DiffHunk[], budgetLines: number): DiffRenderOutcome {
  return { files: computeDiffRender({ hunks, budgetLines }), mode: 'main-thread' }
}

export type DiffRenderModel = Readonly<{
  render(hunks: readonly DiffHunk[], budgetLines?: number): Promise<DiffRenderOutcome>
  /** How the most recent render was produced, or the current degradation. */
  mode(): DiffRenderMode
  dispose(): void
}>

export function createDiffRenderModel(options?: {
  spawnWorker?: DiffWorkerFactory
  timeoutMs?: number
}): DiffRenderModel {
  const spawnWorker = options?.spawnWorker ?? defaultDiffWorkerFactory
  const timeoutMs = options?.timeoutMs ?? DIFF_RENDER_TIMEOUT_MS

  let worker: DiffWorkerHandle | undefined
  let degraded = false
  let currentMode: DiffRenderMode = 'worker'
  let nextRequestId = 0
  let disposed = false

  const pending = new Map<
    number,
    {
      resolve: (outcome: DiffRenderOutcome) => void
      timer: ReturnType<typeof setTimeout>
      hunks: readonly DiffHunk[]
      budgetLines: number
    }
  >()

  /** A worker that failed (error, refusal, malformed frame) is terminated and
   *  never retried; every waiter — current and future — is answered from the
   *  typed main-thread path. */
  function degrade(): void {
    degraded = true
    currentMode = 'main-thread'
    if (worker) {
      try {
        worker.terminate()
      } catch {
        // Termination is best-effort; the degraded path is already live.
      }
      worker = undefined
    }
  }

  /** Resolves every in-flight request from the fallback. Map iteration is
   *  deletion-safe for the entry being visited, and degrade has already
   *  stopped new arrivals when this runs. */
  function flushPendingToMainThread(): void {
    for (const [id, waiting] of pending) {
      pending.delete(id)
      clearTimeout(waiting.timer)
      waiting.resolve(renderOnMainThread(waiting.hunks, waiting.budgetLines))
    }
  }

  function ensureWorker(): DiffWorkerHandle | undefined {
    if (degraded || disposed) return undefined
    if (worker) return worker
    const created = spawnWorker()
    if (!created) {
      degrade()
      return undefined
    }
    created.onReply((raw) => {
      if (!isDiffRenderReply(raw)) {
        // A malformed frame means whatever answered is not the render worker.
        degrade()
        flushPendingToMainThread()
        return
      }
      const reply = raw
      const waiting = pending.get(reply.id)
      if (!waiting) return
      pending.delete(reply.id)
      clearTimeout(waiting.timer)
      if (reply.ok) {
        currentMode = 'worker'
        waiting.resolve({ files: decodeDiffRenderReply(reply), mode: 'worker' })
      } else {
        // The worker refused the page: degrade once, answer on the thread.
        degrade()
        waiting.resolve(renderOnMainThread(waiting.hunks, waiting.budgetLines))
      }
    })
    created.onError(() => {
      degrade()
      flushPendingToMainThread()
    })
    worker = created
    return worker
  }

  function render(hunks: readonly DiffHunk[], budgetLines = 4_000): Promise<DiffRenderOutcome> {
    const id = nextRequestId++
    const target = ensureWorker()
    if (disposed || !target) return Promise.resolve(renderOnMainThread(hunks, budgetLines))
    const request = encodeDiffRenderRequest(id, hunks, budgetLines)
    return new Promise<DiffRenderOutcome>((resolve) => {
      const timer = setTimeout(() => {
        // A wedged worker degrades the boundary permanently; this request
        // still answers, from the main thread, at the deadline.
        if (pending.delete(id)) {
          degrade()
          resolve(renderOnMainThread(hunks, budgetLines))
        }
      }, timeoutMs)
      pending.set(id, { resolve, timer, hunks, budgetLines })
      try {
        target.post(request)
      } catch {
        if (pending.delete(id)) {
          clearTimeout(timer)
          degrade()
          resolve(renderOnMainThread(hunks, budgetLines))
        }
      }
    })
  }

  return {
    render,
    mode: () => currentMode,
    dispose() {
      disposed = true
      degrade()
      // Dispose never strands a caller: in-flight renders answer from the
      // main-thread path so no await hangs after teardown.
      flushPendingToMainThread()
      pending.clear()
    },
  }
}
