// The channel gateway: every `/__adea/*` route and the full-duplex WebSocket,
// behind the M10 gate. The legacy invoke/events paths are guarded here (they
// are no longer an unauthenticated authority), `dev.runtime.execute.v1` and
// `dev.runtime.stream.attach.v1` run over the authenticated channel, and the
// static bridge script is served without secrets.
import type { ServerWebSocket } from 'bun'

import {
  LEGACY_INVOKE_PROOF_CONTEXT,
  MAX_CONTROL_BYTES,
  ChannelRejection,
  type ChannelAuthority,
  type ChannelIdentity,
} from './authority'
import { createBridgeScript } from './bridge'
import {
  createStreamInbound,
  encodeStreamFrame,
  parseStreamFrame,
  streamOpenedSequence,
  type StreamCloseCode,
} from './wire'

export type BridgeResult = { ok: true; value: unknown } | { ok: false; error: string }

const LEGACY_COMMAND_PATTERN = /^[a-z][a-z0-9_]*$/
const HANDSHAKE_MAX_BYTES = 64 * 1024
const EVENT_TOKEN_MAX_BYTES = 4 * 1024
/** Most events one multiplexed stream carries; a page listens for a handful. */
const MAX_MULTIPLEXED_EVENTS = 64
const MAX_WS_EVENT_SUBSCRIPTIONS = 8
/**
 * Most bytes a multiplexed event stream holds unread. A page that stops reading (a hung renderer, a
 * background webview) gets its stream closed past this bound with a retryable `backpressure`, and
 * the page opens it again, instead of the shell's memory growing with every event it is sent.
 */
const MUX_QUEUE_MAX_BYTES = 8 * 1024 * 1024
/** How long events wait for a page whose credential expired (it slept) to renew and reconnect. */
const EVENT_HOLD_MS = 60_000

type StreamSession = {
  grant: import('../../../../../../packages/types/src/dev-runtime').DevStreamGrant
  inbound: ReturnType<typeof createStreamInbound>
  onFrame?: (
    frame: import('../../../../../../packages/types/src/dev-runtime').DevStreamFrame
  ) => void
  /** Provider cleanup when the stream ends for any reason (e.g. detach). */
  onClose?: () => void
  send: (frame: import('../../../../../../packages/types/src/dev-runtime').DevStreamFrame) => void
  close: (code: StreamCloseCode, reason?: string) => void
}

export type StreamProvider = (session: StreamSession) => void

export type SocketData = {
  identity?: ChannelIdentity
  eventSocket?: { identity: ChannelIdentity; event: string }
  subscriptions: Set<string>
  stream?: StreamSession
}

type ChannelSocket = ServerWebSocket<SocketData>

const WS_CLOSE_CODES: Record<StreamCloseCode, number> = {
  normal: 1000,
  expired: 1000,
  revoked: 1008,
  stale_generation: 1008,
  backpressure: 1013,
  incompatible: 1003,
}

function rejectionResponse(error: unknown): Response {
  if (error instanceof ChannelRejection) {
    return Response.json(
      {
        ok: false,
        error: { code: error.code, retryable: error.retryable, message: error.message },
      },
      { status: error.httpStatus }
    )
  }
  return Response.json(
    { ok: false, error: { code: 'invalid_state', retryable: false, message: 'request failed' } },
    { status: 400 }
  )
}

async function readBody(request: Request, maxBytes: number): Promise<string> {
  if (!request.body) return ''
  const reader = request.body.getReader()
  const decoder = new TextDecoder()
  const parts: string[] = []
  let total = 0
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      total += chunk.value.byteLength
      if (total > maxBytes) {
        void reader.cancel().catch(() => undefined)
        throw new ChannelRejection('limit_exceeded', 'request body exceeds the control limit', 413)
      }
      parts.push(decoder.decode(chunk.value, { stream: true }))
    }
    parts.push(decoder.decode())
    return parts.join('')
  } finally {
    reader.releaseLock()
  }
}

function parseJson(body: string): unknown {
  try {
    return JSON.parse(body)
  } catch {
    throw new ChannelRejection('unsupported_version', 'request body was not valid JSON', 400)
  }
}

function untrusted(): Response {
  return new Response(null, { status: 403 })
}
function unauthenticated(): Response {
  return new Response(null, { status: 401 })
}

function safeJson(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

export function createChannelGateway(input: {
  authority: ChannelAuthority
  /** `caller` is the authenticated channel the command arrived on. */
  invoke: (
    cmd: string,
    args?: Record<string, unknown>,
    caller?: ChannelIdentity
  ) => BridgeResult | Promise<BridgeResult>
  shellOrigin: string
}) {
  const { authority } = input
  type EventSubscriber = {
    kind: 'sse' | 'mux' | 'ws' | 'mux-ws'
    events: Set<string>
    socket?: ChannelSocket
    /** The credential the event socket was opened with. */
    identity?: ChannelIdentity
    /** Events kept for the page's next socket, once this one's credential expired. */
    held?: { frames: string[]; bytes: number; timer: ReturnType<typeof setTimeout> }
    deliver: (frame: Uint8Array | string) => boolean
    /** Bytes an SSE stream holds that its reader has not taken yet. */
    queued?: () => number
    close: () => void
  }
  const eventSubscribers = new Map<string, Set<EventSubscriber>>()
  const multiplexedStreams = new Map<string, EventSubscriber>()
  const sseEncoder = new TextEncoder()

  function subscribe(event: string, subscriber: EventSubscriber): void {
    let subscribers = eventSubscribers.get(event)
    if (!subscribers) {
      subscribers = new Set()
      eventSubscribers.set(event, subscribers)
    }
    subscribers.add(subscriber)
    subscriber.events.add(event)
  }

  function unsubscribe(event: string, subscriber: EventSubscriber): void {
    subscriber.events.delete(event)
    const subscribers = eventSubscribers.get(event)
    if (!subscribers?.delete(subscriber)) return
    if (subscribers.size === 0) eventSubscribers.delete(event)
  }
  const streamHandlers = new Map<string, StreamProvider>()

  function bridgeScript(): string {
    return createBridgeScript({
      // Must equal the separator authority.legacyProofMessage joins with.
      contextSeparator: '\u001f',
      shellOrigin: input.shellOrigin,
    })
  }

  function bootstrapToken(): string {
    return authority.issueLaunchBootstrap()
  }

  /** A pop-out window's own single-use bootstrap for one document load (app-windows.ts). */
  function windowBootstrapToken(windowId: string): string {
    return authority.issueWindowBootstrap(windowId)
  }

  function trusted(request: Request): boolean {
    return authority.isTrustedRequest({
      host: request.headers.get('host'),
      origin: request.headers.get('origin'),
      secFetchSite: request.headers.get('sec-fetch-site'),
    })
  }

  function sseStream(event: string, identity: ChannelIdentity, multiplexed: boolean): Response {
    const multiplexedChannelId = identity.channelId
    let heartbeat: ReturnType<typeof setInterval> | undefined
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined
    const release = () => {
      for (const name of subscriber.events) unsubscribe(name, subscriber)
      if (heartbeat) clearInterval(heartbeat)
      heartbeat = undefined
      if (multiplexed && multiplexedStreams.get(multiplexedChannelId) === subscriber)
        multiplexedStreams.delete(multiplexedChannelId)
    }
    /** The stream has no high-water mark, so its desired size is the negated bytes unread. */
    const queued = (): number => -(controller?.desiredSize ?? 0)
    const write = (frame: Uint8Array | string): boolean => {
      try {
        const bytes = typeof frame === 'string' ? sseEncoder.encode(frame) : frame
        if (multiplexed && queued() + bytes.byteLength > MUX_QUEUE_MAX_BYTES) {
          // Nothing past the bound is queued: the reader gets the refusal and opens the stream again.
          release()
          controller?.error(
            new ChannelRejection('backpressure', 'event stream is not being read', 503, true)
          )
          return false
        }
        controller?.enqueue(bytes)
        return true
      } catch {
        release()
        return false
      }
    }
    const subscriber: EventSubscriber = {
      kind: multiplexed ? 'mux' : 'sse',
      events: new Set(),
      deliver: (frame) => {
        if (!authority.canDeliverEvents(identity)) {
          subscriber.close()
          return false
        }
        return write(frame)
      },
      queued,
      close: () => {
        release()
        try {
          controller?.close()
        } catch {
          /* already closed */
        }
      },
    }
    const stream = new ReadableStream<Uint8Array>(
      {
        start(streamController: ReadableStreamDefaultController<Uint8Array>) {
          controller = streamController
          controller.enqueue(sseEncoder.encode(': connected\n\n'))
          heartbeat = setInterval(
            () => subscriber.deliver(`data: ${JSON.stringify({ at: Date.now() })}\n\n`),
            30_000
          )
        },
        cancel() {
          release()
        },
      },
      { highWaterMark: 0, size: (chunk?: Uint8Array) => chunk?.byteLength ?? 0 }
    )
    if (multiplexed) {
      multiplexedStreams.get(multiplexedChannelId)?.close()
      multiplexedStreams.set(multiplexedChannelId, subscriber)
    }
    subscribe(event, subscriber)
    return new Response(stream, {
      headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store' },
    })
  }

  function dropEventSubscriber(channelId: string, subscriber: EventSubscriber): void {
    clearTimeout(subscriber.held?.timer)
    subscriber.held = undefined
    for (const event of subscriber.events) unsubscribe(event, subscriber)
    if (multiplexedStreams.get(channelId) === subscriber) multiplexedStreams.delete(channelId)
  }

  function releaseEventSocket(socket: ChannelSocket): void {
    const identity = socket.data.eventSocket?.identity
    if (!identity) return
    const subscriber = multiplexedStreams.get(identity.channelId)
    if (subscriber?.socket !== socket) return
    dropEventSubscriber(identity.channelId, subscriber)
  }

  /**
   * Keeps an event whose socket's credential has expired, and ends that socket. The page renews and
   * opens another, which takes the held events first (openEventSocket), so a terminal misses no
   * output when the laptop slept through the expiry. Past the time or byte bound they are dropped
   * and the page's streams recover as after any lost connection.
   */
  function holdEvent(subscriber: EventSubscriber, identity: ChannelIdentity, frame: string) {
    if (!subscriber.held) {
      const timer = setTimeout(
        () => dropEventSubscriber(identity.channelId, subscriber),
        EVENT_HOLD_MS
      )
      timer.unref?.()
      subscriber.held = { frames: [], bytes: 0, timer }
      const { socket } = subscriber
      subscriber.socket = undefined
      socket?.close(1008)
    }
    const bytes = subscriber.held.bytes + Buffer.byteLength(frame)
    if (bytes > MUX_QUEUE_MAX_BYTES || !authority.isOpen(identity.channelId)) {
      dropEventSubscriber(identity.channelId, subscriber)
      return false
    }
    subscriber.held.frames.push(frame)
    subscriber.held.bytes = bytes
    return true
  }

  function openEventSocket(
    socket: ChannelSocket,
    { identity, event }: NonNullable<SocketData['eventSocket']>
  ): void {
    const close = (code = 1000) => {
      releaseEventSocket(socket)
      socket.close(code)
    }
    if (!authority.canDeliverEvents(identity)) {
      close(1008)
      return
    }
    // The same page under a renewed credential goes on where its last socket stopped: every event
    // goes to one socket or the other, never both and never neither.
    const last = multiplexedStreams.get(identity.channelId)
    const renewed =
      last?.identity !== undefined &&
      last.identity.clientCredentialId !== identity.clientCredentialId &&
      authority.isCurrentCredential(identity)
    const events = renewed ? [...last.events] : []
    const held = renewed ? (last.held?.frames ?? []) : []
    if (last?.held) dropEventSubscriber(identity.channelId, last)
    else last?.close()
    const subscriber: EventSubscriber = {
      kind: 'mux-ws',
      socket,
      identity,
      events: new Set(),
      queued: () => subscriber.held?.bytes ?? socket.getBufferedAmount(),
      close,
      deliver: (frame) => {
        if (typeof frame !== 'string') {
          close(1013)
          return false
        }
        if (subscriber.held) return holdEvent(subscriber, identity, frame)
        if (!authority.canDeliverEvents(identity)) {
          if (authority.isOpen(identity.channelId)) return holdEvent(subscriber, identity, frame)
          close(1008)
          return false
        }
        if (socket.getBufferedAmount() + Buffer.byteLength(frame) > MUX_QUEUE_MAX_BYTES) {
          close(1013)
          return false
        }
        return socket.send(frame, false) !== 0
      },
    }
    multiplexedStreams.set(identity.channelId, subscriber)
    for (const name of new Set([...events, event])) subscribe(name, subscriber)
    for (const frame of held) if (!subscriber.deliver(frame)) return
  }

  /** Delivers each authenticated event with one serialization per transport. */
  function publish(event: string, payload: unknown, json?: string): void {
    const subscribers = eventSubscribers.get(event)
    if (!subscribers) return
    const encoded = json ?? JSON.stringify(payload)
    let sseFrame: Uint8Array | undefined
    let muxFrame: Uint8Array | undefined
    let wsFrame: string | undefined
    let muxSocketFrame: string | undefined
    for (const subscriber of subscribers) {
      if (subscriber.kind === 'sse')
        subscriber.deliver(
          (sseFrame ??= sseEncoder.encode(
            `data: ${encoded === undefined ? '{}' : `{"payload":${encoded}}`}\n\n`
          ))
        )
      else if (subscriber.kind === 'mux')
        subscriber.deliver(
          (muxFrame ??= sseEncoder.encode(
            `data: {"event":${JSON.stringify(event)}${encoded === undefined ? '' : `,"payload":${encoded}`}}\n\n`
          ))
        )
      else if (subscriber.kind === 'mux-ws')
        subscriber.deliver(
          (muxSocketFrame ??= `{"event":${JSON.stringify(event)}${encoded === undefined ? '' : `,"payload":${encoded}`}}`)
        )
      else
        subscriber.deliver(
          (wsFrame ??= `{"method":"dev.runtime.events.v1"${encoded === undefined ? '' : `,"payload":${encoded}`}}`)
        )
    }
  }

  /** Bytes a page's multiplexed event stream holds unread; 0 when the page has none. */
  function queuedBytes(channelId: string): number {
    return multiplexedStreams.get(channelId)?.queued?.() ?? 0
  }

  /**
   * Whether a page on this channel still listens for an event. A page that predates the shared
   * stream cannot be told apart by channel, so any such listener counts.
   */
  function isListening(event: string, channelId: string): boolean {
    if (multiplexedStreams.get(channelId)?.events.has(event)) return true
    const shared = new Set(multiplexedStreams.values())
    for (const subscriber of eventSubscribers.get(event) ?? []) {
      if (!shared.has(subscriber)) return true
    }
    return false
  }

  function registerStreamHandler(protocol: string, provider: StreamProvider): void {
    streamHandlers.set(protocol, provider)
  }

  /** Retires a stream handler only while it is still the registered one. */
  function unregisterStreamHandler(protocol: string, provider: StreamProvider): void {
    if (streamHandlers.get(protocol) === provider) streamHandlers.delete(protocol)
  }

  /** Sockets carrying an attached stream, so a closed pop-out window's can be ended. */
  const streamSockets = new Set<ChannelSocket>()

  /**
   * Ends the streams a pop-out window's pages opened (the window closed). Revoking its channels
   * refuses new commands and grants but leaves an attached stream running, and a terminal input
   * stream that outlived its window kept the terminal's input from the main window (adea#404).
   * Run before the window's channels are revoked: the channel names the window.
   */
  function closeWindowStreams(windowId: string): number {
    let closed = 0
    for (const socket of streamSockets) {
      const stream = socket.data.stream
      if (!stream || authority.channelWindowId(stream.grant.channelId) !== windowId) continue
      closeStream(socket, socket.data, 'revoked', 'the window closed')
      closed += 1
    }
    return closed
  }

  function closeStream(
    socket: ChannelSocket,
    data: SocketData,
    closeCode: StreamCloseCode,
    reason?: string
  ): void {
    const closing = data.stream
    data.stream = undefined
    streamSockets.delete(socket)
    closing?.inbound.markClosed()
    try {
      closing?.onClose?.()
    } catch {
      /* provider cleanup must never break the socket path */
    }
    try {
      socket.send(
        encodeStreamFrame({ type: 'close', code: closeCode, ...(reason ? { reason } : {}) }),
        true
      )
    } catch {
      /* socket already gone */
    }
    socket.close(WS_CLOSE_CODES[closeCode], reason)
  }

  async function handleTextMessage(socket: ChannelSocket, raw: string): Promise<void> {
    const data = socket.data
    if (data.identity === undefined) {
      // The first text message must complete the handshake.
      try {
        const reply = authority.handshake(safeJson(raw), { trusted: true })
        if (!reply.ok) throw new ChannelRejection('channel_unauthenticated', 'handshake refused')
        data.identity = {
          channelId: reply.channelId,
          clientCredentialId: reply.clientCredentialId,
        }
        socket.send(JSON.stringify({ method: 'dev.runtime.handshake.v1', reply }), false)
      } catch (error) {
        const code = error instanceof ChannelRejection ? error.code : 'unsupported_version'
        socket.send(
          JSON.stringify({
            method: 'dev.runtime.handshake.v1',
            reply: { ok: false, error: { code, retryable: false, message: 'handshake refused' } },
          }),
          false
        )
        socket.close(1008, 'handshake refused')
      }
      return
    }
    const message = safeJson(raw) as { method?: string } | null
    if (!message || typeof message.method !== 'string') {
      socket.close(1003, 'malformed channel message')
      return
    }
    if (message.method === 'dev.runtime.execute.v1') {
      const reply = await authority.execute((message as { frame?: unknown }).frame, {
        trusted: true,
      })
      socket.send(JSON.stringify({ method: message.method, reply }), false)
      return
    }
    if (message.method === 'dev.runtime.stream.attach.v1') {
      const attach = (message as { attach?: unknown }).attach
      if (data.stream) {
        closeStream(socket, data, 'incompatible', 'a stream is already attached')
        return
      }
      let grant
      try {
        grant = authority.attachStream({
          identity: data.identity,
          attach,
          acceptProtocol: (protocol) => streamHandlers.has(protocol),
        })
      } catch (error) {
        const code = error instanceof ChannelRejection ? error.code : 'unsupported_version'
        socket.send(
          JSON.stringify({
            method: message.method,
            reply: {
              ok: false,
              error: { code, retryable: false, message: 'stream attach refused' },
            },
          }),
          false
        )
        return
      }
      const session: StreamSession = {
        grant,
        inbound: createStreamInbound(grant),
        send: (frame) => {
          socket.send(encodeStreamFrame(frame), true)
        },
        close: (code, reason) => closeStream(socket, data, code, reason),
      }
      data.stream = session
      streamSockets.add(socket)
      session.send({
        type: 'opened',
        protocol: grant.protocol,
        generation: grant.resource.generation,
        nextSequence: streamOpenedSequence(grant),
      })
      const provider = streamHandlers.get(grant.protocol)
      if (provider) provider(session)
      return
    }
    if (message.method === 'dev.runtime.events.v1') {
      const payload = (message as { payload?: { subscribe?: unknown } }).payload
      const event = typeof payload?.subscribe === 'string' ? payload.subscribe : undefined
      if (!event || data.subscriptions.size >= MAX_WS_EVENT_SUBSCRIPTIONS) {
        socket.close(1003, 'event subscription refused')
        return
      }
      const { identity } = data
      data.subscriptions.add(event)
      subscribe(event, {
        kind: 'ws',
        socket,
        events: new Set(),
        deliver: (frame) => {
          if (!authority.canDeliverEvents(identity)) {
            socket.close(1008)
            return false
          }
          socket.send(frame as string, false)
          return true
        },
        close: () => {},
      })
      return
    }
    socket.close(1003, 'unknown channel method')
  }

  function handleBinaryMessage(socket: ChannelSocket, raw: Uint8Array): void {
    const data = socket.data
    const stream = data.stream
    if (!stream) {
      socket.close(1003, 'no attached stream')
      return
    }
    let frame
    try {
      frame = parseStreamFrame(raw)
    } catch {
      closeStream(socket, data, 'incompatible', 'malformed stream frame')
      return
    }
    const verdict = stream.inbound.accept(frame)
    if (!verdict.ok) {
      closeStream(socket, data, verdict.closeCode, verdict.reason)
      return
    }
    stream.onFrame?.(frame)
  }

  /**
   * Handles every `/__adea/*` request. `upgrade` performs the WebSocket
   * upgrade for the full-duplex channel route; when it returns false the
   * caller answers with 401.
   */
  async function handle(
    request: Request,
    upgrade: (request: Request, data: SocketData) => boolean
  ): Promise<Response> {
    const url = new URL(request.url)
    const path = url.pathname
    try {
      if (path === '/__adea/bridge.js') {
        if (!trusted(request)) return untrusted()
        return new Response(bridgeScript(), {
          headers: { 'content-type': 'text/javascript', 'cache-control': 'no-store' },
        })
      }
      if (path === '/__adea/handshake' && request.method === 'POST') {
        if (!trusted(request)) return untrusted()
        const body = await readBody(request, HANDSHAKE_MAX_BYTES)
        const reply = authority.handshake(parseJson(body), { trusted: true })
        return Response.json(reply)
      }
      if (path === '/__adea/renew' && request.method === 'POST') {
        if (!trusted(request)) return untrusted()
        const body = await readBody(request, EVENT_TOKEN_MAX_BYTES)
        return Response.json({
          bootstrap: authority.renewChannel({ headers: Object.fromEntries(request.headers), body }),
        })
      }
      if (path === '/__adea/invoke' && request.method === 'POST') {
        if (!trusted(request)) return untrusted()
        const body = await readBody(request, MAX_CONTROL_BYTES)
        const identity = authority.authenticateLegacyRequest({
          headers: Object.fromEntries(request.headers),
          body,
        })
        const payload = parseJson(body) as { cmd?: unknown; args?: unknown }
        const cmd = typeof payload.cmd === 'string' ? payload.cmd : ''
        if (cmd === 'dev.runtime.execute.v1') {
          if (
            payload.args === null ||
            typeof payload.args !== 'object' ||
            Array.isArray(payload.args) ||
            Object.getPrototypeOf(payload.args) !== Object.prototype
          ) {
            return Response.json({ ok: false, error: 'invalid dev command frame' }, { status: 400 })
          }
          const args = payload.args as { command?: unknown; proof?: unknown }
          return Response.json(
            await authority.execute(
              {
                channelId: identity.channelId,
                clientCredentialId: identity.clientCredentialId,
                command: args.command,
                proof: args.proof,
              },
              { trusted: true }
            )
          )
        }
        if (!LEGACY_COMMAND_PATTERN.test(cmd) || cmd.startsWith('dev.')) {
          return Response.json({
            ok: false,
            error: 'unknown command: privileged dev.* operations use dev.runtime.execute.v1',
          })
        }
        const args =
          payload.args !== null &&
          typeof payload.args === 'object' &&
          !Array.isArray(payload.args) &&
          Object.getPrototypeOf(payload.args ?? {}) === Object.prototype
            ? (payload.args as Record<string, unknown>)
            : undefined
        const result = await input.invoke(cmd, args, identity)
        return Response.json(result)
      }
      if (path === '/__adea/events-token' && request.method === 'POST') {
        if (!trusted(request)) return untrusted()
        const body = await readBody(request, EVENT_TOKEN_MAX_BYTES)
        const identity = authority.authenticateLegacyRequest({
          headers: Object.fromEntries(request.headers),
          body,
        })
        const event = (parseJson(body) as { event?: unknown }).event
        if (typeof event !== 'string') {
          throw new ChannelRejection('invalid_state', 'event name is malformed', 400)
        }
        return Response.json(authority.mintEventsToken(identity, event))
      }
      if (path === '/__adea/events' && request.method === 'GET') {
        if (!trusted(request)) return untrusted()
        const channel = url.searchParams.get('channel')
        const credential = url.searchParams.get('credential')
        const event = url.searchParams.get('event')
        const token = url.searchParams.get('token')
        if (!channel || !credential || !event || !token) return unauthenticated()
        const identity = { channelId: channel, clientCredentialId: credential }
        if (!authority.consumeEventsToken(identity, event, token)) return unauthenticated()
        const multiplexed = url.searchParams.get('mux') === '1'
        if (multiplexed && request.headers.get('upgrade')?.toLowerCase() === 'websocket') {
          const accepted = upgrade(request, {
            subscriptions: new Set(),
            eventSocket: { identity, event },
          })
          // Bun ignores the fallback response after a successful upgrade.
          return accepted ? new Response(null) : unauthenticated()
        }
        return sseStream(event, identity, multiplexed)
      }
      if (path === '/__adea/events-subscribe' && request.method === 'POST') {
        if (!trusted(request)) return untrusted()
        const body = await readBody(request, EVENT_TOKEN_MAX_BYTES)
        const identity = authority.authenticateLegacyRequest({
          headers: Object.fromEntries(request.headers),
          body,
        })
        const change = parseJson(body) as { event?: unknown; subscribed?: unknown }
        const event = change.event
        if (typeof event !== 'string' || event.length === 0 || event.length > 256) {
          throw new ChannelRejection('invalid_state', 'event name is malformed', 400)
        }
        // The signed request proves the channel, and the stream it changes is that channel's own.
        const stream = multiplexedStreams.get(identity.channelId)
        if (!stream) return Response.json({ ok: false, error: 'no event stream' }, { status: 409 })
        if (change.subscribed === false) {
          unsubscribe(event, stream)
        } else {
          if (!stream.events.has(event) && stream.events.size >= MAX_MULTIPLEXED_EVENTS) {
            throw new ChannelRejection('invalid_state', 'too many event subscriptions', 400)
          }
          subscribe(event, stream)
        }
        return Response.json({ ok: true })
      }
      if (path === '/__adea/channel' && request.method === 'GET') {
        if (!trusted(request)) return untrusted()
        const upgraded = upgrade(request, { subscriptions: new Set() })
        if (!upgraded) return unauthenticated()
        return new Response(null, { status: 101 })
      }
      return new Response(null, { status: 404 })
    } catch (error) {
      return rejectionResponse(error)
    }
  }

  const websockets = {
    open(socket: ChannelSocket) {
      if (socket.data.eventSocket) openEventSocket(socket, socket.data.eventSocket)
    },
    message(socket: ChannelSocket, message: string | Uint8Array) {
      if (socket.data.eventSocket) {
        // The event socket is receive-only. Subscriptions still use signed HTTP requests.
        releaseEventSocket(socket)
        socket.close(1008)
        return
      }
      try {
        if (typeof message === 'string') {
          void handleTextMessage(socket, message)
        } else {
          handleBinaryMessage(socket, message)
        }
      } catch {
        socket.close(1011, 'channel handler failed')
      }
    },
    close(socket: ChannelSocket) {
      if (socket.data.eventSocket) {
        releaseEventSocket(socket)
        return
      }
      const data = socket.data
      const closing = data.stream
      data.stream?.inbound.markClosed()
      data.stream = undefined
      streamSockets.delete(socket)
      try {
        closing?.onClose?.()
      } catch {
        /* provider cleanup must never break the socket path */
      }
      // The socket's event subscriptions end with it; publish must not keep sending to it.
      for (const event of data.subscriptions) {
        for (const subscriber of eventSubscribers.get(event) ?? [])
          if (subscriber.kind === 'ws' && subscriber.socket === socket)
            unsubscribe(event, subscriber)
      }
      data.subscriptions.clear()
    },
  }

  return {
    bootstrapToken,
    windowBootstrapToken,
    bridgeScript,
    handle,
    websockets,
    publish,
    isListening,
    queuedBytes,
    registerStreamHandler,
    unregisterStreamHandler,
    closeWindowStreams,
    LEGACY_INVOKE_PROOF_CONTEXT,
  }
}

export type ChannelGateway = ReturnType<typeof createChannelGateway>
