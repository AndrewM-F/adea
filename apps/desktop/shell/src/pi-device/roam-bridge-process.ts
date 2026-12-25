// Owns the one bridge process of a mapped workspace (`roam-bridge` in the plugins repository). It
// starts with the first request, and again after it ended; a request it had taken is never sent a
// second time. Roam itself has its own owner (roam-selected-host.ts).
import { spawn, type ChildProcess } from 'node:child_process'

import type { RoamAnswer, RoamSession } from '../local-agent/roam-routes'
import { withTelemetryOptOut } from '../telemetry-opt-out'

const PROTOCOL = 1
const MAX_LINE = 8 * 1024 * 1024
/** Longer than a bridge takes to wait for an earlier one, connect to a Roam that is busy starting,
 * and stop what that Roam still ran. */
const READY_MS = 120_000
/** Longer than the bridge takes to stop every run and then Roam. */
const EXIT_MS = 75_000
/** How long a bridge may look for its Roam. One that came back at once is found again; one that
 * started again may be on another port, which only a new target knows. */
const LOST_MS = 3_000

type RoamBridgeTarget = Readonly<{
  /** The release's own Node and the bridge file. */
  command: readonly [string, ...string[]]
  cwd: string
  env: Readonly<Record<string, string>>
  open: Readonly<{
    port: number
    credential: string
    nativeWorkspaceId: string
    /** Who pays for runs, from the desktop's own state. Left out, no run can be started. */
    authority?: 'own_account' | 'workspace_endpoint'
    /** The person's soft limit, and the file that keeps the count. */
    spend?: Readonly<{ capUsd: number; file: string }>
    /** What the release's Node runs to stop this Roam, once the bridge has stopped every run. */
    stop: readonly string[]
    /** One file for this Roam, the same for every bridge. A bridge that finds another one still
     * stopping it waits, and then ends as `unavailable`: that Roam is gone. */
    claim: string
    /** Goes on with the runs it finds. Only true for a bridge that follows one of this process. */
    takeOver?: true
  }>
  /** Whether the scope, the instance and its launch are still those this target was made for. */
  current: () => boolean
}>

type Request = Readonly<{
  watch: boolean
  event: (value: unknown) => void
  done: (answer: RoamAnswer | undefined) => void
}>
type Link = Readonly<{
  child: ChildProcess
  target: RoamBridgeTarget
  requests: Map<string, Request>
}>

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
const unavailable = (reason?: string): RoamAnswer => ({
  error: { code: 'unavailable', ...(reason ? { reason } : {}) },
})
const gone = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null

/** Lets the bridge end by itself, and ends it when it does not. The end of stdin tells it to stop
 * every run and Roam, as it does when this process dies; `keep` leaves both to the next bridge. */
function leave(child: ChildProcess, keep = false): void {
  if (gone(child) || child.stdin?.writableEnded) return
  child.stdin?.end(keep ? '{"keep":true}\n' : undefined)
  const timer = setTimeout(() => child.kill('SIGKILL'), EXIT_MS)
  child.once('exit', () => clearTimeout(timer))
}

/** @public Started by the desktop's Roam owner, for the workspace it has mapped. */
export function createRoamBridgeProcess(
  options: Readonly<{
    /** Resolves what to start, or undefined while Roam is not ready. */
    target: () => Promise<RoamBridgeTarget | undefined>
    /** The bridge's own reason for ending; `signed_out` needs a new sign-in. */
    onClosed?: (code: string) => void
    readyMs?: number
    lostMs?: number
  }>
): RoamSession &
  Readonly<{
    /** Ends this bridge and leaves Roam running: the next request opens another with a new target. */
    replace: () => void
    /** Stops every run, then Roam. False when that was not confirmed. */
    close: () => Promise<boolean>
  }> {
  let link: Link | undefined
  let opening: Promise<Link | undefined> | undefined
  let closed = false
  let sequence = 0
  const children = new Set<ChildProcess>()

  function write(to: Link, value: unknown): void {
    if (to.child.stdin?.writable) to.child.stdin.write(`${JSON.stringify(value)}\n`)
  }

  function lose(lost: Link, reason?: string, keep = false): void {
    if (link === lost) link = undefined
    leave(lost.child, keep)
    const requests = [...lost.requests.values()]
    lost.requests.clear()
    for (const { done } of requests) done(unavailable(reason))
  }

  function take(from: Link, frame: Record<string, unknown>): void {
    const { id } = frame
    const request = typeof id === 'string' ? from.requests.get(id) : undefined
    if (typeof id !== 'string' || !request) return
    // An answer read for another scope or an older launch must not reach the window.
    if (!from.target.current()) return lose(from)
    if ('event' in frame) return request.event(frame.event)
    from.requests.delete(id)
    const error = record(frame.error)
    if (!error) return request.done(frame.end === true ? undefined : { ok: frame.ok ?? null })
    const { code, reason } = error
    request.done({
      error: { code: String(code), ...(typeof reason === 'string' ? { reason } : {}) },
    })
  }

  async function start(): Promise<Link | undefined> {
    const target = await options.target()
    if (!target || closed || !target.current()) return undefined
    const [program, ...args] = target.command
    const child = spawn(program, args, {
      cwd: target.cwd,
      env: withTelemetryOptOut(target.env),
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    })
    children.add(child)
    const next: Link = { child, target, requests: new Map() }
    const ready = Promise.withResolvers<boolean>()
    const timer = setTimeout(() => ready.resolve(false), options.readyMs ?? READY_MS)
    let reason: string | undefined
    let parts: Buffer[] = []
    let size = 0
    let lost: ReturnType<typeof setTimeout> | undefined
    const found = () => {
      clearTimeout(lost)
      lost = undefined
    }

    const line = (bytes: Buffer) => {
      const frame = record(JSON.parse(bytes.toString('utf8')))
      const greeting = record(frame?.ready)
      const farewell = record(frame?.closed)
      if (greeting) ready.resolve(greeting.protocol === PROTOCOL)
      else if (farewell) {
        reason = String(farewell.code)
        options.onClosed?.(reason)
      } else if (frame?.connection === 'reconnecting')
        // What Roam still runs goes on: the next bridge takes it over.
        lost ??= setTimeout(() => lose(next, undefined, true), options.lostMs ?? LOST_MS)
      else if (frame?.connection === 'connected') found()
      else if (frame) take(next, frame)
    }
    child.stdout?.on('data', (chunk: Buffer) => {
      let from = 0
      try {
        for (let at = chunk.indexOf(10); at >= 0; at = chunk.indexOf(10, from)) {
          const whole = Buffer.concat([...parts, chunk.subarray(from, at)])
          parts = []
          size = 0
          from = at + 1
          line(whole)
        }
      } catch {
        child.kill('SIGKILL')
        return
      }
      const rest = chunk.subarray(from)
      size += rest.length
      if (size > MAX_LINE) child.kill('SIGKILL')
      else if (rest.length > 0) parts.push(rest)
    })
    // Writing to a process that just ended fails here; its end is handled below.
    child.stdin?.on('error', () => {})
    const over = () => {
      found()
      children.delete(child)
      ready.resolve(false)
      lose(next, reason)
    }
    child.once('error', over)
    child.once('close', over)

    write(next, { open: target.open })
    const accepted = await ready.promise
    clearTimeout(timer)
    if (!accepted || closed || gone(child) || !target.current()) {
      leave(child)
      return undefined
    }
    link = next
    return next
  }

  async function connect(): Promise<Link | undefined> {
    if (closed) return undefined
    if (link && !link.target.current()) lose(link)
    if (link) return link
    opening ??= start()
      .catch(() => undefined)
      .finally(() => {
        opening = undefined
      })
    return opening
  }

  /** Sends one request and returns what stops it. `done` is not called after a stop. */
  function run(op: string, input: unknown, request: Request): () => void {
    let stopped = false
    let sent: { to: Link; id: string } | undefined
    const begin = async () => {
      const to = await connect()
      if (stopped) return
      if (!to) return request.done(unavailable())
      sequence += 1
      const id = String(sequence)
      sent = { to, id }
      to.requests.set(id, request)
      write(to, { id, op, input: input ?? {}, ...(request.watch ? { watch: true } : {}) })
    }
    void begin()
    return () => {
      stopped = true
      if (sent?.to.requests.delete(sent.id)) write(sent.to, { id: sent.id, cancel: true })
    }
  }

  return {
    async call(op, input, signal) {
      const cancelled: RoamAnswer = { error: { code: 'cancelled' } }
      if (signal.aborted) return cancelled
      const { promise, resolve } = Promise.withResolvers<RoamAnswer>()
      const stop = run(op, input, {
        watch: false,
        event: () => {},
        done: (answer) => resolve(answer ?? { ok: null }),
      })
      const abort = () => {
        stop()
        resolve(cancelled)
      }
      signal.addEventListener('abort', abort, { once: true })
      try {
        return await promise
      } finally {
        signal.removeEventListener('abort', abort)
      }
    },
    watch(op, input, { event, end }) {
      return run(op, input, {
        watch: true,
        event,
        done: (answer) => end(answer && 'error' in answer ? answer.error : undefined),
      })
    },
    replace() {
      if (link) lose(link, undefined, true)
    },
    async close() {
      closed = true
      if (link) lose(link)
      for (const child of children) leave(child)
      await opening
      const codes = await Promise.all(
        [...children].map(
          (child) =>
            new Promise<number | null>((resolve) => {
              if (gone(child)) resolve(child.exitCode)
              else child.once('close', resolve)
            })
        )
      )
      return codes.every((code) => code === 0)
    },
  }
}
