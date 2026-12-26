// `/v1/workspaces/<id>/roam/*`: this machine's Roam, for the window. A watch's events wait here
// until the window's `next` request collects them, so any carrier of a request can serve them.
import type { LocalAgentResponse } from '../../../../../packages/api-client/src/local-agent'
import type { RoamFailure, RoamFrame } from '../../../../../packages/api-client/src/roam'
import type { RoamHostAction, RoamHostStatus } from '../../../../../packages/types/src/roam/host'

export type RoamAnswer = Readonly<{ ok: unknown }> | RoamFailure

/** One workspace's Roam, as the desktop serves it (pi-device/roam-bridge-process.ts). */
export type RoamSession = Readonly<{
  /** The workspace pays for its chats, not the person's own keys. */
  paid?: boolean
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
  /** The most one answer holds. The window's own carrier has no such limit. */
  answerBytes: Number.POSITIVE_INFINITY,
  /** The least time between two answers with events, for a carrier where each request is costly. */
  paceMs: 0,
}

type Stream = {
  readonly workspaceId: string
  readonly watches: Map<string, () => void>
  frames: { frame: RoamFrame; bytes: number }[]
  bytes: number
  seq: number
  seenAt: number
  /** When events were last handed over. */
  gaveAt: number
  wake: (() => void) | undefined
}

const HOST_ACTIONS: ReadonlySet<unknown> = new Set<RoamHostAction>([
  'status',
  'apply',
  'retry',
  'reinstall',
  'begin',
])
/** Provider keys on this computer. Only its own window gets them, never another device. */
export type RoamKeys = Readonly<{
  list: () => readonly Readonly<{ credentialId: string; provider: string; connectorRef: string }>[]
  /** The secrets go from here to the bridge and nowhere else. */
  secrets: () => readonly Readonly<{ credentialId: string; provider: string; secret: string }>[]
}>

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const failed = (code: string, reason?: string): RoamFailure => ({
  error: { code, ...(reason ? { reason } : {}) },
})
const text = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 128
const sizeOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? '')
const keyOf = (workspaceId: string, id: unknown) => `${workspaceId}\n${String(id)}`

export function createRoamRoutes(
  options: Readonly<{
    /** The workspace's session, or undefined when Roam is not in use for it. */
    session: (workspaceId: string) => RoamSession | undefined
    /** This computer's Roam itself, for Settings. */
    host?: (action: RoamHostAction) => RoamHostStatus
    /** Given for this computer's own window alone. Without it every `providers.*` is refused, and
     * so is making or reading an invite link. */
    keys?: RoamKeys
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
    const bytes = sizeOf(frame)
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
      gaveAt: Number.NEGATIVE_INFINITY,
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
    if (away(op)) return failed('forbidden', 'this_computer_only')
    sweep()
    const key = keyOf(workspaceId, body.stream)
    const stream = streamOf(key, workspaceId)
    if (!stream || stream.watches.size >= limits.watches) return failed('busy')
    if (stream.watches.has(id)) return failed('invalid')
    let ended = false
    const end = (error?: RoamFailure['error']) => {
      ended = true
      stream.watches.delete(id)
      put(key, stream, { id, end: true, ...(error ? { error } : {}) })
    }
    const stop = session.watch(op, body.input, {
      event(event) {
        if (ended) return
        if (limits.answerBytes === Number.POSITIVE_INFINITY || sizeOf(event) <= limits.answerBytes)
          return put(key, stream, { id, event })
        // It can never be carried, and leaving it out would show the person a value that is wrong.
        const held = stream.watches.get(id)
        end({ code: 'too_large' })
        held?.()
      },
      end,
    })
    if (ended || streams.get(key) !== stream) stop()
    else stream.watches.set(id, stop)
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
    const early = stream.gaveAt + limits.paceMs - now()
    if (stream.frames.length > 0 && early > 0) await delay(early)
    stream.seenAt = now()
    if (streams.get(key) !== stream) return failed('unavailable', 'stream')
    if (stream.frames.length > 0) stream.gaveAt = now()
    // What does not fit stays for the next request, which says how far this one was read.
    let bytes = 0
    const fits = stream.frames.filter(
      (held, index) => (bytes += held.bytes) <= limits.answerBytes || index === 0
    )
    return { frames: fits.map(({ frame }) => frame) }
  }

  // An invite link is a secret too, and one asked for from afar would open on this computer only.
  const away = (op: string) =>
    !options.keys &&
    (op.startsWith('providers.') || op === 'people.invite' || op === 'people.inviteLink')

  /** The two operations of Adea's own keys, which the desktop answers. Undefined for any other. */
  async function vault(
    keys: RoamKeys,
    session: RoamSession,
    op: string,
    input: unknown,
    signal: AbortSignal
  ): Promise<RoamAnswer | undefined> {
    if (op === 'providers.saved') {
      const saved = keys.list().map(({ credentialId, provider, connectorRef }) => ({
        credentialId,
        type: provider,
        connectorRef,
      }))
      return { ok: saved }
    }
    if (op !== 'providers.copyKey') return undefined
    const { credentialId, ...target } = (input ?? {}) as Record<string, unknown>
    const saved = keys.secrets().find((key) => key.credentialId === credentialId)
    if (!saved) return failed('not_found')
    const { provider: type, secret: key } = saved
    return session.call('providers.setKey', { ...target, type, key }, signal)
  }

  async function call(session: RoamSession, workspaceId: string, body: Record<string, unknown>) {
    const { id, op, input } = body
    if (!text(id) || !text(op)) return failed('invalid')
    if (away(op)) return failed('forbidden', 'this_computer_only')
    const key = keyOf(workspaceId, id)
    if (calls.has(key)) return failed('invalid')
    if (calls.size >= limits.calls) return failed('busy')
    const controller = new AbortController()
    calls.set(key, controller)
    try {
      const result =
        (options.keys && (await vault(options.keys, session, op, input, controller.signal))) ??
        (await session.call(op, input, controller.signal))
      if (limits.answerBytes === Number.POSITIVE_INFINITY || sizeOf(result) <= limits.answerBytes)
        return result
      return failed('too_large')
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
    if (kind === 'host') {
      if (!options.host) return failed('off')
      if (!HOST_ACTIONS.has(body.action)) return failed('invalid')
      return { ok: options.host(body.action as RoamHostAction) }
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
