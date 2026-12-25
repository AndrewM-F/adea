// One framed Herdr Core connection: JSON-RPC requests on channel 0, terminal
// attach streams and the event stream on the channels Core hands out, with the
// credit-based flow control of schema/README.md. The transport is any duplex
// byte pipe; production uses `herdr-core connect` over stdio, which starts the
// session's core when none runs and carries the same protocol as the socket.
import {
  createFrameDecoder,
  encodeCredit,
  encodeFrame,
  encodeResize,
  FRAME_KIND,
  type Frame,
} from './frames'
import {
  CORE_PROTOCOL_GENERATION,
  REQUIRED_METHODS,
  type CoreEvent,
  type CoreTerminal,
  type HelloResult,
} from './types'

export type CoreTransport = {
  write(bytes: Uint8Array): void
  onData(callback: (bytes: Uint8Array) => void): void
  onClose(callback: () => void): void
  close(): void
}

/** A Core JSON-RPC error: `kind` is Core's stable error kind (`not_found`, `unavailable`, ...). */
export class CoreError extends Error {
  readonly kind: string
  readonly hint: string | undefined
  constructor(kind: string, message: string, hint?: string) {
    super(message)
    this.name = 'CoreError'
    this.kind = kind
    this.hint = hint
  }
}

export type CoreStreamClose = Readonly<{
  /** Core's reason (`exited`, `killed`, `lost`, ...) or `disconnected` when the connection dropped. */
  reason: string
  exitCode?: number | null
  signal?: number | null
}>

/**
 * What the viewer's terminal looks like (schema `Display`). Core answers a program's colour questions
 * (OSC 10/11/12, CSI ? 996 n) itself, from these, and as a dark terminal when it has none.
 */
export type CoreDisplay = Readonly<{ bg?: string; fg?: string; cursor?: string }>

export type CoreAttachStream = {
  readonly channel: number
  /** Viewer keystrokes; Core never encodes keys, the viewer sends the bytes. */
  write(bytes: Uint8Array): void
  resize(cols: number, rows: number): void
  /** The viewer's colours changed: Core answers with these from now on. */
  display(display: CoreDisplay): void
  /** Tells Core this many received bytes were written out (flow control). */
  credit(bytes: number): void
  /** Detaches; the program keeps running. */
  detach(): void
}

type CoreStreamHandlers = Readonly<{
  /** Raw program output, first paint first. Return before the next chunk is needed; credit is automatic unless `manualCredit`. */
  onData: (bytes: Uint8Array) => void
  onClose: (close: CoreStreamClose) => void
  manualCredit?: boolean
}>

export type CoreConnection = {
  readonly hello: HelloResult
  request<T>(method: string, params?: Record<string, unknown>): Promise<T>
  /** Opens an attach stream; `terminal.attach` resolves once its channel is registered. */
  attach(
    params: Readonly<{
      terminal: string
      cols: number
      rows: number
      history?: number
      observe?: boolean
      resumed?: boolean
      display?: CoreDisplay
    }>,
    handlers: CoreStreamHandlers
  ): Promise<{ stream: CoreAttachStream; terminal: CoreTerminal }>
  /** Subscribes to fact changes: the snapshot now, then every event in order. */
  subscribe(
    handlers: Readonly<{
      onEvent: (event: CoreEvent) => void
      /** Core fell behind or reconnected a machine: take the snapshot again. */
      onMissed: (snapshot: Readonly<{ seq: number; terminals: readonly unknown[] }>) => void
    }>,
    filter?: Readonly<{ labels?: Readonly<Record<string, string>> }>
  ): Promise<{ seq: number; terminals: readonly CoreTerminal[] }>
  onClose(callback: (error: Error | undefined) => void): void
  close(): void
  isClosed(): boolean
}

type Pending = {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  /** Runs synchronously with the reply, before any later frame of the same read is handled. */
  onResult?: (value: unknown) => void
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

/**
 * True when the running core is an older release than the pin: a lower protocol generation, or the
 * same generation and a lower version. That is what an in-place app update leaves behind, since the
 * core outlives the app and keeps running from the replaced bundle.
 */
export function isOlderCore(hello: HelloResult, pinnedVersion: string): boolean {
  if (hello.generation !== CORE_PROTOCOL_GENERATION)
    return hello.generation < CORE_PROTOCOL_GENERATION
  try {
    return Bun.semver.order(hello.version, pinnedVersion) < 0
  } catch {
    return false
  }
}

function compatibilityError(hello: HelloResult, pinnedVersion: string): string | undefined {
  if (hello.generation !== CORE_PROTOCOL_GENERATION)
    return `Herdr Core speaks protocol generation ${hello.generation}; ADEA needs ${CORE_PROTOCOL_GENERATION}`
  if (hello.version !== pinnedVersion)
    return `Herdr Core ${hello.version} is running; ADEA pins ${pinnedVersion}`
  const missing = REQUIRED_METHODS.filter((method) => !hello.methods.includes(method))
  if (missing.length > 0) return `Herdr Core does not serve ${missing.join(', ')}`
  if (!hello.features.includes('framed') || !hello.features.includes('attach'))
    return 'Herdr Core lacks framed attach streams'
  return undefined
}

export async function connectCore(options: {
  transport: CoreTransport
  /** The version this Adea build pins; a different running core is refused. */
  pinnedVersion: string
  requestTimeoutMs?: number
  /**
   * When the running core is an older release than the pin, ask it for a planned restart
   * (`server.restart`: screens are saved, programs keep running, the next core adopts them) and
   * throw a `replaced` error so the caller dials again and starts the pinned core. A newer core is
   * never replaced: it belongs to a newer Adea, and replacing it would downgrade that app.
   */
  replaceOlderCore?: boolean
}): Promise<CoreConnection> {
  const { transport } = options
  const timeoutMs = options.requestTimeoutMs ?? 30_000
  const pending = new Map<number, Pending>()
  const streams = new Map<number, StreamState>()
  let eventChannel: number | undefined
  let eventHandlers: Parameters<CoreConnection['subscribe']>[0] | undefined
  let nextId = 1
  let closed = false
  let framed = false
  let plainBuffer = ''
  const closeListeners: ((error: Error | undefined) => void)[] = []
  const decodeFrames = createFrameDecoder()
  let eventBuffer = ''
  // Its own decoder: an event can stop halfway through a character, and a reply decoded in between
  // must not pick up those bytes.
  const eventDecoder = new TextDecoder()
  // A frame for a channel Core opened before its attach or subscribe reply arrived. Kept only while
  // such a request is in flight: a frame for a channel nobody is opening (a stream that already
  // ended, an attach that timed out) is dropped instead of piling up for the connection's life.
  const early = new Map<number, Frame[]>()
  let opening = 0

  type StreamState = {
    handlers: CoreStreamHandlers
    closed: boolean
  }

  function fail(error: Error | undefined): void {
    if (closed) return
    closed = true
    const cause = error ?? new CoreError('unavailable', 'the Herdr Core connection closed')
    for (const waiting of pending.values()) waiting.reject(cause)
    pending.clear()
    for (const stream of streams.values()) {
      if (stream.closed) continue
      stream.closed = true
      stream.handlers.onClose({ reason: 'disconnected' })
    }
    streams.clear()
    try {
      transport.close()
    } catch {
      /* already gone */
    }
    for (const listener of closeListeners) listener(error)
  }

  function settle(message: {
    id?: number
    result?: unknown
    error?: { message?: string; data?: { kind?: string; hint?: string } }
  }): void {
    if (typeof message.id !== 'number') return
    const waiting = pending.get(message.id)
    if (!waiting) return
    pending.delete(message.id)
    if (!message.error && waiting.onResult) {
      try {
        waiting.onResult(message.result)
      } catch (error) {
        waiting.reject(error instanceof Error ? error : new Error(String(error)))
        return
      }
    }
    if (message.error)
      waiting.reject(
        new CoreError(
          message.error.data?.kind ?? 'unknown',
          message.error.message ?? 'Herdr Core refused the request',
          message.error.data?.hint
        )
      )
    else waiting.resolve(message.result)
  }

  function handleEventBytes(channel: number, bytes: Uint8Array): void {
    // The event channel is metered like an attach stream: Core sends one window (256 KiB) and then
    // stays silent until it is paid back, so unpaid events stop for the life of the connection.
    sendCredit(channel, bytes.byteLength)
    eventBuffer += eventDecoder.decode(bytes, { stream: true })
    let start = 0
    for (;;) {
      const newline = eventBuffer.indexOf('\n', start)
      if (newline < 0) break
      const line = eventBuffer.slice(start, newline)
      start = newline + 1
      if (line.trim() === '') continue
      let message: { method?: string; params?: unknown }
      try {
        message = JSON.parse(line)
      } catch {
        fail(new CoreError('protocol', 'Herdr Core sent an unreadable event'))
        return
      }
      if (message.method === 'event') eventHandlers?.onEvent(message.params as CoreEvent)
      else if (message.method === 'missed')
        eventHandlers?.onMissed(message.params as { seq: number; terminals: readonly unknown[] })
    }
    // The rest is cut once per read, not once per line.
    if (start > 0) eventBuffer = eventBuffer.slice(start)
  }

  function deliverStream(channel: number, stream: StreamState, bytes: Uint8Array): void {
    stream.handlers.onData(bytes)
    if (!stream.handlers.manualCredit) sendCredit(channel, bytes.byteLength)
  }

  function sendCredit(channel: number, bytes: number): void {
    if (closed || bytes <= 0) return
    transport.write(encodeFrame(channel, FRAME_KIND.credit, encodeCredit(bytes)))
  }

  function handleFrame(frame: Frame): void {
    if (frame.channel === 0) {
      if (frame.kind === FRAME_KIND.data) settle(JSON.parse(decoder.decode(frame.payload)))
      return
    }
    if (frame.channel === eventChannel) {
      if (frame.kind === FRAME_KIND.data) handleEventBytes(frame.channel, frame.payload)
      return
    }
    const stream = streams.get(frame.channel)
    if (!stream) {
      if (opening === 0) return
      const queued = early.get(frame.channel)
      if (queued) queued.push(frame)
      else early.set(frame.channel, [frame])
      return
    }
    applyStreamFrame(frame, stream)
  }

  function applyStreamFrame(frame: Frame, stream: StreamState): void {
    if (frame.kind === FRAME_KIND.data) deliverStream(frame.channel, stream, frame.payload)
    else if (frame.kind === FRAME_KIND.close) endStream(frame.channel, stream, frame.payload)
  }

  function endStream(channel: number, stream: StreamState, payload: Uint8Array): void {
    if (stream.closed) return
    stream.closed = true
    streams.delete(channel)
    let reason = 'closed'
    let exitCode: number | null | undefined
    let signal: number | null | undefined
    if (payload.byteLength > 0) {
      try {
        const body = JSON.parse(decoder.decode(payload)) as {
          reason?: string
          exit_code?: number | null
          signal?: number | null
        }
        reason = body.reason ?? reason
        exitCode = body.exit_code
        signal = body.signal
      } catch {
        /* an empty or opaque CLOSE is the answer to our own detach */
      }
    }
    stream.handlers.onClose({ reason, exitCode, signal })
  }

  // Plain mode covers only the first reply (`hello` with framed: true), then
  // the same pipe carries frames.
  transport.onData((bytes) => {
    try {
      if (framed) {
        for (const frame of decodeFrames(bytes)) handleFrame(frame)
        return
      }
      plainBuffer += decoder.decode(bytes, { stream: true })
      const newline = plainBuffer.indexOf('\n')
      if (newline < 0) return
      const line = plainBuffer.slice(0, newline)
      const rest = plainBuffer.slice(newline + 1)
      plainBuffer = ''
      settle(JSON.parse(line))
      framed = true
      if (rest.length > 0) {
        for (const frame of decodeFrames(encoder.encode(rest))) handleFrame(frame)
      }
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)))
    }
  })
  transport.onClose(() => fail(undefined))

  function send(method: string, params: Record<string, unknown>, id: number): void {
    const body = encoder.encode(JSON.stringify({ jsonrpc: '2.0', id, method, params }))
    if (framed) transport.write(encodeFrame(0, FRAME_KIND.data, body))
    else transport.write(new Uint8Array([...body, 0x0a]))
  }

  function request<T>(
    method: string,
    params: Record<string, unknown> = {},
    onResult?: (value: T) => void
  ): Promise<T> {
    if (closed)
      return Promise.reject(new CoreError('unavailable', 'the Herdr Core connection is closed'))
    // Core gives machine.exec its execution budget plus the transport and process cleanup.
    const execSeconds = typeof params.timeout === 'number' ? params.timeout : 60
    const deadlineMs =
      method === 'machine.exec' && execSeconds > 0 && execSeconds <= 600
        ? timeoutMs + (execSeconds + 5) * 1000
        : timeoutMs
    const id = nextId++
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new CoreError('timeout', `Herdr Core did not answer ${method} in ${deadlineMs} ms`))
      }, deadlineMs)
      pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer)
          resolve(value as T)
        },
        reject: (error) => {
          clearTimeout(timer)
          reject(error)
        },
        ...(onResult ? { onResult: onResult as (value: unknown) => void } : {}),
      })
      try {
        send(method, params, id)
      } catch (error) {
        pending.delete(id)
        clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  const helloPromise = request<HelloResult>('hello', {
    generation: CORE_PROTOCOL_GENERATION,
    framed: true,
  })
  let hello: HelloResult
  try {
    hello = await helloPromise
  } catch (error) {
    fail(error instanceof Error ? error : new Error(String(error)))
    throw error
  }
  const incompatible = compatibilityError(hello, options.pinnedVersion)
  if (incompatible) {
    if (options.replaceOlderCore && isOlderCore(hello, options.pinnedVersion)) {
      // The old core may answer and then exit, or exit before answering; either way it is going.
      await request('server.restart').catch(() => undefined)
      const replaced = `${incompatible}; restarting it so ${options.pinnedVersion} takes over its terminals`
      fail(new CoreError('replaced', replaced))
      throw new CoreError('replaced', replaced)
    }
    fail(new CoreError('incompatible', incompatible))
    throw new CoreError('incompatible', incompatible)
  }

  return {
    hello,
    request,
    async attach(params, handlers) {
      const state: StreamState = { handlers, closed: false }
      opening += 1
      let result: { channel: number; terminal: CoreTerminal }
      try {
        // The channel is registered with the reply itself, so the frames that follow it in the
        // same read reach the stream directly.
        result = await request<{ channel: number; terminal: CoreTerminal }>(
          'terminal.attach',
          { ...params },
          (reply) => {
            streams.set(reply.channel, state)
            for (const queued of early.get(reply.channel) ?? []) {
              if (!state.closed) applyStreamFrame(queued, state)
            }
            early.delete(reply.channel)
          }
        )
      } finally {
        opening -= 1
        if (opening === 0) early.clear()
      }
      const channel = result.channel
      const stream: CoreAttachStream = {
        channel,
        write: (bytes) => {
          if (!state.closed && !closed)
            transport.write(encodeFrame(channel, FRAME_KIND.data, bytes))
        },
        resize: (cols, rows) => {
          if (!state.closed && !closed)
            transport.write(encodeFrame(channel, FRAME_KIND.resize, encodeResize(cols, rows)))
        },
        display: (display) => {
          if (!state.closed && !closed)
            transport.write(
              encodeFrame(channel, FRAME_KIND.facts, encoder.encode(JSON.stringify(display)))
            )
        },
        // Credit for a stream that already ended (its close raced the ack) has no channel to pay.
        credit: (bytes) => {
          if (!state.closed) sendCredit(channel, bytes)
        },
        detach: () => {
          if (state.closed || closed) return
          transport.write(encodeFrame(channel, FRAME_KIND.close, new Uint8Array(0)))
        },
      }
      return { stream, terminal: result.terminal }
    },
    async subscribe(handlers, filter) {
      eventHandlers = handlers
      opening += 1
      let result: { channel?: number; seq: number; terminals: readonly CoreTerminal[] }
      try {
        result = await request<{
          channel?: number
          seq: number
          terminals: readonly CoreTerminal[]
        }>('events.subscribe', filter?.labels ? { labels: filter.labels } : {}, (reply) => {
          eventChannel = reply.channel
          for (const queued of early.get(reply.channel ?? -1) ?? []) {
            if (queued.kind === FRAME_KIND.data) handleEventBytes(queued.channel, queued.payload)
          }
          early.delete(reply.channel ?? -1)
        })
      } finally {
        opening -= 1
        if (opening === 0) early.clear()
      }
      return { seq: result.seq, terminals: result.terminals }
    },
    onClose: (callback) => {
      if (closed) callback(undefined)
      else closeListeners.push(callback)
    },
    close: () => fail(undefined),
    isClosed: () => closed,
  }
}
