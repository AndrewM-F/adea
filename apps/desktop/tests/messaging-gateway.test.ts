// The shared messaging gateway (#436) against provider fakes: Slack (Web API + Socket Mode) and
// Discord (REST + Gateway) pair, prove a round trip, dedupe retries, reject anything outside the
// one authorized conversation, survive a restart, and revoke on their own. Telegram's saved
// pairings carry over untouched.
import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { ChannelSocket } from '../shell/src/local-agent/messaging/channel-transport'
import {
  createMessagingConnector,
  type WorkerResult,
} from '../shell/src/local-agent/messaging/connector'
import type { MessagingBinding } from '../shell/src/local-agent/messaging/contract'
import { createDiscordTransport } from '../shell/src/local-agent/messaging/discord'
import { createSlackTransport } from '../shell/src/local-agent/messaging/slack'
import { unstartedMessagingTurn } from '../shell/src/local-agent/messaging/turn-state'
import { openLocalAgentStore } from '../shell/src/local-agent/store'

const WORKSPACE = 'workspace-1'
// Shaped like real tokens, assembled at runtime so no secret scanner mistakes them for one.
const SLACK_TOKEN = ['xoxb', '1'.repeat(12), 'a'.repeat(24)].join('-')
const SLACK_APP_TOKEN = ['xapp', '1', 'A'.repeat(11), 'b'.repeat(30)].join('-')
const DISCORD_TOKEN = ['M'.repeat(26), 'G'.repeat(6), 'x'.repeat(38)].join('.')
const DISCORD_BOT = '100000000000000001'
const DISCORD_DM = '200000000000000001'
const DISCORD_PERSON = '300000000000000001'

const until = async (check: () => boolean, ms = 3000) => {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not reached')
    await Bun.sleep(5)
  }
}

class FakeSocket implements ChannelSocket {
  sent: Record<string, any>[] = []
  closed = false
  private listeners = new Map<string, ((event?: any) => void)[]>()
  addEventListener(type: string, listener: (event?: any) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
  }
  send(text: string) {
    this.sent.push(JSON.parse(text))
  }
  close(code = 1000) {
    if (this.closed) return
    this.closed = true
    for (const listener of this.listeners.get('close') ?? []) listener({ code })
  }
  push(frame: unknown) {
    for (const listener of this.listeners.get('message') ?? [])
      listener({ data: JSON.stringify(frame) })
  }
}

function sockets() {
  const opened: { url: string; socket: FakeSocket }[] = []
  return {
    opened,
    open: (url: string) => {
      const socket = new FakeSocket()
      opened.push({ url, socket })
      return socket
    },
    latest: () => opened.at(-1)!.socket,
  }
}

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

function harness(
  fetchImpl: typeof fetch,
  network: ReturnType<typeof sockets>,
  options: {
    run?: (
      binding: MessagingBinding,
      message: { messageId: string | number; text?: string }
    ) => Promise<WorkerResult>
    path?: string
  } = {}
) {
  const store = openLocalAgentStore(options.path ?? ':memory:')
  const vault = new Map<string, string>()
  const turns: string[] = []
  const connector = createMessagingConnector({
    store,
    workspaceId: () => WORKSPACE,
    eligible: () => true,
    run:
      options.run ??
      (async (_binding, message) => {
        turns.push(String(message.messageId))
        return { state: 'answer', text: `echo ${message.text}` }
      }),
    secrets: {
      get: (id) => vault.get(id),
      set: (id, token) => vault.set(id, token),
      delete: (id) => vault.delete(id),
    },
    fetchImpl,
    openSocket: network.open,
  })
  cleanups.push(() => connector.close())
  return { store, vault, turns, connector }
}

// ---- Slack fake --------------------------------------------------------------------------------

function slackFake(scopes = 'chat:write,im:history') {
  const posts: Record<string, any>[] = []
  let history: Record<string, any>[] = []
  let failPost: 'lost' | undefined
  let trouble: string | undefined
  let tick = 0
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    expect(url.origin).toBe('https://slack.com')
    // Credentials travel in the Authorization header only.
    expect(url.search).not.toContain(SLACK_TOKEN.slice(0, 4))
    const auth = new Headers(init?.headers).get('authorization')
    const method = url.pathname.replace('/api/', '')
    if (trouble) return Response.json({ ok: false, error: trouble })
    if (method === 'apps.connections.open') {
      expect(auth).toBe(`Bearer ${SLACK_APP_TOKEN}`)
      return Response.json({ ok: true, url: 'wss://wss-primary.slack.test/link' })
    }
    expect(auth).toBe(`Bearer ${SLACK_TOKEN}`)
    if (method === 'auth.test')
      return Response.json(
        { ok: true, user_id: 'U0BOT', bot_id: 'B0BOT', team_id: 'T1', team: 'Adea', user: 'octy' },
        { headers: { 'x-oauth-scopes': scopes } }
      )
    if (method === 'conversations.history') {
      const oldest = url.searchParams.get('oldest')!
      return Response.json({
        ok: true,
        messages: history.filter((message) => Number(message.ts) > Number(oldest)).toReversed(),
      })
    }
    if (method === 'chat.postMessage') {
      const body = JSON.parse(String(init?.body))
      posts.push(body)
      if (failPost === 'lost') throw new Error('response lost')
      return Response.json({
        ok: true,
        channel: body.channel,
        ts: `1800000000.${String(++tick).padStart(6, '0')}`,
      })
    }
    throw new Error(`unexpected Slack method ${method}`)
  }) as typeof fetch
  return {
    fetchImpl,
    posts,
    setHistory: (messages: Record<string, any>[]) => (history = messages),
    losePosts: () => (failPost = 'lost'),
    haveTrouble: (error: string) => (trouble = error),
  }
}

let slackClock = 0
const slackTs = () => {
  slackClock += 1
  return `${Math.floor(Date.now() / 1000)}.${String(slackClock).padStart(6, '0')}`
}

const slackMessage = (text: string, extra: Record<string, unknown> = {}) => ({
  type: 'message',
  channel: 'D1',
  channel_type: 'im',
  user: 'U1',
  text,
  ts: slackTs(),
  ...extra,
})

let envelopes = 0
const slackEnvelope = (
  event: Record<string, unknown>,
  eventId = `Ev${++envelopes}`,
  team = 'T1',
  retry = 0
) => ({
  envelope_id: `env-${++envelopes}`,
  type: 'events_api',
  retry_attempt: retry,
  payload: { team_id: team, event_id: eventId, event },
})

async function pairSlack(
  slack: ReturnType<typeof slackFake>,
  network: ReturnType<typeof sockets>,
  path?: string
) {
  const h = harness(slack.fetchImpl, network, path ? { path } : {})
  const agentId = 'agent-octy'
  const pairing = await h.connector.connectChannel(
    agentId,
    'slack',
    { token: SLACK_TOKEN, appToken: SLACK_APP_TOKEN },
    () => true
  )
  expect(pairing.code.length).toBeGreaterThanOrEqual(16)
  expect(pairing.link).toBeNull()
  await until(() => network.opened.length > 0)
  const socket = network.latest()
  socket.push({ type: 'hello' })
  return { ...h, agentId, pairing, socket }
}

describe('Slack through the shared gateway', () => {
  test('a bot without the direct-message scopes stays disabled with the reason', async () => {
    const network = sockets()
    const slack = slackFake('chat:write')
    const h = harness(slack.fetchImpl, network)
    await expect(
      h.connector.connectChannel(
        'agent-octy',
        'slack',
        { token: SLACK_TOKEN, appToken: SLACK_APP_TOKEN },
        () => true
      )
    ).rejects.toMatchObject({ code: 'missing_scopes' })
    expect(h.connector.list('agent-octy')).toEqual([])
    expect(h.vault.size).toBe(0)
  })

  test('pairs one direct message, proves a correlated reply, and dedupes retries', async () => {
    const network = sockets()
    const slack = slackFake()
    const { connector, socket, pairing, agentId, turns } = await pairSlack(slack, network)
    expect(connector.list(agentId)[0]).toMatchObject({
      provider: 'slack',
      username: 'octy',
      team: 'Adea',
      paired: false,
      activity: 'waiting_for_pairing',
    })
    // A wrong code, and a code posted in a channel, authorize nothing.
    socket.push(slackEnvelope(slackMessage('not-the-code')))
    socket.push(
      slackEnvelope(slackMessage(pairing.code, { channel: 'C1', channel_type: 'channel' }))
    )
    await until(() => socket.sent.length === 2)
    expect(connector.list(agentId)[0]!.paired).toBe(false)
    const pairingEvent = slackEnvelope(slackMessage(pairing.code))
    socket.push(pairingEvent)
    await until(() => connector.list(agentId)[0]!.paired)
    expect(connector.list(agentId)[0]!.activity).toBe('waiting_for_reply')
    // Slack retries the pairing event: it stays one pairing and never becomes a turn.
    socket.push({ ...pairingEvent, envelope_id: 'env-retry-pair', retry_attempt: 1 })

    const first = slackMessage('hello octy', { thread_ts: '1700000000.000001' })
    socket.push(slackEnvelope(first, 'EvFirst'))
    await until(() => slack.posts.length === 1)
    expect(slack.posts[0]).toEqual({
      channel: 'D1',
      text: 'echo hello octy',
      thread_ts: '1700000000.000001',
      mrkdwn: false,
      unfurl_links: false,
      unfurl_media: false,
    })
    await until(() => connector.list(agentId)[0]!.activity === 'ready')
    expect(connector.list(agentId)[0]!.provedAt).not.toBeNull()
    // Every envelope is acknowledged so Slack stops retrying.
    expect(socket.sent.every((frame) => typeof frame.envelope_id === 'string')).toBe(true)

    // The same event retried with distinct retry headers, and the same message under another
    // event ID, are one turn and one reply.
    socket.push(slackEnvelope(first, 'EvFirst', 'T1', 1))
    socket.push(slackEnvelope(first, 'EvFirstAgain', 'T1', 2))
    // Two thread roots from the same sender each get their own reply in their own thread.
    const rootA = slackMessage('in thread A', { thread_ts: '1700000000.000010' })
    const rootB = slackMessage('in thread B', { thread_ts: '1700000000.000020' })
    socket.push(slackEnvelope(rootA))
    socket.push(slackEnvelope(rootB))
    await until(() => slack.posts.length === 3)
    await Bun.sleep(30)
    expect(slack.posts.map((post) => post.thread_ts)).toEqual([
      '1700000000.000001',
      '1700000000.000010',
      '1700000000.000020',
    ])
    expect(turns).toEqual([first.ts, rootA.ts, rootB.ts])
  })

  test('trouble at Slack is tried again; it never stops the connection for good', async () => {
    const slack = slackFake()
    const api = createSlackTransport(
      { token: SLACK_TOKEN, appToken: SLACK_APP_TOKEN },
      slack.fetchImpl
    )
    const failure = (error: string) => {
      slack.haveTrouble(error)
      return api
        .history('D1', '1700000000.000001', AbortSignal.timeout(1000))
        .catch((thrown: unknown) => (thrown as { code?: string }).code)
    }
    for (const error of [
      'internal_error',
      'fatal_error',
      'service_unavailable',
      'request_timeout',
      'team_added_to_org',
      'org_login_required',
    ])
      expect(await failure(error)).toBe('unavailable')
    // A token that no longer works, or a bot that is not allowed, still stops with its reason.
    for (const error of [
      'invalid_auth',
      'not_authed',
      'account_inactive',
      'token_revoked',
      'token_expired',
      'not_allowed_token_type',
    ])
      expect(await failure(error)).toBe('token_rejected')
    expect(await failure('missing_scope')).toBe('missing_scopes')
    expect(await failure('access_denied')).toBe('refused')
  })

  test('the agent reads what the person typed, not Slack’s escaped markup', async () => {
    const network = sockets()
    const slack = slackFake()
    const { connector, pairing, socket, turns } = await pairSlack(slack, network)
    expect(pairing.code).toMatch(/^[a-z0-9]+$/)
    socket.push(slackEnvelope(slackMessage(pairing.code)))
    await until(() => connector.list('agent-octy')[0]!.paired)
    socket.push(
      slackEnvelope(
        slackMessage(
          'if a &lt; b &amp;&amp; c, see <https://adea.dev/docs?a=1&amp;b=2> or <https://adea.dev|the site>, <http://adea.dev|adea.dev>, <mailto:a@adea.dev|a@adea.dev>, <@U2>, <#C1|general> &amp;lt;'
        )
      )
    )
    await until(() => slack.posts.length === 1)
    expect(turns.length).toBe(1)
    // The fake agent echoes its input; the reply is escaped once more on its way out.
    const unescaped = String(slack.posts[0]!.text)
      .replaceAll('&lt;', '<')
      .replaceAll('&gt;', '>')
      .replaceAll('&amp;', '&')
    expect(unescaped).toBe(
      'echo if a < b && c, see https://adea.dev/docs?a=1&b=2 or the site (https://adea.dev), http://adea.dev, a@adea.dev, @U2, #general &lt;'
    )
  })

  test('another sender, another conversation, another team and bot posts fail closed', async () => {
    const network = sockets()
    const slack = slackFake()
    const { connector, socket, pairing, agentId, turns } = await pairSlack(slack, network)
    socket.push(slackEnvelope(slackMessage(pairing.code)))
    await until(() => connector.list(agentId)[0]!.paired)
    socket.push(slackEnvelope(slackMessage('wrong sender', { user: 'U2' })))
    socket.push(slackEnvelope(slackMessage('wrong conversation', { channel: 'D9' })))
    socket.push(slackEnvelope(slackMessage('another workspace'), 'EvX', 'T2'))
    socket.push(slackEnvelope(slackMessage('a bot', { bot_id: 'B9' })))
    socket.push(slackEnvelope(slackMessage('edited', { subtype: 'message_changed' })))
    socket.push(slackEnvelope(slackMessage('&lt;!channel&gt; &amp; you')))
    await until(() => slack.posts.length === 1)
    await Bun.sleep(30)
    expect(turns.length).toBe(1)
    // Markup in the reply is escaped so it can never ping a channel.
    expect(slack.posts[0]!.text).toBe('echo &lt;!channel&gt; &amp; you')
  })

  test('an attachment is refused visibly, and a reply after revoke is never sent', async () => {
    const network = sockets()
    const slack = slackFake()
    let release: (() => void) | undefined
    const h = harness(slack.fetchImpl, network, {
      run: async () => {
        await new Promise<void>((resolve) => (release = resolve))
        return { state: 'answer', text: 'too late' }
      },
    })
    const pairing = await h.connector.connectChannel(
      'agent-octy',
      'slack',
      { token: SLACK_TOKEN, appToken: SLACK_APP_TOKEN },
      () => true
    )
    await until(() => network.opened.length > 0)
    const socket = network.latest()
    socket.push(slackEnvelope(slackMessage(pairing.code)))
    await until(() => h.connector.list('agent-octy')[0]!.paired)
    socket.push(slackEnvelope(slackMessage('see file', { subtype: 'file_share', files: [{}] })))
    await until(() => h.connector.list('agent-octy')[0]!.activity === 'attachment_unsupported')
    socket.push(slackEnvelope(slackMessage('answer me')))
    await until(() => release !== undefined)
    h.connector.revoke('agent-octy', pairing.id)
    expect(h.vault.size).toBe(0)
    release!()
    await Bun.sleep(50)
    expect(slack.posts).toEqual([])
    expect(h.connector.list('agent-octy')).toEqual([])
  })

  test('a bot waiting for its code stops reading as offline once Slack answers again', async () => {
    const network = sockets()
    const { store, connector, pairing } = await pairSlack(slackFake(), network)
    connector.stopAll()
    store.saveMessagingActivity(pairing.id, 'offline')
    connector.start()
    await until(() => store.messagingActivity(pairing.id) !== 'offline').catch(() => undefined)
    expect(store.messagingActivity(pairing.id)).toBe('waiting_for_pairing')
  })
})

// ---- Discord fake ------------------------------------------------------------------------------

function discordFake(botPublic = false) {
  const posts: { channel: string; body: Record<string, any> }[] = []
  let history: Record<string, any>[] = []
  let next = 400000000000000000n
  let losePosts = false
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    expect(url.origin).toBe('https://discord.com')
    expect(new Headers(init?.headers).get('authorization')).toBe(`Bot ${DISCORD_TOKEN}`)
    const path = url.pathname.replace('/api/v10', '')
    if (path === '/users/@me')
      return Response.json({ id: DISCORD_BOT, username: 'octy', bot: true })
    if (path === '/oauth2/applications/@me')
      return Response.json({ id: '500000000000000001', bot_public: botPublic })
    if (path === '/gateway/bot') return Response.json({ url: 'wss://gateway.discord.test' })
    const channel = /^\/channels\/(\d+)\/messages$/.exec(path)?.[1]
    if (channel && init?.method === 'POST') {
      const body = JSON.parse(String(init.body))
      posts.push({ channel, body })
      if (losePosts) throw new Error('response lost')
      next += 1n
      return Response.json({ id: String(next), channel_id: channel })
    }
    if (channel) {
      const after = BigInt(url.searchParams.get('after')!)
      return Response.json(history.filter((message) => BigInt(message.id) > after).toReversed())
    }
    throw new Error(`unexpected Discord path ${path}`)
  }) as typeof fetch
  return {
    fetchImpl,
    posts,
    setHistory: (messages: Record<string, any>[]) => (history = messages),
    losePosts: () => (losePosts = true),
  }
}

let snowflake = 600000000000000000n
const discordMessage = (content: string, extra: Record<string, unknown> = {}) => {
  snowflake += 1n
  return {
    id: String(snowflake),
    channel_id: DISCORD_DM,
    author: { id: DISCORD_PERSON, username: 'andrew' },
    content,
    timestamp: new Date().toISOString(),
    type: 0,
    attachments: [],
    ...extra,
  }
}
let sequence = 0
const dispatch = (message: Record<string, unknown>) => ({
  op: 0,
  s: ++sequence,
  t: 'MESSAGE_CREATE',
  d: message,
})

async function discordGateway(network: ReturnType<typeof sockets>, index = 0) {
  await until(() => network.opened.length > index)
  const socket = network.opened[index]!.socket
  expect(network.opened[index]!.url).toBe('wss://gateway.discord.test/?v=10&encoding=json')
  socket.push({ op: 10, d: { heartbeat_interval: 45_000 } })
  await until(() => socket.sent.some((frame) => frame.op === 2))
  // Direct messages only: no server channels, no privileged message-content intent.
  expect(socket.sent.find((frame) => frame.op === 2)!.d.intents).toBe(1 << 12)
  return socket
}

describe('Discord through the shared gateway', () => {
  test('a public bot stays disabled with the reason', async () => {
    const network = sockets()
    const h = harness(discordFake(true).fetchImpl, network)
    await expect(
      h.connector.connectChannel('agent-octy', 'discord', { token: DISCORD_TOKEN }, () => true)
    ).rejects.toMatchObject({ code: 'public_bot' })
    expect(h.connector.list('agent-octy')).toEqual([])
  })

  test('pairs, replies to the message it answers, and rejects everything else', async () => {
    const network = sockets()
    const discord = discordFake()
    const h = harness(discord.fetchImpl, network)
    const pairing = await h.connector.connectChannel(
      'agent-octy',
      'discord',
      { token: DISCORD_TOKEN },
      () => true
    )
    expect(pairing.link).toBe(`https://discord.com/users/${DISCORD_BOT}`)
    // Without a shared server Discord refuses the direct message, so pairing says where to add it.
    expect(pairing.invite).toBe(
      'https://discord.com/oauth2/authorize?client_id=500000000000000001&scope=bot&permissions=0'
    )
    const socket = await discordGateway(network)
    socket.push(dispatch(discordMessage(pairing.code)))
    await until(() => h.connector.list('agent-octy')[0]!.paired)
    socket.push(dispatch(discordMessage('from a server', { guild_id: '700000000000000001' })))
    socket.push(dispatch(discordMessage('someone else', { author: { id: '300000000000000002' } })))
    socket.push(dispatch(discordMessage('another DM', { channel_id: '200000000000000002' })))
    socket.push(dispatch(discordMessage('a bot', { author: { id: DISCORD_PERSON, bot: true } })))
    const hello = discordMessage('hello octy')
    socket.push(dispatch(hello))
    socket.push(dispatch(hello))
    await until(() => discord.posts.length === 1)
    await Bun.sleep(30)
    expect(discord.posts).toHaveLength(1)
    expect(discord.posts[0]).toMatchObject({
      channel: DISCORD_DM,
      body: {
        content: 'echo hello octy',
        message_reference: { message_id: hello.id, channel_id: DISCORD_DM },
        allowed_mentions: { parse: [], replied_user: false },
        enforce_nonce: true,
      },
    })
    expect(h.turns).toEqual([hello.id])
    await until(() => h.connector.list('agent-octy')[0]!.activity === 'ready')
  })

  test('a message sent while the connection is being made again is answered once', async () => {
    const network = sockets()
    const discord = discordFake()
    const h = harness(discord.fetchImpl, network)
    const pairing = await h.connector.connectChannel(
      'agent-octy',
      'discord',
      { token: DISCORD_TOKEN },
      () => true
    )
    const socket = await discordGateway(network)
    socket.push(dispatch(discordMessage(pairing.code)))
    await until(() => h.connector.list('agent-octy')[0]!.paired)
    socket.push({ op: 7 })
    const again = await discordGateway(network, 1)
    // The history was read before this connection opened, and Discord sends only what comes later.
    const between = discordMessage('sent in between')
    discord.setHistory([between])
    again.push({ op: 0, s: ++sequence, t: 'READY', d: {} })
    await until(() => discord.posts.length === 1)
    again.push(dispatch(between))
    const after = discordMessage('sent later')
    again.push(dispatch(after))
    await until(() => discord.posts.length === 2)
    expect(discord.posts.map((post) => post.body.message_reference.message_id)).toEqual([
      between.id,
      after.id,
    ])
  })

  test('after power loss it reads back missed messages once and never resends an unknown send', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'messaging-gateway-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const path = join(dir, 'agent.sqlite')
    const network = sockets()
    const discord = discordFake()
    const first = harness(discord.fetchImpl, network, { path })
    const pairing = await first.connector.connectChannel(
      'agent-octy',
      'discord',
      { token: DISCORD_TOKEN },
      () => true
    )
    const socket = await discordGateway(network)
    socket.push(dispatch(discordMessage(pairing.code)))
    await until(() => first.connector.list('agent-octy')[0]!.paired)
    // The answer to this one is lost in flight: the outcome is unknown.
    discord.losePosts()
    socket.push(dispatch(discordMessage('lost answer')))
    await until(() => first.connector.list('agent-octy')[0]!.activity === 'delivery_uncertain')
    expect(discord.posts).toHaveLength(1)
    first.connector.close()
    // A crash in the middle of a send leaves that reply's outcome unknown.
    first.store.admitChannelDelivery({
      bindingId: pairing.id,
      messageId: '600000000000000999',
      eventId: null,
      conversationId: DISCORD_DM,
      senderId: DISCORD_PERSON,
      replyTarget: null,
      bindingRevision: 1,
      state: 'sending',
      admittedAt: Date.now(),
    })

    // While the computer was off, two messages arrived. A restart reads them back, in order.
    const missedA = discordMessage('while off A')
    const missedB = discordMessage('while off B')
    discord.setHistory([missedA, missedB])
    const restarted = createMessagingConnector({
      store: openLocalAgentStore(path),
      workspaceId: () => WORKSPACE,
      eligible: () => true,
      run: async (_binding, message) => ({ state: 'answer', text: `echo ${message.text}` }),
      secrets: { get: (id) => first.vault.get(id), set: () => {}, delete: () => {} },
      fetchImpl: discordFakeAgain(discord),
      openSocket: network.open,
    })
    cleanups.push(() => restarted.close())
    restarted.start()
    const again = await discordGateway(network, 1)
    // The live connection also delivers one of them: still one reply each.
    again.push(dispatch(missedB))
    await until(() => discord.posts.length === 3)
    await Bun.sleep(30)
    // The crashed send is never repeated; each missed message gets exactly one reply.
    expect(discord.posts.slice(1).map((post) => post.body.message_reference.message_id)).toEqual([
      missedA.id,
      missedB.id,
    ])
  })
})

/** The same Discord fake, answering posts again after a restart. */
function discordFakeAgain(discord: ReturnType<typeof discordFake>): typeof fetch {
  let next = 450000000000000000n
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    if (init?.method === 'POST') {
      const channel = /\/channels\/(\d+)\/messages$/.exec(url.pathname)![1]!
      discord.posts.push({ channel, body: JSON.parse(String(init.body)) })
      next += 1n
      return Response.json({ id: String(next), channel_id: channel })
    }
    return discord.fetchImpl(input, init)
  }) as typeof fetch
}

// ---- Independence and the Telegram regression --------------------------------------------------

describe('one gateway, independent providers', () => {
  test('pausing and revoking Slack leaves Discord paired and answering', async () => {
    const network = sockets()
    const slack = slackFake()
    const discord = discordFake()
    const fetchImpl = ((input: RequestInfo | URL, init?: RequestInit) =>
      String(input).startsWith('https://slack.com')
        ? slack.fetchImpl(input, init)
        : discord.fetchImpl(input, init)) as typeof fetch
    const h = harness(fetchImpl, network)
    const slackPairing = await h.connector.connectChannel(
      'agent-octy',
      'slack',
      { token: SLACK_TOKEN, appToken: SLACK_APP_TOKEN },
      () => true
    )
    await until(() => network.opened.length === 1)
    const slackSocket = network.latest()
    const discordPairing = await h.connector.connectChannel(
      'agent-octy',
      'discord',
      { token: DISCORD_TOKEN },
      () => true
    )
    const discordSocket = await discordGateway(network, 1)
    slackSocket.push(slackEnvelope(slackMessage(slackPairing.code)))
    discordSocket.push(dispatch(discordMessage(discordPairing.code)))
    await until(() => h.connector.list('agent-octy').every((row) => row.paired))

    // The same provider cannot be linked twice for one agent.
    await expect(
      h.connector.connectChannel('agent-octy', 'discord', { token: DISCORD_TOKEN }, () => true)
    ).rejects.toMatchObject({ code: 'binding_conflict' })

    h.connector.configure('agent-octy', slackPairing.id, true, false)
    expect(h.connector.list('agent-octy').find((row) => row.provider === 'slack')).toMatchObject({
      post: false,
      activity: 'paused',
    })
    discordSocket.push(dispatch(discordMessage('still here')))
    await until(() => discord.posts.length === 1)
    h.connector.revoke('agent-octy', slackPairing.id)
    expect(h.connector.list('agent-octy').map((row) => row.provider)).toEqual(['discord'])
    discordSocket.push(dispatch(discordMessage('and still here')))
    await until(() => discord.posts.length === 2)
    expect(slack.posts).toEqual([])
  })

  test('a Telegram pairing saved before Slack and Discord existed keeps working unchanged', () => {
    const dir = mkdtempSync(join(tmpdir(), 'messaging-legacy-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const path = join(dir, 'agent.sqlite')
    // The tables exactly as the Telegram-only release wrote them.
    const legacy = new Database(path)
    legacy.exec(`CREATE TABLE messaging_bindings (
      id TEXT PRIMARY KEY, agent_id TEXT NOT NULL UNIQUE, bot_id INTEGER NOT NULL UNIQUE,
      body TEXT NOT NULL, activity TEXT NOT NULL)`)
    const saved = {
      id: 'legacy-telegram',
      provider: 'telegram',
      workspaceId: WORKSPACE,
      agentId: 'agent-octy',
      botId: 123456789,
      username: 'octy_home_bot',
      chatId: 77,
      senderId: 77,
      read: true,
      post: true,
      pairingDigest: null,
      createdAt: 1_700_000_000_000,
      lastMessageId: 42,
      provedAt: 1_700_000_100_000,
    }
    legacy
      .query('INSERT INTO messaging_bindings VALUES (?, ?, ?, ?, ?)')
      .run(saved.id, saved.agentId, saved.botId, JSON.stringify(saved), 'ready')
    legacy.close()

    const store = openLocalAgentStore(path)
    expect(store.messagingBinding(saved.id)).toEqual(saved as never)
    const connector = createMessagingConnector({
      store,
      workspaceId: () => WORKSPACE,
      eligible: () => true,
      run: async () => ({ state: 'policy_blocked' }),
      secrets: { get: () => undefined, set: () => {}, delete: () => {} },
    })
    expect(connector.list('agent-octy')).toEqual([
      {
        id: saved.id,
        provider: 'telegram',
        username: 'octy_home_bot',
        read: true,
        post: true,
        paired: true,
        provedAt: saved.provedAt,
        activity: 'ready',
      },
    ])
    connector.configure('agent-octy', saved.id, true, false)
    expect(store.messagingBinding(saved.id)).toMatchObject({ chatId: 77, post: false })
    connector.revoke('agent-octy', saved.id)
    expect(connector.list('agent-octy')).toEqual([])
    connector.close()
  })

  test('one damaged connection does not stop the others, and is shown so it can be disconnected', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'messaging-damaged-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const path = join(dir, 'agent.sqlite')
    const store = openLocalAgentStore(path)
    const channel = (agentId: string) => ({
      id: `slack-${agentId}`,
      provider: 'slack',
      workspaceId: WORKSPACE,
      agentId,
      account: { id: `U-${agentId}`, name: 'octy' },
      read: true,
      post: true,
      conversationId: 'D1',
    })
    const telegram = (agentId: string, botId: number) => ({
      ...channel(agentId),
      id: `telegram-${agentId}`,
      provider: 'telegram',
      botId,
      username: 'octy_bot',
      chatId: 7,
    })
    for (const [index, agentId] of ['octy', 'ada'].entries()) {
      store.insertMessagingChannelBinding(channel(agentId) as never)
      store.insertMessagingBinding(telegram(agentId, index + 1) as never)
    }
    const file = new Database(path)
    cleanups.push(() => file.close())
    for (const table of ['messaging_bindings', 'messaging_channel_bindings'])
      file.exec(`UPDATE ${table} SET body = substr(body, 1, 12) WHERE agent_id = 'ada'`)
    const forgotten: string[] = []
    const connector = createMessagingConnector({
      store,
      workspaceId: () => WORKSPACE,
      eligible: () => true,
      run: async () => ({ state: 'policy_blocked' }),
      secrets: { get: () => undefined, set: () => {}, delete: (id) => forgotten.push(id) },
    })
    cleanups.push(() => connector.close())
    connector.start()
    expect(connector.list('octy').map(({ provider }) => provider)).toEqual(['telegram', 'slack'])
    expect(connector.list('ada')).toMatchObject([
      { id: 'telegram-ada', provider: 'telegram', paired: false, activity: 'damaged' },
      { id: 'slack-ada', provider: 'slack', paired: false, activity: 'damaged' },
    ])
    expect(() => connector.configure('ada', 'telegram-ada', true, true)).toThrow()
    // Only its own agent's page takes it away.
    expect(() => connector.revoke('octy', 'telegram-ada')).toThrow('binding_not_found')
    connector.revoke('ada', 'telegram-ada')
    expect(connector.list('ada').map(({ id }) => id)).toEqual(['slack-ada'])
    connector.revokeAgent('ada')
    expect(connector.list('ada')).toEqual([])
    expect(forgotten).toEqual(['telegram-ada', 'slack-ada'])
    expect(connector.list('octy').map(({ activity }) => activity)).not.toContain('damaged')
  })
})

describe('an agent with no model', () => {
  test('the message waits, says why, and gives way so the next one is answered', async () => {
    const network = sockets()
    const slack = slackFake()
    let modelReady = false
    let lapsed = false
    const h = harness(slack.fetchImpl, network, {
      run: async (_binding, message) =>
        message.text === 'second' && modelReady
          ? { state: 'answer', text: 'echo second' }
          : { state: 'model_needed', expired: lapsed },
    })
    const pairing = await h.connector.connectChannel(
      'agent-octy',
      'slack',
      { token: SLACK_TOKEN, appToken: SLACK_APP_TOKEN },
      () => true
    )
    await until(() => network.opened.length > 0)
    const socket = network.latest()
    socket.push(slackEnvelope(slackMessage(pairing.code)))
    await until(() => h.connector.list('agent-octy')[0]!.paired)
    socket.push(slackEnvelope(slackMessage('first')))
    await until(() => h.connector.list('agent-octy')[0]!.activity === 'model_needed')
    socket.push(slackEnvelope(slackMessage('second')))
    modelReady = true
    lapsed = true
    await until(() => slack.posts.length === 1, 5000)
    expect(slack.posts[0]!.text).toBe('echo second')
    await until(() => h.connector.list('agent-octy')[0]!.activity === 'ready')
  }, 10_000)

  test('a turn the host never started gives way once its intent has run out', () => {
    const turn = (over: Record<string, unknown>) =>
      ({ state: 'blocked', availability: 'unavailable', ...over }) as never
    const at = (lapsed: boolean, modelNeeded = false) => ({ lapsed, modelNeeded })
    const noModel = turn({ reasonCode: 'MODEL_NOT_READY' })
    expect(unstartedMessagingTurn(noModel, at(false))).toEqual({
      state: 'model_needed',
      expired: false,
    })
    // Once the intent ran out the host answers with another refusal: the reason stays the model.
    const refused = turn({ reasonCode: 'RUNTIME_UNAVAILABLE' })
    expect(unstartedMessagingTurn(refused, at(true, true))).toEqual({
      state: 'model_needed',
      expired: true,
    })
    expect(unstartedMessagingTurn(refused, at(true))).toEqual({ state: 'expired' })
    expect(unstartedMessagingTurn(refused, at(false))).toEqual({ state: 'offline' })
    // A turn that was dispatched may still finish, so it is never dropped here.
    const dispatched = turn({ state: 'prepared', dispatchId: 'd' })
    expect(unstartedMessagingTurn(dispatched, at(true))).toEqual({ state: 'offline' })
    expect(
      unstartedMessagingTurn(turn({ state: 'running', availability: 'available' }), at(true))
    ).toBeUndefined()
  })
})

describe('a new pairing code', () => {
  test('replaces a lost one with the saved token, and is refused once paired', async () => {
    const network = sockets()
    const discord = discordFake()
    const h = harness(discord.fetchImpl, network)
    const lost = await h.connector.connectChannel(
      'agent-octy',
      'discord',
      { token: DISCORD_TOKEN },
      () => true
    )
    await discordGateway(network)
    await expect(h.connector.renew('agent-other', lost.id, () => true)).rejects.toMatchObject({
      code: 'binding_not_found',
    })
    const fresh = await h.connector.renew('agent-octy', lost.id, () => true)
    expect(fresh).toMatchObject({ id: lost.id, invite: lost.invite, link: lost.link })
    expect(fresh.code).not.toBe(lost.code)
    const socket = await discordGateway(network, 1)
    socket.push(dispatch(discordMessage(lost.code)))
    await Bun.sleep(30)
    expect(h.connector.list('agent-octy')[0]!.paired).toBe(false)
    socket.push(dispatch(discordMessage(fresh.code!)))
    await until(() => h.connector.list('agent-octy')[0]!.paired)
    await expect(h.connector.renew('agent-octy', lost.id, () => true)).rejects.toMatchObject({
      code: 'binding_not_found',
    })
  })
})

describe('transport guards', () => {
  test('malformed tokens are refused before any request', () => {
    expect(() => createSlackTransport({ token: 'xoxp-user', appToken: SLACK_APP_TOKEN })).toThrow(
      'token_rejected'
    )
    expect(() => createSlackTransport({ token: SLACK_TOKEN, appToken: 'nope' })).toThrow(
      'token_rejected'
    )
    expect(() => createDiscordTransport('short')).toThrow('token_rejected')
  })
})
