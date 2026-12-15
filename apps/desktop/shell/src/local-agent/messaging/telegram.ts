// The JSON transport is adapted from Orca's telegram-http-transport.ts at
// b0b4b139335be1bc59772489a8d8a05f66baca5d (Lovecast Inc., MIT; see NOTICE).
const endpoint = 'https://api.telegram.org'
const pollSeconds = 25

const TELEGRAM_TEXT_LIMIT = 4000

type TelegramFailure =
  | 'unavailable'
  | 'token_rejected'
  | 'polling_conflict'
  | 'rate_limited'
  | 'refused'

export class TelegramError extends Error {
  constructor(
    readonly code: TelegramFailure,
    readonly retryAfterSeconds = 0
  ) {
    super(code)
    this.name = 'TelegramError'
  }
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined

const positiveId = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0

export type PrivateMessage = Readonly<{
  chatId: number
  senderId: number
  messageId: number
  sentAtSeconds: number
  text?: string
}>

type TelegramUpdate = Readonly<{ id: number; message?: PrivateMessage }>

function readUpdate(value: unknown): TelegramUpdate {
  const update = record(value)
  const id = update?.update_id
  if (!positiveId(id) || id === Number.MAX_SAFE_INTEGER) throw new TelegramError('unavailable')
  const message = record(update?.message)
  const chat = record(message?.chat)
  const sender = record(message?.from)
  if (
    chat?.type !== 'private' ||
    !positiveId(chat.id) ||
    sender?.is_bot !== false ||
    !positiveId(sender.id) ||
    sender.id !== chat.id ||
    !positiveId(message?.message_id) ||
    !positiveId(message.date) ||
    message.is_topic_message === true ||
    message.sender_chat !== undefined ||
    message.forward_origin !== undefined ||
    message.via_bot !== undefined
  ) {
    return { id }
  }
  const text = message.text
  return {
    id,
    message: {
      chatId: chat.id,
      senderId: sender.id,
      messageId: message.message_id,
      sentAtSeconds: message.date,
      ...(typeof text === 'string' && text.trim() && text.length <= TELEGRAM_TEXT_LIMIT
        ? { text }
        : {}),
    },
  }
}

export function createTelegramTransport(token: string, fetchImpl = fetch) {
  // The token forms a URL path segment. Reject malformed credentials before building a URL.
  if (!/^\d{1,16}:[A-Za-z0-9_-]{30,75}$/.test(token)) throw new TelegramError('token_rejected')

  async function call(
    method: 'getMe' | 'getWebhookInfo' | 'getUpdates' | 'sendMessage',
    body: Record<string, unknown>,
    signal: AbortSignal,
    timeout = 10_000
  ): Promise<unknown> {
    let status: number
    let envelope: Record<string, unknown> | undefined
    try {
      const response = await fetchImpl(`${endpoint}/bot${token}/${method}`, {
        method: 'POST',
        redirect: 'error',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
      })
      status = response.status
      envelope = record(await response.json().catch(() => undefined))
      if (response.ok && envelope?.ok === true && Object.hasOwn(envelope, 'result'))
        return envelope.result
    } catch {
      // Fetch errors and Telegram descriptions can include the credential-bearing URL.
      throw new TelegramError('unavailable')
    }
    if (status === 401 || status === 404) throw new TelegramError('token_rejected')
    if (status === 409) throw new TelegramError('polling_conflict')
    if (status === 429) {
      const delay = record(envelope?.parameters)?.retry_after
      throw new TelegramError('rate_limited', positiveId(delay) ? delay : 1)
    }
    if (status >= 400 && status < 500) throw new TelegramError('refused')
    throw new TelegramError('unavailable')
  }

  return {
    async verify(signal: AbortSignal) {
      const bot = record(await call('getMe', {}, signal))
      if (
        bot?.is_bot !== true ||
        !positiveId(bot.id) ||
        String(bot.id) !== token.split(':', 1)[0] ||
        typeof bot.username !== 'string' ||
        !/^[A-Za-z0-9_]{5,32}$/.test(bot.username) ||
        bot.can_join_groups !== false
      ) {
        throw new TelegramError('refused')
      }
      const webhook = record(await call('getWebhookInfo', {}, signal))
      if (webhook?.url !== '') throw new TelegramError('polling_conflict')
      return { id: bot.id, username: bot.username }
    },
    async poll(offset: number | undefined, signal: AbortSignal) {
      const batch = await call(
        'getUpdates',
        { offset, timeout: pollSeconds, limit: 25, allowed_updates: ['message'] },
        signal,
        (pollSeconds + 10) * 1000
      )
      if (!Array.isArray(batch) || batch.length > 25) throw new TelegramError('unavailable')
      return batch.map(readUpdate).toSorted((a, b) => a.id - b.id)
    },
    async reply(message: PrivateMessage, text: string, signal: AbortSignal) {
      const reply = record(
        await call(
          'sendMessage',
          {
            chat_id: message.chatId,
            text:
              text.length > TELEGRAM_TEXT_LIMIT
                ? `${text.slice(0, TELEGRAM_TEXT_LIMIT - 1).toWellFormed()}…`
                : text,
            reply_parameters: { message_id: message.messageId, allow_sending_without_reply: false },
            link_preview_options: { is_disabled: true },
            protect_content: true,
          },
          signal
        )
      )
      if (
        !positiveId(reply?.message_id) ||
        record(reply?.chat)?.id !== message.chatId ||
        record(reply?.reply_to_message)?.message_id !== message.messageId
      ) {
        throw new TelegramError('unavailable')
      }
      return reply.message_id
    },
  }
}
