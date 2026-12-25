// Owns the one bridge process of a mapped workspace (`roam-bridge` in the plugins repository). It
// starts with the first request, and again after it ended; a request it had taken is never sent a
// second time. Roam itself has its own owner (roam-selected-host.ts).
import { spawn, type ChildProcess } from 'node:child_process'

import type { RoamAnswer, RoamSession } from '../local-agent/roam-routes'
import { withTelemetryOptOut } from '../telemetry-opt-out'

const PROTOCOL = 1
const MAX_LINE = 8 * 1024 * 1024
const READY_MS = 45_000
/** Longer than the bridge's own six seconds to leave. */
const EXIT_MS = 8_000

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
    authority?: 'own_account'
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

/** Lets the bridge end by itself, and ends it when it does not. */
function leave(child: ChildProcess): void {
  if (gone(child)) return
  child.stdin?.end()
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
  }>
): RoamSession & Readonly<{ close: () => Promise<void> }> {
  let link: Link | undefined
  let opening: Promise<Link | undefined> | undefined
  let closed = false
  let sequence = 0
  const children = new Set<ChildProcess>()

  function write(to: Link, value: unknown): void {
    if (to.child.stdin?.writable) to.child.stdin.write(`${JSON.stringify(value)}\n`)
  }

  function lose(lost: Link, reason?: string): void {
    if (link === lost) link = undefined
    leave(lost.child)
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

    const line = (bytes: Buffer) => {
      const frame = record(JSON.parse(bytes.toString('utf8')))
      const greeting = record(frame?.ready)
      const farewell = record(frame?.closed)
      if (greeting) ready.resolve(greeting.protocol === PROTOCOL)
      else if (farewell) {
        reason = String(farewell.code)
        options.onClosed?.(reason)
      } else if (frame) take(next, frame)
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
    /** Resolves once every bridge process has ended. */
    async close() {
      closed = true
      if (link) lose(link)
      for (const child of children) leave(child)
      await opening
      await Promise.all(
        [...children].map(
          (child) =>
            new Promise<void>((resolve) => {
              if (gone(child)) resolve()
              else child.once('close', () => resolve())
            })
        )
      )
    },
  }
}
