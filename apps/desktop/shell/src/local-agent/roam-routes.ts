// `/v1/workspaces/<id>/roam/*`: this machine's Roam, for the window. A watch's events wait here
// until the window's `next` request collects them, so any carrier of a request can serve them.
import type { LocalAgentResponse } from '../../../../../packages/api-client/src/local-agent'
import type { RoamFailure, RoamFrame } from '../../../../../packages/api-client/src/roam'

export type RoamAnswer = Readonly<{ ok: unknown }> | RoamFailure

/** One workspace's Roam, as the desktop serves it (pi-device/roam-bridge-process.ts). */
export type RoamSession = Readonly<{
  call: (op: string, input: unknown, signal: AbortSignal) => Promise<RoamAnswer>
  /** `end` is called once, unless the returned stop() was called first. */
  watch: (
    op: string,
    input: unknown,
    handlers: Readonly<{
      event: (value: unknown) => void
      end: (error?: RoamFailure['error']) => void
    }>
  ) => () => void
}>

const LIMITS = {
  /** How long `next` waits: below the shell server's ten second idle limit. */
  waitMs: 8_000,
  /** A stream nobody collected from for this long belongs to a window that is gone. */
  idleMs: 60_000,
  streams: 16,
  watches: 128,
  calls: 64,
  bytes: 32 * 1024 * 1024,
}

type Stream = {
  readonly workspaceId: string
  readonly watches: Map<string, () => void>
  frames: { frame: RoamFrame; bytes: number }[]
  bytes: number
  seq: number
  seenAt: number
  wake: (() => void) | undefined
}

const failed = (code: string, reason?: string): RoamFailure => ({
  error: { code, ...(reason ? { reason } : {}) },
})
const text = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 128
const keyOf = (workspaceId: string, id: unknown) => `${workspaceId}\n${String(id)}`

export function createRoamRoutes(
  options: Readonly<{
    /** The workspace's session, or undefined when Roam is not in use for it. */
    session: (workspaceId: string) => RoamSession | undefined
    limits?: Partial<typeof LIMITS>
    now?: () => number
  }>
) {
  const limits = { ...LIMITS, ...options.limits }
  const now = options.now ?? Date.now
  const streams = new Map<string, Stream>()
  const calls = new Map<string, AbortController>()
  let sweeping: ReturnType<typeof setInterval> | undefined

  function drop(key: string, stream: Stream): void {
    if (streams.get(key) !== stream) return
    streams.delete(key)
    for (const stop of stream.watches.values()) stop()
    stream.watches.clear()
    stream.frames = []
    stream.wake?.()
    if (streams.size > 0) return
    clearInterval(sweeping)
    sweeping = undefined
  }

  function sweep(): void {
    for (const [key, stream] of streams)
      if (!stream.wake && now() - stream.seenAt > limits.idleMs) drop(key, stream)
  }

  function put(key: string, stream: Stream, value: Omit<RoamFrame, 'seq'>): void {
    if (streams.get(key) !== stream) return
    stream.seq += 1
    const frame = { seq: stream.seq, ...value }
    const bytes = Buffer.byteLength(JSON.stringify(frame))
    // Past the bound the window is not reading. Its next request finds the stream gone and opens
    // its watches again, each starting with the whole value, so no change is lost unseen.
    if (stream.bytes + bytes > limits.bytes) return drop(key, stream)
    stream.frames.push({ frame, bytes })
    stream.bytes += bytes
    stream.wake?.()
  }

  function streamOf(key: string, workspaceId: string): Stream | undefined {
    const found = streams.get(key)
    if (found) return found
    if (streams.size >= limits.streams) return undefined
    const stream: Stream = {
      workspaceId,
      watches: new Map(),
      frames: [],
      bytes: 0,
      seq: 0,
      seenAt: now(),
      wake: undefined,
    }
    streams.set(key, stream)
    if (!sweeping) {
      sweeping = setInterval(sweep, limits.idleMs)
      sweeping.unref?.()
    }
    return stream
  }

  function watch(session: RoamSession, workspaceId: string, body: Record<string, unknown>) {
    const { id, op } = body
    if (!text(body.stream) || !text(id) || !text(op)) return failed('invalid')
    sweep()
    const key = keyOf(workspaceId, body.stream)
    const stream = streamOf(key, workspaceId)
    if (!stream || stream.watches.size >= limits.watches) return failed('busy')
    if (stream.watches.has(id)) return failed('invalid')
    let ended = false
    const stop = session.watch(op, body.input, {
      event: (event) => put(key, stream, { id, event }),
      end: (error) => {
        ended = true
        stream.watches.delete(id)
        put(key, stream, { id, end: true, ...(error ? { error } : {}) })
      },
    })
    if (streams.get(key) !== stream) stop()
    else if (!ended) stream.watches.set(id, stop)
    return { ok: true }
  }

  async function next(workspaceId: string, body: Record<string, unknown>) {
    const { after } = body
    if (!text(body.stream) || typeof after !== 'number') return failed('invalid')
    const key = keyOf(workspaceId, body.stream)
    const stream = streams.get(key)
    if (!stream) return failed('unavailable', 'stream')
    // One request waits for a stream; an older one is answered now.
    stream.wake?.()
    stream.frames = stream.frames.filter(({ frame }) => frame.seq > after)
    stream.bytes = stream.frames.reduce((sum, { bytes }) => sum + bytes, 0)
    if (stream.frames.length === 0) {
      const { promise, resolve } = Promise.withResolvers<void>()
      const timer = setTimeout(resolve, limits.waitMs)
      stream.wake = resolve
      await promise
      clearTimeout(timer)
      if (stream.wake === resolve) stream.wake = undefined
    }
    stream.seenAt = now()
    if (streams.get(key) !== stream) return failed('unavailable', 'stream')
    return { frames: stream.frames.map(({ frame }) => frame) }
  }

  async function call(session: RoamSession, workspaceId: string, body: Record<string, unknown>) {
    const { id, op, input } = body
    if (!text(id) || !text(op)) return failed('invalid')
    const key = keyOf(workspaceId, id)
    if (calls.has(key)) return failed('invalid')
    if (calls.size >= limits.calls) return failed('busy')
    const controller = new AbortController()
    calls.set(key, controller)
    try {
      return await session.call(op, input, controller.signal)
    } finally {
      calls.delete(key)
    }
  }

  async function answer(workspaceId: string, kind: string, body: Record<string, unknown>) {
    if (kind === 'cancel') {
      calls.get(keyOf(workspaceId, body.id))?.abort()
      return { ok: true }
    }
    if (kind === 'unwatch') {
      const held = streams.get(keyOf(workspaceId, body.stream))?.watches
      held?.get(String(body.id))?.()
      held?.delete(String(body.id))
      return { ok: true }
    }
    const session = options.session(workspaceId)
    if (!session) {
      for (const [key, stream] of streams) if (stream.workspaceId === workspaceId) drop(key, stream)
      return failed('off')
    }
    if (kind === 'next') return next(workspaceId, body)
    if (kind === 'watch') return watch(session, workspaceId, body)
    if (kind === 'call') return call(session, workspaceId, body)
    return failed('invalid')
  }

  /** `segments` is the path after `/roam`. Every path there is answered here, never by Adea. */
  async function handle(
    workspaceId: string,
    segments: readonly string[],
    method: string,
    input: unknown
  ): Promise<LocalAgentResponse> {
    const valid =
      method === 'POST' &&
      segments.length === 1 &&
      input !== null &&
      typeof input === 'object' &&
      !Array.isArray(input)
    const body = valid
      ? await answer(workspaceId, segments[0]!, input as Record<string, unknown>).catch(() =>
          failed('failed')
        )
      : failed('invalid')
    return { handled: true, status: 200, body }
  }

  function close(): void {
    for (const [key, stream] of streams) drop(key, stream)
    for (const controller of calls.values()) controller.abort()
  }

  return { handle, close }
}
