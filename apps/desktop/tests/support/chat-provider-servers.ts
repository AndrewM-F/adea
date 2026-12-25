// Stand-in Telegram, Slack and Discord services for tests that run the real Pi host: one local HTTP
// and WebSocket server that speaks each provider's bot API, so the gateway's own requests, sockets
// and frames cross a real connection. Tokens are assembled at runtime and belong to nobody.
import type { Server, ServerWebSocket } from 'bun'

export type ChatProvider = 'telegram' | 'slack' | 'discord'
/** One reply the bot sent: the message it answers where the provider says so, and its text. */
export type ChatReply = Readonly<{ to: string | null; conversation: string; text: string }>
type Sent = Readonly<{ from?: 'person' | 'stranger'; elsewhere?: boolean; missed?: boolean }>

type SocketData = { provider: 'slack' | 'discord' }
type Socket = ServerWebSocket<SocketData>

const TELEGRAM_TOKEN = ['123456789', 'x'.repeat(35)].join(':')
const SLACK_TOKEN = ['xoxb', '1'.repeat(12), 'a'.repeat(24)].join('-')
const SLACK_APP_TOKEN = ['xapp', '1', 'A'.repeat(11), 'b'.repeat(30)].join('-')
const DISCORD_TOKEN = ['M'.repeat(26), 'G'.repeat(6), 'x'.repeat(38)].join('.')
const DISCORD_DM = '200000000000000001'

export function startChatProviders() {
  const replies: Record<ChatProvider, ChatReply[]> = { telegram: [], slack: [], discord: [] }
  const connections: Record<ChatProvider, number> = { telegram: 0, slack: 0, discord: 0 }
  const acknowledged = new Set<string>()
  const problems: string[] = []
  const updates: { update_id: number; message: Record<string, unknown> }[] = []
  const slackHistory: Record<string, any>[] = []
  const discordHistory: Record<string, any>[] = []
  const live: Partial<Record<'slack' | 'discord', Socket>> = {}
  let clock = 0
  let sequence = 0
  let telegramDown = false

  const expected = (actual: string | null, wanted: string) => {
    if (actual === wanted) return true
    problems.push('a request without its own credential')
    return false
  }

  async function telegram(request: Request, path: string): Promise<Response> {
    if (telegramDown) return new Response(null, { status: 502 })
    const [, bot, method] = path.split('/')
    if (!expected(bot ?? null, `bot${TELEGRAM_TOKEN}`))
      return Response.json({ ok: false, error_code: 401 }, { status: 401 })
    const body = request.method === 'POST' ? ((await request.json()) as any) : {}
    const result = (value: unknown) => Response.json({ ok: true, result: value })
    if (method === 'getMe')
      return result({
        id: 123456789,
        username: 'adea_fixture_bot',
        is_bot: true,
        can_join_groups: false,
      })
    if (method === 'getWebhookInfo') return result({ url: '' })
    if (method === 'getUpdates') {
      connections.telegram += 1
      await Bun.sleep(25)
      // Asking from an offset confirms everything before it, and Telegram never sends that again.
      while (updates[0] && updates[0].update_id < (body.offset ?? 0)) updates.shift()
      return result(updates.slice(0, body.limit ?? 100))
    }
    if (method === 'sendMessage') {
      const to = body.reply_parameters.message_id
      replies.telegram.push({ to: String(to), conversation: String(body.chat_id), text: body.text })
      return result({
        message_id: 5000 + replies.telegram.length,
        chat: { id: body.chat_id },
        reply_to_message: { message_id: to },
      })
    }
    problems.push(`Telegram ${method}`)
    return Response.json({ ok: false, error_code: 404 }, { status: 404 })
  }

  async function slack(request: Request, url: URL, path: string): Promise<Response> {
    const method = path.replace('/api/', '')
    const app = method === 'apps.connections.open'
    if (
      !expected(
        request.headers.get('authorization'),
        `Bearer ${app ? SLACK_APP_TOKEN : SLACK_TOKEN}`
      )
    )
      return Response.json({ ok: false, error: 'invalid_auth' })
    if (app) return Response.json({ ok: true, url: 'wss://slack.stand-in/link' })
    if (method === 'auth.test')
      return Response.json(
        { ok: true, user_id: 'U0BOT', bot_id: 'B0BOT', team_id: 'T1', team: 'Adea', user: 'octy' },
        { headers: { 'x-oauth-scopes': 'chat:write,im:history' } }
      )
    if (method === 'conversations.history') {
      const oldest = Number(url.searchParams.get('oldest'))
      const channel = url.searchParams.get('channel')
      return Response.json({
        ok: true,
        messages: slackHistory
          .filter((message) => message.channel === channel && Number(message.ts) > oldest)
          .toReversed(),
      })
    }
    if (method === 'chat.postMessage') {
      const body = (await request.json()) as any
      replies.slack.push({
        to: body.thread_ts ?? null,
        conversation: body.channel,
        text: body.text,
      })
      return Response.json({ ok: true, channel: body.channel, ts: slackTs() })
    }
    problems.push(`Slack ${method}`)
    return Response.json({ ok: false, error: 'unknown_method' })
  }

  async function discord(request: Request, url: URL, path: string): Promise<Response> {
    if (!expected(request.headers.get('authorization'), `Bot ${DISCORD_TOKEN}`))
      return new Response('{}', { status: 401 })
    if (path === '/api/v10/users/@me')
      return Response.json({ id: '100000000000000001', username: 'octy', bot: true })
    if (path === '/api/v10/oauth2/applications/@me')
      return Response.json({ id: '500000000000000001', bot_public: false })
    if (path === '/api/v10/gateway/bot') return Response.json({ url: 'wss://discord.stand-in' })
    const channel = /^\/api\/v10\/channels\/(\d+)\/messages$/.exec(path)?.[1]
    if (channel && request.method === 'POST') {
      const body = (await request.json()) as any
      replies.discord.push({
        to: body.message_reference.message_id,
        conversation: channel,
        text: body.content,
      })
      return Response.json({ id: snowflake(), channel_id: channel })
    }
    if (channel) {
      const after = BigInt(url.searchParams.get('after')!)
      return Response.json(
        discordHistory
          .filter((message) => message.channel_id === channel && BigInt(message.id) > after)
          .toReversed()
      )
    }
    problems.push(`Discord ${path}`)
    return new Response('{}', { status: 404 })
  }

  const server: Server<SocketData> = Bun.serve<SocketData>({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request, self) {
      const url = new URL(request.url)
      const [, provider] = url.pathname.split('/')
      const path = url.pathname.slice(provider!.length + 1)
      if (path.startsWith('/socket') && (provider === 'slack' || provider === 'discord'))
        return self.upgrade(request, { data: { provider } })
          ? undefined
          : new Response(null, { status: 400 })
      if (provider === 'telegram') return telegram(request, path)
      if (provider === 'slack') return slack(request, url, path)
      return discord(request, url, path)
    },
    websocket: {
      open(socket) {
        if (socket.data.provider === 'discord')
          return void socket.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 1000 } }))
        live.slack = socket
        connections.slack += 1
        socket.send(JSON.stringify({ type: 'hello' }))
      },
      message(socket, data) {
        const frame = JSON.parse(String(data))
        if (socket.data.provider === 'slack') return void acknowledged.add(frame.envelope_id)
        if (frame.op === 1) return void socket.send(JSON.stringify({ op: 11 }))
        if (frame.op !== 2) return void problems.push(`Discord op ${frame.op}`)
        // Direct messages only: the bot must not ask Discord for anything more.
        if (frame.d.token !== DISCORD_TOKEN || frame.d.intents !== 1 << 12)
          return void problems.push('Discord identify')
        live.discord = socket
        connections.discord += 1
        dispatch('READY', {})
      },
      close(socket) {
        if (live[socket.data.provider] === socket) delete live[socket.data.provider]
      },
    },
  })
  const local = `127.0.0.1:${server.port}`

  const slackTs = () => {
    clock += 1
    return `${Math.floor(Date.now() / 1000)}.${String(clock).padStart(6, '0')}`
  }
  const snowflake = () => String(600000000000000000n + BigInt(++clock))
  const dispatch = (type: string, d: unknown) =>
    live.discord?.send(JSON.stringify({ op: 0, t: type, s: ++sequence, d }))

  const origins: Record<string, string> = {
    'https://api.telegram.org': 'telegram',
    'https://slack.com': 'slack',
    'https://discord.com': 'discord',
  }

  /** Sends one message as the person's chat app would, twice, as a provider's retry does. */
  function send(provider: ChatProvider, text: string, options: Sent = {}): string {
    const stranger = options.from === 'stranger'
    if (provider === 'telegram') {
      const from = stranger ? 88 : 77
      const message = {
        message_id: ++clock,
        date: Math.floor(Date.now() / 1000),
        text,
        from: { id: from, is_bot: false },
        chat: { id: from, type: options.elsewhere ? 'group' : 'private' },
      }
      updates.push({ update_id: ++sequence, message }, { update_id: ++sequence, message })
      return String(message.message_id)
    }
    if (provider === 'slack') {
      const event = {
        type: 'message',
        channel: options.elsewhere ? 'C1' : stranger ? 'D2' : 'D1',
        channel_type: options.elsewhere ? 'channel' : 'im',
        user: stranger ? 'U2' : 'U1',
        text,
        ts: slackTs(),
      }
      slackHistory.push(event)
      for (const retry of options.missed ? [] : [0, 1])
        live.slack?.send(
          JSON.stringify({
            envelope_id: `env-${event.ts}-${retry}`,
            type: 'events_api',
            retry_attempt: retry,
            payload: { team_id: 'T1', event_id: `Ev-${event.ts}`, event },
          })
        )
      return event.ts
    }
    const message = {
      id: snowflake(),
      channel_id: stranger ? '200000000000000002' : DISCORD_DM,
      type: 0,
      author: { id: stranger ? '300000000000000002' : '300000000000000001' },
      timestamp: new Date().toISOString(),
      content: text,
      ...(options.elsewhere ? { guild_id: '700000000000000001' } : {}),
    }
    discordHistory.push(message)
    if (!options.missed) for (const _ of [0, 1]) dispatch('MESSAGE_CREATE', message)
    return message.id
  }

  return {
    replies,
    connections,
    acknowledged,
    problems,
    send,
    credentials: {
      telegram: { token: TELEGRAM_TOKEN },
      slack: { token: SLACK_TOKEN, appToken: SLACK_APP_TOKEN },
      discord: { token: DISCORD_TOKEN },
    },
    secrets: [TELEGRAM_TOKEN, SLACK_TOKEN, SLACK_APP_TOKEN, DISCORD_TOKEN],
    /** Ends the provider's connection, or refuses Telegram's polling until it is restored. */
    drop(provider: ChatProvider) {
      if (provider === 'telegram') telegramDown = true
      else live[provider]?.close(1012)
    },
    restore() {
      telegramDown = false
    },
    /** Sends a provider's official address to this server, and every other address as it is. */
    fetchImpl: ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input)
      const provider = origins[url.origin]
      return provider
        ? fetch(`http://${local}/${provider}${url.pathname}${url.search}`, init)
        : fetch(input, init)
    }) as typeof fetch,
    /** The socket addresses this server hands out, opened here instead. */
    socketAddress(url: string) {
      const host = new URL(url).hostname
      if (host === 'slack.stand-in') return `ws://${local}/slack/socket`
      if (host === 'discord.stand-in') return `ws://${local}/discord/socket`
      return url
    },
    stop: () => server.stop(true),
  }
}
