// The provider-neutral side of a Slack or Discord transport: the operations every provider
// offers the shared gateway, the failures it can report, and a socket a test can stand in for.
import type { ChannelEvent } from './contract'

export type ChannelFailure =
  | 'unavailable'
  | 'token_rejected'
  | 'rate_limited'
  | 'refused'
  /** The bot token lacks a scope or intent the gateway needs; the reason names what is missing. */
  | 'missing_scopes'
  /** Anyone could add this bot. The person makes it private before Adea links it. */
  | 'public_bot'

export class ChannelError extends Error {
  constructor(
    readonly code: ChannelFailure,
    readonly retryAfterSeconds = 0
  ) {
    super(code)
    this.name = 'ChannelError'
  }
}

/** The part of a WebSocket a transport uses. */
export type ChannelSocket = {
  send(text: string): void
  close(code?: number): void
  addEventListener(type: 'open', listener: () => void): void
  addEventListener(type: 'close', listener: (event?: { code?: number }) => void): void
  addEventListener(type: 'error', listener: () => void): void
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void
}

export type OpenChannelSocket = (url: string) => ChannelSocket

export const openWebSocket: OpenChannelSocket = (url) => new WebSocket(url) as ChannelSocket

type ChannelAccount = Readonly<{
  id: string
  name: string
  teamId: string | null
  teamName: string | null
  /** Discord: where the owner adds the bot to a server they share, without which no one can DM it. */
  invite: string | null
}>

type ReplyTarget = Readonly<{
  conversationId: string
  messageId: string
  threadId: string | null
}>

export type ChannelTransport = Readonly<{
  /** Checks the credentials and the bot's own settings; fails closed with an honest reason. */
  verify(signal: AbortSignal): Promise<ChannelAccount>
  /**
   * Holds one realtime connection. Each event is handed over before the provider is told it
   * arrived. `onReady` is told once new messages reach this connection. Resolves when the provider
   * closes the connection and asks for a new one.
   */
  listen(
    onEvent: (event: ChannelEvent) => void,
    signal: AbortSignal,
    onReady: () => void
  ): Promise<void>
  /** Messages in one conversation after `after`, oldest first: catch-up after a restart. */
  history(conversationId: string, after: string, signal: AbortSignal): Promise<ChannelEvent[]>
  /** Posts one plain-text reply correlated to the message it answers; returns its message ID. */
  reply(target: ReplyTarget, text: string, nonce: string, signal: AbortSignal): Promise<string>
  /** Orders two message IDs of one conversation, for the catch-up cursor only. */
  compare(a: string, b: string): number
}>

export const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined

export const nonEmpty = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 200

/** Cuts a reply to the provider's limit on a whole character. */
export const clip = (text: string, limit: number) =>
  text.length > limit ? `${text.slice(0, limit - 1).toWellFormed()}…` : text

/**
 * Reads one socket's messages in order. Ends when the socket closes (with its close code) or the
 * signal aborts; a malformed frame is skipped.
 */
export function socketFrames(socket: ChannelSocket, signal: AbortSignal) {
  const frames: Record<string, unknown>[] = []
  let closed: { code: number } | undefined
  let wake: (() => void) | undefined
  const notify = () => {
    const next = wake
    wake = undefined
    next?.()
  }
  socket.addEventListener('message', (event) => {
    if (typeof event.data !== 'string') return
    try {
      const frame = record(JSON.parse(event.data))
      if (frame) frames.push(frame)
    } catch {
      return
    }
    notify()
  })
  socket.addEventListener('close', (event) => {
    closed = { code: event?.code ?? 1006 }
    notify()
  })
  socket.addEventListener('error', () => {
    closed ??= { code: 1006 }
    notify()
  })
  const abort = () => {
    socket.close(1000)
    closed ??= { code: 1000 }
    notify()
  }
  signal.addEventListener('abort', abort, { once: true })
  return {
    async next(): Promise<
      Readonly<{ frame: Record<string, unknown> }> | Readonly<{ closed: number }>
    > {
      const ended = () => closed !== undefined
      while (!frames.length && !ended()) await new Promise<void>((resolve) => (wake = resolve))
      const frame = frames.shift()
      if (frame) return { frame }
      signal.removeEventListener('abort', abort)
      return { closed: closed!.code }
    },
    send(text: string) {
      if (!closed) socket.send(text)
    },
    close(code = 1000) {
      socket.close(code)
    },
  }
}
