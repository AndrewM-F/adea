// Slack through its official interfaces only: the Web API with the bot token, and Socket Mode
// (an outbound WebSocket opened with the app-level token), so no public URL listens on this
// computer. Only direct messages between one person and the bot are read; channels stay out.
import type { ChannelEvent } from './contract'
import {
  ChannelError,
  type ChannelTransport,
  clip,
  nonEmpty,
  type OpenChannelSocket,
  openWebSocket,
  record,
  socketFrames,
} from './channel-transport'

const endpoint = 'https://slack.com/api'
const SLACK_TEXT_LIMIT = 4000

/** Bot scopes the gateway needs: read the bot's direct messages and answer in them. */
const SLACK_REQUIRED_SCOPES = ['chat:write', 'im:history'] as const

export type SlackCredentials = Readonly<{ token: string; appToken: string }>

const tokenRejected = new Set([
  'invalid_auth',
  'not_authed',
  'account_inactive',
  'token_revoked',
  'token_expired',
  'not_allowed_token_type',
])

/**
 * Slack's own trouble, which it answers with status 200: worth another try, not a refusal. The last
 * two are a workspace that is moving to Enterprise, unavailable until that is done.
 * https://docs.slack.dev/reference/methods/apps.connections.open
 */
const slackTrouble = new Set([
  'internal_error',
  'fatal_error',
  'service_unavailable',
  'request_timeout',
  'team_added_to_org',
  'org_login_required',
])

const ts = (value: unknown): value is string =>
  typeof value === 'string' && /^\d{1,12}\.\d{6}$/.test(value)

/** Slack treats `&`, `<` and `>` as markup; escaping them keeps a reply from pinging anyone. */
const escapeText = (text: string) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

/**
 * Slack sends a message with `&`, `<` and `>` escaped and with links and mentions as `<…>` tokens.
 * The agent reads what the person typed: links as their address, mentions as their name or ID.
 */
const readText = (text: string) =>
  text
    .replaceAll(/<([^<>|]+)(?:\|([^<>]*))?>/g, (_token, target: string, label?: string) => {
      if (/^[@#!]/.test(target)) {
        const sigil = target.startsWith('#') ? '#' : '@'
        return `${sigil}${(label || target.slice(1)).replace(/^[@#]/, '')}`
      }
      const address = target.replace(/^(?:mailto|tel):/, '')
      return !label || label === address || address.endsWith(`://${label}`)
        ? address
        : `${label} (${address})`
    })
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')

function compareSlackTs(a: string, b: string) {
  const [aSeconds = '0', aMicros = '0'] = a.split('.')
  const [bSeconds = '0', bMicros = '0'] = b.split('.')
  const seconds = BigInt(aSeconds) - BigInt(bSeconds)
  if (seconds !== 0n) return seconds < 0n ? -1 : 1
  return Math.sign(Number(aMicros) - Number(bMicros))
}

/** A direct message from a person, or undefined for anything else Slack sends. */
function readMessage(
  value: unknown,
  teamId: string | null,
  eventId: string | null,
  channel?: string
): ChannelEvent | undefined {
  const event = record(value)
  const conversationId = channel ?? event?.channel
  if (
    !event ||
    event.type !== 'message' ||
    (channel === undefined && event.channel_type !== 'im') ||
    !nonEmpty(conversationId) ||
    !conversationId.startsWith('D') ||
    !nonEmpty(event.user) ||
    event.bot_id !== undefined ||
    event.bot_profile !== undefined ||
    !ts(event.ts)
  )
    return undefined
  // Edits, deletions, joins and bot posts arrive as subtypes. Only a person's own new message
  // counts; a file share is kept so the person hears that attachments are not accepted.
  const subtype = event.subtype
  if (subtype !== undefined && subtype !== 'file_share' && subtype !== 'thread_broadcast')
    return undefined
  const text = typeof event.text === 'string' ? readText(event.text) : undefined
  const hasFiles = subtype === 'file_share' || (Array.isArray(event.files) && event.files.length)
  return {
    provider: 'slack',
    eventId,
    messageId: event.ts,
    teamId,
    conversationId,
    senderId: event.user,
    threadId: ts(event.thread_ts) && event.thread_ts !== event.ts ? event.thread_ts : null,
    sentAt: Math.floor(Number(event.ts) * 1000),
    ...(!hasFiles && text?.trim() && text.length <= SLACK_TEXT_LIMIT ? { text } : {}),
  }
}

export function createSlackTransport(
  credentials: SlackCredentials,
  fetchImpl: typeof fetch = fetch,
  open: OpenChannelSocket = openWebSocket
): ChannelTransport {
  // Tokens go only into an Authorization header, never a URL or a log line.
  if (!/^xoxb-[A-Za-z0-9-]{10,250}$/.test(credentials.token))
    throw new ChannelError('token_rejected')
  if (!/^xapp-[A-Za-z0-9-]{10,250}$/.test(credentials.appToken))
    throw new ChannelError('token_rejected')
  let team: string | null = null

  async function call(
    method: string,
    token: string,
    body: Record<string, unknown> | undefined,
    signal: AbortSignal,
    query?: Record<string, string>
  ): Promise<{ body: Record<string, unknown>; scopes: string | null }> {
    let response: Response
    let envelope: Record<string, unknown> | undefined
    try {
      const url = new URL(`${endpoint}/${method}`)
      for (const [key, value] of Object.entries(query ?? {})) url.searchParams.set(key, value)
      response = await fetchImpl(url, {
        method: body ? 'POST' : 'GET',
        redirect: 'error',
        headers: {
          authorization: `Bearer ${token}`,
          ...(body ? { 'content-type': 'application/json; charset=utf-8' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      })
      envelope = record(await response.json().catch(() => undefined))
    } catch {
      throw new ChannelError('unavailable')
    }
    if (response.status === 429 || envelope?.error === 'ratelimited') {
      const delay = Number(response.headers.get('retry-after'))
      throw new ChannelError('rate_limited', Number.isSafeInteger(delay) && delay > 0 ? delay : 1)
    }
    if (response.ok && envelope?.ok === true)
      return { body: envelope, scopes: response.headers.get('x-oauth-scopes') }
    const error = typeof envelope?.error === 'string' ? envelope.error : ''
    if (response.status === 401 || tokenRejected.has(error))
      throw new ChannelError('token_rejected')
    if (error === 'missing_scope') throw new ChannelError('missing_scopes')
    if (response.status >= 500 || !envelope || slackTrouble.has(error))
      throw new ChannelError('unavailable')
    throw new ChannelError('refused')
  }

  async function connectionUrl(signal: AbortSignal) {
    const { body } = await call('apps.connections.open', credentials.appToken, {}, signal)
    if (typeof body.url !== 'string' || !body.url.startsWith('wss://'))
      throw new ChannelError('unavailable')
    return body.url
  }

  return {
    async verify(signal) {
      const { body, scopes } = await call('auth.test', credentials.token, {}, signal)
      if (
        !nonEmpty(body.user_id) ||
        !nonEmpty(body.bot_id) ||
        !nonEmpty(body.team_id) ||
        typeof body.user !== 'string'
      )
        throw new ChannelError('refused')
      const granted = new Set((scopes ?? '').split(',').map((scope) => scope.trim()))
      if (SLACK_REQUIRED_SCOPES.some((scope) => !granted.has(scope)))
        throw new ChannelError('missing_scopes')
      // The app-level token must open Socket Mode; nothing else reads Slack events here.
      await connectionUrl(signal)
      team = body.team_id
      return {
        id: body.user_id,
        name: body.user,
        teamId: body.team_id,
        teamName: typeof body.team === 'string' ? body.team : null,
        invite: null,
      }
    },
    async listen(onEvent, signal, onReady) {
      const url = await connectionUrl(signal)
      const frames = socketFrames(open(url), signal)
      for (;;) {
        const next = await frames.next()
        if ('closed' in next) {
          signal.throwIfAborted()
          return
        }
        const frame = next.frame
        if (frame.type === 'disconnect') {
          frames.close()
          return
        }
        if (frame.type === 'hello') onReady()
        const envelopeId = frame.envelope_id
        if (!nonEmpty(envelopeId)) continue
        if (frame.type === 'events_api') {
          const payload = record(frame.payload)
          const event = readMessage(
            payload?.event,
            nonEmpty(payload?.team_id) ? payload.team_id : null,
            nonEmpty(payload?.event_id) ? payload.event_id : null
          )
          // The event is admitted durably before Slack hears it arrived; a crash in between
          // makes Slack retry it, and the gateway's dedupe keeps that to one turn.
          if (event) onEvent(event)
        }
        frames.send(JSON.stringify({ envelope_id: envelopeId }))
      }
    },
    async history(conversationId, after, signal) {
      const { body } = await call('conversations.history', credentials.token, undefined, signal, {
        channel: conversationId,
        oldest: after,
        inclusive: 'false',
        limit: '50',
      })
      if (!Array.isArray(body.messages)) throw new ChannelError('unavailable')
      return body.messages
        .map((message) => readMessage(message, team, null, conversationId))
        .filter((event): event is ChannelEvent => event !== undefined)
        .toSorted((a, b) => compareSlackTs(a.messageId, b.messageId))
    },
    async reply(target, text, _nonce, signal) {
      const { body } = await call(
        'chat.postMessage',
        credentials.token,
        {
          channel: target.conversationId,
          text: escapeText(clip(text, SLACK_TEXT_LIMIT)),
          ...(target.threadId ? { thread_ts: target.threadId } : {}),
          mrkdwn: false,
          unfurl_links: false,
          unfurl_media: false,
        },
        signal
      )
      if (body.channel !== target.conversationId || !ts(body.ts))
        throw new ChannelError('unavailable')
      return body.ts
    },
    compare: compareSlackTs,
  }
}
