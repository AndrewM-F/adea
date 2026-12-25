// Discord through its official interfaces only: the REST API and the Gateway with a bot token.
// The bot asks for the Direct Messages intent alone, so it never reads server channels, and it
// must be private (Public Bot off) so nobody else can add it.
import type { ChannelEvent } from './contract'
import {
  ChannelError,
  type ChannelTransport,
  clip,
  type OpenChannelSocket,
  openWebSocket,
  record,
  socketFrames,
} from './channel-transport'

const endpoint = 'https://discord.com/api/v10'
const DISCORD_TEXT_LIMIT = 2000
/** DIRECT_MESSAGES (1 << 12). Direct messages carry their text without the privileged intent. */
const DIRECT_MESSAGES_INTENT = 1 << 12
/** SUPPRESS_EMBEDS: a reply never unfurls a link preview. */
const SUPPRESS_EMBEDS = 1 << 2

const snowflake = (value: unknown): value is string =>
  typeof value === 'string' && /^\d{15,21}$/.test(value)

function compareSnowflakes(a: string, b: string) {
  const difference = BigInt(a) - BigInt(b)
  return difference === 0n ? 0 : difference < 0n ? -1 : 1
}

/** A direct message from a person, or undefined for anything else the Gateway sends. */
function readMessage(value: unknown): ChannelEvent | undefined {
  const message = record(value)
  const author = record(message?.author)
  if (
    !message ||
    message.guild_id !== undefined ||
    message.webhook_id !== undefined ||
    // Default messages and replies only; joins, pins and calls are not something to answer.
    (message.type !== 0 && message.type !== 19) ||
    !snowflake(message.id) ||
    !snowflake(message.channel_id) ||
    !author ||
    !snowflake(author.id) ||
    author.bot === true ||
    author.system === true
  )
    return undefined
  const sentAt = typeof message.timestamp === 'string' ? Date.parse(message.timestamp) : NaN
  if (!Number.isFinite(sentAt)) return undefined
  const content = message.content
  const attached =
    (Array.isArray(message.attachments) && message.attachments.length > 0) ||
    (Array.isArray(message.sticker_items) && message.sticker_items.length > 0)
  return {
    provider: 'discord',
    eventId: null,
    messageId: message.id,
    teamId: null,
    conversationId: message.channel_id,
    senderId: author.id,
    threadId: null,
    sentAt,
    ...(!attached &&
    typeof content === 'string' &&
    content.trim() &&
    content.length <= DISCORD_TEXT_LIMIT
      ? { text: content }
      : {}),
  }
}

export function createDiscordTransport(
  token: string,
  fetchImpl: typeof fetch = fetch,
  open: OpenChannelSocket = openWebSocket,
  platform: string = process.platform
): ChannelTransport {
  // Tokens go only into an Authorization header or the Gateway identify frame, never a URL or log.
  if (!/^[A-Za-z0-9_.-]{50,100}$/.test(token)) throw new ChannelError('token_rejected')

  async function call(
    path: string,
    signal: AbortSignal,
    body?: Record<string, unknown>
  ): Promise<unknown> {
    let response: Response
    let parsed: unknown
    try {
      response = await fetchImpl(`${endpoint}${path}`, {
        method: body ? 'POST' : 'GET',
        redirect: 'error',
        headers: {
          authorization: `Bot ${token}`,
          'user-agent': 'DiscordBot (https://gitlab.com/adea-ai/ade/adea, 1)',
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      })
      parsed = await response.json().catch(() => undefined)
    } catch {
      throw new ChannelError('unavailable')
    }
    if (response.ok) return parsed
    if (response.status === 401) throw new ChannelError('token_rejected')
    if (response.status === 429) {
      const delay = Number(record(parsed)?.retry_after)
      throw new ChannelError(
        'rate_limited',
        Number.isFinite(delay) ? Math.max(1, Math.ceil(delay)) : 1
      )
    }
    if (response.status >= 400 && response.status < 500) throw new ChannelError('refused')
    throw new ChannelError('unavailable')
  }

  return {
    async verify(signal) {
      const user = record(await call('/users/@me', signal))
      if (user?.bot !== true || !snowflake(user.id) || typeof user.username !== 'string')
        throw new ChannelError('refused')
      const application = record(await call('/oauth2/applications/@me', signal))
      if (!application || !snowflake(application.id)) throw new ChannelError('unavailable')
      if (application.bot_public !== false) throw new ChannelError('public_bot')
      return {
        id: user.id,
        name: user.username,
        teamId: null,
        teamName: null,
        // Asks for no server permissions: the bot only ever answers direct messages.
        invite: `https://discord.com/oauth2/authorize?client_id=${application.id}&scope=bot&permissions=0`,
      }
    },
    async listen(onEvent, signal, onReady) {
      const gateway = record(await call('/gateway/bot', signal))
      if (typeof gateway?.url !== 'string' || !gateway.url.startsWith('wss://'))
        throw new ChannelError('unavailable')
      const frames = socketFrames(open(`${gateway.url}/?v=10&encoding=json`), signal)
      let sequence: number | null = null
      let acknowledged = true
      let beat: ReturnType<typeof setInterval> | undefined
      const heartbeat = () => {
        // No acknowledgement since the last beat: the connection is a zombie. Start again.
        if (!acknowledged) return frames.close(4000)
        acknowledged = false
        frames.send(JSON.stringify({ op: 1, d: sequence }))
      }
      try {
        for (;;) {
          const next = await frames.next()
          if ('closed' in next) {
            signal.throwIfAborted()
            if (next.closed === 4004) throw new ChannelError('token_rejected')
            // Disallowed or invalid intents: the bot was set up in a way Adea will not use.
            if (next.closed === 4013 || next.closed === 4014)
              throw new ChannelError('missing_scopes')
            return
          }
          const frame = next.frame
          if (typeof frame.s === 'number') sequence = frame.s
          switch (frame.op) {
            case 10: {
              const interval = Number(record(frame.d)?.heartbeat_interval)
              if (!Number.isFinite(interval) || interval < 1000) return frames.close(4000)
              beat = setInterval(heartbeat, interval)
              frames.send(
                JSON.stringify({
                  op: 2,
                  d: {
                    token,
                    intents: DIRECT_MESSAGES_INTENT,
                    properties: { os: platform, browser: 'adea', device: 'adea' },
                  },
                })
              )
              break
            }
            case 11:
              acknowledged = true
              break
            case 1:
              frames.send(JSON.stringify({ op: 1, d: sequence }))
              break
            case 7:
            case 9:
              // Reconnect or an invalid session: a fresh identify plus catch-up recovers.
              frames.close(4000)
              return
            case 0: {
              if (frame.t === 'READY') onReady()
              if (frame.t !== 'MESSAGE_CREATE') break
              const event = readMessage(frame.d)
              if (event) onEvent(event)
              break
            }
          }
        }
      } finally {
        if (beat) clearInterval(beat)
      }
    },
    async history(conversationId, after, signal) {
      if (!snowflake(conversationId) || !snowflake(after)) throw new ChannelError('refused')
      const batch = await call(
        `/channels/${conversationId}/messages?after=${after}&limit=50`,
        signal
      )
      if (!Array.isArray(batch)) throw new ChannelError('unavailable')
      return batch
        .map(readMessage)
        .filter((event): event is ChannelEvent => event !== undefined)
        .toSorted((a, b) => compareSnowflakes(a.messageId, b.messageId))
    },
    async reply(target, text, nonce, signal) {
      if (!snowflake(target.conversationId) || !snowflake(target.messageId))
        throw new ChannelError('refused')
      const sent = record(
        await call(`/channels/${target.conversationId}/messages`, signal, {
          content: clip(text, DISCORD_TEXT_LIMIT),
          message_reference: {
            message_id: target.messageId,
            channel_id: target.conversationId,
            fail_if_not_exists: true,
          },
          allowed_mentions: { parse: [], replied_user: false },
          flags: SUPPRESS_EMBEDS,
          // Discord drops a second send with the same nonce, so a lost answer is never posted twice.
          nonce: nonce.slice(0, 25),
          enforce_nonce: true,
        })
      )
      if (!snowflake(sent?.id) || sent.channel_id !== target.conversationId)
        throw new ChannelError('unavailable')
      return sent.id
    },
    compare: compareSnowflakes,
  }
}
