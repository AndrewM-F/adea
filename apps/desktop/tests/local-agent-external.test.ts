// #387: an agent that lives with a provider, chatted with from this machine through Adea's relay.
// The relay here is a fake that keeps what the real one keeps (claim hashes, sealed replies); the
// provider is a fake Grok routine webhook.
import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, setSystemTime, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  EXTERNAL_AGENT_EVENT_NAME,
  externalAgentGroupConversationRef,
  sealExternalAgentReply,
  sealExternalAgentSubscription,
  sha256Hex,
  standardWebhookSignature,
  type ExternalAgentProvider,
} from '@adea-ai/api-client/external-agents'

import { createInMemoryVaultKeyStore } from '../shell/src/dev-runtime/vault'
import {
  createMemoryKeychainPort,
  createSecretsKeychainPort,
  createSystemKeychainPort,
} from '../shell/src/desktop-auth-store'
import { createDeviceLocalAgent } from '../shell/src/local-agent'
import {
  EXTERNAL_AGENT_ACCOUNTS,
  EXTERNAL_AGENT_KEYS_ACCOUNT,
  externalAgentKeysInItems,
} from '../shell/src/local-agent/external-agent-secrets'
import {
  createExternalAgentRelay,
  type ExternalAgentCloud,
} from '../shell/src/local-agent/external-agents'
import { createSignedInExternalAgents } from '../shell/src/local-agent/signed-in-external-agents'
import { localAgentStorePath, openLocalAgentStore } from '../shell/src/local-agent/store'
import { rememberOctyResultFile } from '../shell/src/pi-device/octy-machines'
import { standInEngine } from './support/engine-stand-in'

const dirs: string[] = []
const stops: (() => void)[] = []
afterEach(() => {
  // Last first: a test that sets up twice must end with the real fetch back.
  for (const stop of stops.splice(0).toReversed()) stop()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const WORKSPACE = 'wrk_personal'
const base = `/v1/workspaces/${WORKSPACE}`
const CONNECTION = '0f3f6f8e-6a8c-4a51-9d55-2d1f4b7c9a10'
const DOT_CALLBACK = 'https://chatgpt.test/mcp-events/callback_1'
const DOT_SECRET = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw'

type FakeDelivery = { key: string; purpose: string; claimDigest: string; state: string }
type FakeReply = {
  id: string
  deliveryKey: string
  replyId: string
  sealed: unknown
  late: boolean
}

/** Adea's relay, as far as the device sees it. */
function fakeRelay() {
  const relay = {
    signedIn: true,
    keyringLocked: false,
    recipientKey: '',
    revoked: false,
    deliveries: new Map<string, FakeDelivery>(),
    replies: [] as FakeReply[],
    acknowledged: [] as string[],
    failAcknowledgements: 0,
    calls: [] as string[],
    subscriptions: [] as unknown[],
    /** Adea cannot be reached. */
    down: false,
    /** What each connect sent, and how many of the next ones lose their answer. */
    connects: [] as { requestKey?: string; recipientKey: string }[],
    loseConnectAnswers: 0,
    /** The link was revoked before the connect was asked for again. */
    connectRevoked: false,
  }
  const cloud: ExternalAgentCloud = async (method, path, body, requestKey) => {
    relay.calls.push(`${method} ${path}`)
    if (relay.down) throw new Error('offline')
    const input = (body ?? {}) as Record<string, any>
    if (method === 'POST' && path === '/api/v1/account/external-agents') {
      relay.recipientKey = input.recipientKey
      relay.connects.push({ requestKey, recipientKey: input.recipientKey })
      if (relay.loseConnectAnswers-- > 0) throw new Error('timed out')
      const state = relay.connectRevoked ? 'revoked' : 'pending'
      relay.connectRevoked = false
      return {
        status: 201,
        body: {
          connection: { id: CONNECTION, provider: input.provider, state },
          token: `xat_${'t'.repeat(43)}`,
          mcpUrl: 'https://adea.test/api/mcp/external-agents',
        },
      }
    }
    const prefix = `/api/v1/account/external-agents/${CONNECTION}`
    if (relay.revoked && method !== 'DELETE') return { status: 404, body: { code: 'not_found' } }
    if (method === 'DELETE' && path === prefix) {
      relay.revoked = true
      return { status: 200, body: { connection: { id: CONNECTION, state: 'revoked' } } }
    }
    if (method === 'POST' && path === `${prefix}/deliveries`) {
      const known = relay.deliveries.get(input.deliveryKey)
      if (known && known.claimDigest !== input.claimDigest) return { status: 409, body: {} }
      relay.deliveries.set(input.deliveryKey, {
        key: input.deliveryKey,
        purpose: input.purpose,
        claimDigest: input.claimDigest,
        state: known?.state ?? 'queued',
      })
      return { status: 200, body: { delivery: { state: known?.state ?? 'queued' } } }
    }
    if (method === 'POST' && path.startsWith(`${prefix}/deliveries/`)) {
      const key = decodeURIComponent(path.slice(`${prefix}/deliveries/`.length))
      relay.deliveries.get(key)!.state = input.state
      return { status: 200, body: { delivery: {} } }
    }
    if (method === 'POST' && path === `${prefix}/token`)
      return {
        status: 200,
        body: {
          connection: { id: CONNECTION, state: 'pending' },
          token: `xat_${'n'.repeat(43)}`,
          mcpUrl: 'https://adea.test/api/mcp/external-agents',
        },
      }
    if (method === 'GET' && path === `${prefix}/subscriptions`)
      return { status: 200, body: { subscriptions: relay.subscriptions } }
    if (method === 'GET' && path === `${prefix}/replies`)
      return { status: 200, body: { replies: relay.replies } }
    if (method === 'POST' && path === `${prefix}/replies/ack`) {
      if (relay.failAcknowledgements > 0) {
        relay.failAcknowledgements--
        return { status: 503, body: {} }
      }
      relay.acknowledged.push(...input.replyIds)
      relay.replies = relay.replies.filter((reply) => !input.replyIds.includes(reply.id))
      return { status: 200, body: { removed: input.replyIds.length } }
    }
    return { status: 404, body: {} }
  }
  /** The agent calls `reply` with the claim it was handed: the relay seals it to the device. */
  async function answer(claim: string, text: string, replyId: string, late = false) {
    const digest = await sha256Hex(claim)
    const delivery = [...relay.deliveries.values()].find((entry) => entry.claimDigest === digest)
    if (!delivery) throw new Error('claim_unknown')
    delivery.state = 'answered'
    relay.replies.push({
      id: crypto.randomUUID(),
      deliveryKey: delivery.key,
      replyId,
      late,
      sealed: await sealExternalAgentReply({
        recipientKey: relay.recipientKey,
        connectionId: CONNECTION,
        deliveryKey: delivery.key,
        reply: {
          schemaVersion: 'external-agent-reply/v1',
          text,
          replyId,
          receivedAt: new Date().toISOString(),
        },
      }),
    })
  }
  /** An OpenAI dot subscribed: the relay sealed its callback and key to the device. */
  async function subscribe(url: string, secret: string) {
    const id = `sub_${'c'.repeat(40)}`
    relay.subscriptions.push({
      id,
      eventName: EXTERNAL_AGENT_EVENT_NAME,
      refreshBefore: new Date(Date.now() + 86_400_000).toISOString(),
      updatedAt: new Date().toISOString(),
      sealed: await sealExternalAgentSubscription({
        recipientKey: relay.recipientKey,
        connectionId: CONNECTION,
        subscription: {
          schemaVersion: 'external-agent-subscription/v1',
          subscriptionId: id,
          eventName: EXTERNAL_AGENT_EVENT_NAME,
          url,
          secret,
        },
      }),
    })
    return id
  }
  return { relay, cloud, answer, subscribe }
}

/** A Grok routine's webhook: what it was sent, and how it answers. */
function fakeWebhook() {
  const hook = {
    status: 200,
    /** The run starts, but the answer to the request that started it is lost. */
    losesAnswers: false,
    received: [] as { authorization: string | null; body: any }[],
    dotStatus: 200,
    dot: [] as { headers: Headers; raw: string; body: any }[],
    hold: undefined as Promise<void> | undefined,
  }
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    if (String(url) === DOT_CALLBACK) {
      const raw = String(init?.body)
      hook.dot.push({ headers: new Headers(init?.headers), raw, body: JSON.parse(raw) })
      return new Response('{}', { status: hook.dotStatus })
    }
    expect(String(url)).toBe('https://grok.test/routines/abc/webhook')
    if (hook.hold) await hook.hold
    hook.received.push({
      authorization: new Headers(init?.headers).get('authorization'),
      body: JSON.parse(String(init?.body)),
    })
    if (hook.losesAnswers) throw new Error('timed out')
    return new Response('{}', { status: hook.status })
  }) as typeof fetch
  return { hook, fetchImpl }
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'local-agent-external-'))
  dirs.push(dir)
  const { relay, cloud, answer, subscribe } = fakeRelay()
  const { hook, fetchImpl } = fakeWebhook()
  const credentialStore = createInMemoryVaultKeyStore()
  const externalAgentSecrets = createMemoryKeychainPort()
  const changed: string[] = []
  const realFetch = globalThis.fetch
  globalThis.fetch = fetchImpl
  stops.push(() => {
    globalThis.fetch = realFetch
  })
  const local = createDeviceLocalAgent({
    dataDir: dir,
    credentialStore,
    externalAgentSecrets,
    host: () => undefined,
    roamTurns: standInEngine(),
    externalAgentCloud: () => {
      if (relay.keyringLocked) throw new Error('keyring unavailable')
      return relay.signedIn ? cloud : undefined
    },
    conversationChanged: (channelId) => changed.push(channelId),
  })
  stops.push(() => local.externalAgents?.stop())
  const call = async (method: string, path: string, body?: unknown) => {
    const result = await local.request({
      method,
      path: `${base}${path}`,
      ...(body === undefined ? {} : { body }),
    })
    if (!result.handled) throw new Error(`unhandled ${method} ${path}`)
    return result as { handled: true; status: number; body: any }
  }
  const settle = async () => {
    await local.externalAgents!.tick()
    await local.externalAgents!.tick()
  }
  return {
    dir,
    local,
    changed,
    call,
    settle,
    relay,
    relayCloud: cloud,
    answer,
    subscribe,
    hook,
    credentialStore,
    externalAgentSecrets,
  }
}

async function linkedGrok(
  context: ReturnType<typeof setup>,
  provider: ExternalAgentProvider = 'grok_bot'
) {
  const created = await context.call('POST', '/external-agents', {
    provider,
    label: 'Research Bot',
  })
  expect(created.status).toBe(201)
  return created.body
}

describe('connecting an agent that lives with a provider', () => {
  test('links a Grok Bot, and reads ready only after a real round trip', async () => {
    const context = setup()
    const created = await linkedGrok(context)
    expect(created.connector).toEqual({
      url: 'https://adea.test/api/mcp/external-agents',
      token: `xat_${'t'.repeat(43)}`,
    })
    expect(created.agent).toMatchObject({
      name: 'Research Bot',
      keepsMemory: false,
      external: { provider: 'grok_bot', state: 'pending', webhookSet: false, sharedContext: true },
    })
    // The reply key went to the keychain; the relay holds only its public half.
    expect(context.externalAgentSecrets.get(`${CONNECTION}:reply-key`)).toBeDefined()
    expect(context.relay.recipientKey).toMatch(/^[A-Za-z0-9_-]{43}$/)

    const agentId = created.agent.id
    expect(
      (
        await context.call('POST', `/external-agents/${agentId}/webhook`, {
          url: 'http://x',
          key: 'k',
        })
      ).status
    ).toBe(400)
    const saved = await context.call('POST', `/external-agents/${agentId}/webhook`, {
      url: 'https://grok.test/routines/abc/webhook',
      key: 'routine-key',
    })
    expect(saved.body.link).toMatchObject({ state: 'pending', webhookSet: true })
    await context.settle()
    // The ping went to the routine with its key and a claim, and Adea recorded only the claim's hash.
    expect(context.hook.received).toHaveLength(1)
    const ping = context.hook.received[0]!
    expect(ping.authorization).toBe('Bearer routine-key')
    expect(ping.body).toMatchObject({ from: 'adea', kind: 'ping' })
    expect(ping.body.claim).toMatch(/^xac_/)
    const [recorded] = [...context.relay.deliveries.values()]
    expect(recorded!.claimDigest).toBe(await sha256Hex(ping.body.claim))
    expect(recorded!.state).toBe('sent')
    // Sent is not answered: still pending.
    expect((await context.call('GET', `/external-agents/${agentId}`)).body.link.state).toBe(
      'pending'
    )

    // The key can be read again, from the keychain.
    const connector = () => context.call('GET', `/external-agents/${agentId}/connector`)
    expect((await connector()).body.connector).toEqual(created.connector)

    await context.answer(ping.body.claim, 'pong', 'r-ping')
    await context.settle()
    expect((await context.call('GET', `/external-agents/${agentId}`)).body.link.state).toBe('ready')
    // And once it answered: the provider may sign it out one day.
    expect((await connector()).body.connector).toEqual(created.connector)
    expect(context.relay.replies).toHaveLength(0)
    expect(context.relay.acknowledged).toHaveLength(1)
  })

  test('a keychain with no room for the connection key still links the agent', async () => {
    const context = setup()
    const { set } = context.externalAgentSecrets
    context.externalAgentSecrets.set = (account, value) => {
      if (account.endsWith(':connector')) throw new Error('no room')
      set.call(context.externalAgentSecrets, account, value)
    }
    const created = await linkedGrok(context)
    expect(created.connector.token).toStartWith('xat_')
    expect(
      (await context.call('GET', `/external-agents/${created.agent.id}/connector`)).status
    ).toBe(404)
  })

  test('a new key replaces the kept one, and the link waits for its agent again', async () => {
    const context = setup()
    const { agent } = await linkedGrok(context)
    const path = `/external-agents/${agent.id}/connector`
    await context.call('POST', `/external-agents/${agent.id}/webhook`, {
      url: 'https://grok.test/routines/abc/webhook',
      key: 'routine-key',
    })
    await context.settle()
    await context.answer(context.hook.received[0]!.body.claim, 'pong', 'r-ping')
    await context.settle()
    const state = async () =>
      (await context.call('GET', `/external-agents/${agent.id}`)).body.link.state
    expect(await state()).toBe('ready')
    context.relay.down = true
    expect((await context.call('POST', path)).body.code).toBe('relay_unavailable')
    expect(await state()).toBe('ready')
    context.relay.down = false
    const renewed = (await context.call('POST', path)).body.connector
    expect(renewed.token).toBe(`xat_${'n'.repeat(43)}`)
    expect((await context.call('GET', path)).body.connector).toEqual(renewed)
    expect(await state()).toBe('pending')
  })

  test('connection keys never take the room a link needs to work', () => {
    const items = createMemoryKeychainPort()
    const secrets = externalAgentKeysInItems(items, 60)
    secrets.set('a:connector', 'k'.repeat(40))
    expect(() => secrets.set('b:connector', 'k'.repeat(40))).toThrow('no room')
    secrets.set('a:reply-key', 'r'.repeat(40))
    expect(externalAgentKeysInItems(items).get('a:connector')).toBe('k'.repeat(40))
    expect(externalAgentKeysInItems(items).get('a:reply-key')).toBe('r'.repeat(40))
  })

  test('an agent still under its default name takes the one it answers with; a name given here stays', async () => {
    const check = async (label: string, answer: string) => {
      const context = setup()
      const { agent } = (
        await context.call('POST', '/external-agents', { provider: 'grok_bot', label })
      ).body
      await context.call('POST', `/external-agents/${agent.id}/webhook`, {
        url: 'https://grok.test/routines/abc/webhook',
        key: 'routine-key',
      })
      await context.settle()
      const link = async () => (await context.call('GET', `/external-agents/${agent.id}`)).body.link
      expect((await link()).reportedName).toBeUndefined()
      await context.answer(context.hook.received[0]!.body.claim, answer, 'r-ping')
      await context.settle()
      const { reportedName, state } = await link()
      expect(state).toBe('ready')
      const { name } = (await context.call('GET', `/agents/${agent.id}`)).body.agent
      return { name, reportedName }
    }
    expect(await check('Grok Bot', 'Name: Scout')).toEqual({ name: 'Scout', reportedName: 'Scout' })
    expect(await check('My Bot', 'Name: Scout')).toEqual({ name: 'My Bot', reportedName: 'Scout' })
    expect(await check('Grok Bot', 'Name: none')).toEqual({ name: 'Grok Bot', reportedName: null })
    expect(await check('Grok Bot', 'pong')).toEqual({ name: 'Grok Bot', reportedName: null })
  })

  test('unlinking drops the connection key', async () => {
    const context = setup()
    const created = await linkedGrok(context)
    const account = `${CONNECTION}:connector`
    expect(context.externalAgentSecrets.get(account)).toBeDefined()
    await context.call('DELETE', `/external-agents/${created.agent.id}`)
    expect(context.externalAgentSecrets.get(account)).toBeUndefined()
  })

  test('connecting again after the answer was lost asks for the same link, not a second one', async () => {
    const context = setup()
    const connect = () =>
      context.call('POST', '/external-agents', { provider: 'grok_bot', label: 'Research Bot' })
    context.relay.loseConnectAnswers = 1
    expect((await connect()).status).toBe(503)
    await linkedGrok(context)
    const [lost, again] = context.relay.connects
    expect(lost!.requestKey).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(again).toEqual(lost!)

    // A connect that was answered is done: the same words again are another link.
    context.relay.loseConnectAnswers = 1
    expect((await connect()).status).toBe(503)
    const another = context.relay.connects[2]!
    expect(another.requestKey).not.toBe(lost!.requestKey)
    // Revoked in the meantime, that one is over, and a new one is asked for.
    context.relay.connectRevoked = true
    await connect()
    expect(context.relay.connects[3]).toEqual(another)
    expect(context.relay.connects).toHaveLength(5)
    expect(context.relay.connects[4]!.requestKey).not.toBe(another.requestKey)
  })

  test('a check the provider refused says why, until another one is on its way', async () => {
    const context = setup()
    const created = await linkedGrok(context)
    const agentId = created.agent.id
    const link = async () => (await context.call('GET', `/external-agents/${agentId}`)).body.link
    context.hook.status = 401
    const webhook = { url: 'https://grok.test/routines/abc/webhook', key: 'mistyped' }
    await context.call('POST', `/external-agents/${agentId}/webhook`, webhook)
    await context.settle()
    expect(await link()).toMatchObject({ state: 'pending', checkFailure: 'WEBHOOK_REFUSED' })

    context.hook.status = 200
    const saved = await context.call('POST', `/external-agents/${agentId}/webhook`, {
      ...webhook,
      key: 'routine-key',
    })
    expect(saved.body.link.checkFailure).toBeNull()
    await context.settle()
    await context.answer(context.hook.received.at(-1)!.body.claim, 'pong', 'r-ping')
    await context.settle()
    expect(await link()).toMatchObject({ state: 'ready', checkFailure: null })
  })

  test('a link taken back before its setup leaves no agent in the roster', async () => {
    const context = setup()
    const { agent } = await linkedGrok(context)
    const names = async () =>
      (await context.call('GET', '/agents')).body.map((entry: { id: string }) => entry.id)
    expect(await names()).toContain(agent.id)
    // What the Connect sheet's Cancel asks for.
    expect((await context.call('DELETE', `/agents/${agent.id}`)).status).toBe(200)
    expect(await names()).not.toContain(agent.id)
    expect(context.relay.revoked).toBe(true)
  })

  test('is refused signed out, since replies come back through Adea', async () => {
    const context = setup()
    context.relay.signedIn = false
    const refused = await context.call('POST', '/external-agents', {
      provider: 'grok_bot',
      label: 'Bot',
    })
    expect(refused).toMatchObject({ status: 409, body: { code: 'sign_in_required' } })
    expect(
      (await context.call('POST', '/external-agents', { provider: 'meta_muse', label: 'x' })).status
    ).toBe(400)
  })
})

describe('chatting with a linked agent', () => {
  async function readyChat(context: ReturnType<typeof setup>) {
    const created = await linkedGrok(context)
    const agentId = created.agent.id
    await context.call('POST', `/external-agents/${agentId}/webhook`, {
      url: 'https://grok.test/routines/abc/webhook',
      key: 'routine-key',
    })
    await context.settle()
    await context.answer(context.hook.received[0]!.body.claim, 'pong', 'r-ping')
    await context.settle()
    const channel = (await context.call('POST', '/channels', { kind: 'direct_agent', agentId }))
      .body.channel
    return { agentId, channel }
  }

  async function post(
    context: ReturnType<typeof setup>,
    channelId: string,
    id: string,
    text: string
  ) {
    const bodySealed = await context.local.content.seal(id, 'prompt', text)
    return context.call('POST', `/channels/${channelId}/messages`, {
      messageId: id,
      bodySealed,
      leadTurn: true,
    })
  }

  test('a message sent while a pass is busy with a slow webhook goes as soon as that pass ends', async () => {
    const context = setup()
    const { channel } = await readyChat(context)
    let release: () => void = () => {}
    context.hook.hold = new Promise<void>((resolve) => (release = resolve))
    await post(context, channel.id, 'msg-slow', 'slow webhook')
    await new Promise((r) => setTimeout(r, 30))
    const pass = context.local.externalAgents!.tick()
    const before = context.hook.received.length
    await post(context, channel.id, 'msg-race', 'hello during send')
    context.hook.hold = undefined
    release()
    await pass
    // No further pass and no interval: the pass asked for while it was busy runs right after it.
    await new Promise((r) => setTimeout(r, 50))
    expect(context.hook.received.slice(before).map((x: any) => x.body.messageId)).toEqual([
      'msg-slow',
      'msg-race',
    ])
  })

  test('a rate-limited webhook is tried again later, and fails only after too many tries', async () => {
    const context = setup()
    const { channel } = await readyChat(context)
    context.hook.status = 429
    await post(context, channel.id, 'msg-1', 'hi')
    await context.settle()
    const state = async () =>
      (await context.call('GET', `/channels/${channel.id}/external-deliveries`)).body.deliveries[0]
    expect(await state()).toMatchObject({ messageId: 'msg-1', state: 'queued' })
    // The provider takes it on a later try: the message goes, once.
    context.hook.status = 200
    setSystemTime(new Date(Date.now() + 10 * 60_000))
    await context.settle()
    expect(await state()).toMatchObject({ state: 'sent' })
    expect(context.hook.received.filter((x: any) => x.body.messageId === 'msg-1')).toHaveLength(2)
    setSystemTime()
  })

  test('a message goes to the provider, not this machine, and its answer lands as the agent', async () => {
    const context = setup()
    const { agentId, channel } = await readyChat(context)
    const posted = await post(context, channel.id, 'msg-1', 'What changed this week?')
    expect(posted.status).toBe(201)
    expect(posted.body.leadTurn).toBeUndefined()
    expect(posted.body.externalDelivery).toMatchObject({ messageId: 'msg-1', state: 'queued' })
    await context.settle()
    const sent = context.hook.received[1]!.body
    expect(sent).toMatchObject({
      kind: 'message',
      messageId: 'msg-1',
      text: 'What changed this week?',
    })
    expect(sent.conversationRef).toMatch(/^conv_[a-f0-9]{64}$/)
    let deliveries = (await context.call('GET', `/channels/${channel.id}/external-deliveries`)).body
      .deliveries
    expect(deliveries[0]).toMatchObject({ messageId: 'msg-1', state: 'sent' })

    // The window is told an answer landed, with no read of its own, so the chat shows it unread.
    context.changed.length = 0
    await context.answer(sent.claim, 'Two releases shipped.', 'r-1', true)
    await context.answer(sent.claim, 'Two releases shipped.', 'r-1', true)
    await context.settle()
    expect(context.changed).toEqual([channel.id])
    expect((await context.call('GET', '/read-state')).body.readState).toContainEqual(
      expect.objectContaining({ channelId: channel.id, topLevelUnreadCount: 1, unread: true })
    )
    const messages = (await context.call('GET', `/channels/${channel.id}/messages?limit=10`)).body
      .messages
    // The same reply id twice is one message.
    expect(messages).toHaveLength(2)
    expect(messages[1].sender).toEqual({ kind: 'agent', agentId })
    expect(messages[1].replyToMessageId).toBe('msg-1')
    expect(await context.local.content.open(messages[1].bodySealed)).toBe('Two releases shipped.')
    deliveries = (await context.call('GET', `/channels/${channel.id}/external-deliveries`)).body
      .deliveries
    expect(deliveries[0]).toMatchObject({ state: 'answered', late: true })

    // The next message carries the chat so far, since the provider keeps one memory for all chats.
    await post(context, channel.id, 'msg-2', 'And next week?')
    await context.settle()
    expect(context.hook.received[2]!.body.recentHistory).toEqual([
      { role: 'person', text: 'What changed this week?' },
      { role: 'agent', text: 'Two releases shipped.' },
    ])
  })

  test('a message whose delivery cannot be recorded is not kept, so it is never silently unsent', async () => {
    const context = setup()
    const { channel } = await readyChat(context)
    const disk = new Database(localAgentStorePath(context.dir))
    disk.exec(
      "CREATE TRIGGER full BEFORE INSERT ON external_agent_deliveries BEGIN SELECT RAISE(FAIL, 'disk is full'); END"
    )
    await expect(post(context, channel.id, 'msg-1', 'hi')).rejects.toThrow('disk is full')
    expect(disk.query('SELECT id FROM messages').all()).toEqual([])
    disk.exec('DROP TRIGGER full')
    disk.close()
    expect((await post(context, channel.id, 'msg-1', 'hi')).status).toBe(201)
    await context.settle()
    expect(context.hook.received[1]!.body).toMatchObject({ messageId: 'msg-1', text: 'hi' })
  })

  test('a refused webhook fails the message with its reason, once', async () => {
    const context = setup()
    const { channel } = await readyChat(context)
    context.hook.status = 401
    await post(context, channel.id, 'msg-1', 'hi')
    await context.settle()
    const [delivery] = (await context.call('GET', `/channels/${channel.id}/external-deliveries`))
      .body.deliveries
    expect(delivery).toMatchObject({ state: 'failed', failureCode: 'WEBHOOK_REFUSED' })
    expect(context.relay.deliveries.get('msg-1')!.state).toBe('failed')
    expect(context.hook.received).toHaveLength(2)
  })

  test('a 404 webhook fails with WEBHOOK_NOT_FOUND and retrying resends with the same messageId and claim', async () => {
    const context = setup()
    const { channel } = await readyChat(context)
    context.hook.status = 404
    await post(context, channel.id, 'msg-retry', 'try again')
    await context.settle()
    let [delivery] = (await context.call('GET', `/channels/${channel.id}/external-deliveries`)).body
      .deliveries
    expect(delivery).toMatchObject({
      messageId: 'msg-retry',
      state: 'failed',
      failureCode: 'WEBHOOK_NOT_FOUND',
    })
    const firstAttempt = context.hook.received.at(-1)!.body

    // Fix the webhook and retry through the local-agent route.
    context.hook.status = 200
    const retried = await context.call(
      'POST',
      `/channels/${channel.id}/external-deliveries/msg-retry/retry`
    )
    expect(retried.status).toBe(200)
    expect(retried.body.delivery).toMatchObject({
      messageId: 'msg-retry',
      state: 'queued',
      failureCode: null,
    })
    await context.settle()
    const secondAttempt = context.hook.received.at(-1)!.body
    expect(secondAttempt.messageId).toBe('msg-retry')
    expect(secondAttempt.claim).toBe(firstAttempt.claim)
    ;[delivery] = (
      await context.call('GET', `/channels/${channel.id}/external-deliveries`)
    ).body.deliveries
    expect(delivery).toMatchObject({ messageId: 'msg-retry', state: 'sent', failureCode: null })

    await context.answer(secondAttempt.claim, 'Got it!', 'r-retry')
    await context.settle()
    ;[delivery] = (
      await context.call('GET', `/channels/${channel.id}/external-deliveries`)
    ).body.deliveries
    expect(delivery).toMatchObject({ messageId: 'msg-retry', state: 'answered' })
  })

  test('a webhook that stays rate-limited fails the message with its reason once it was tried too often', async () => {
    const context = setup()
    const { channel } = await readyChat(context)
    context.hook.status = 429
    await post(context, channel.id, 'msg-1', 'hi')
    await context.settle()
    for (let tries = 0; tries < 6; tries++) {
      setSystemTime(new Date(Date.now() + 10 * 60_000))
      await context.settle()
    }
    setSystemTime()
    const [delivery] = (await context.call('GET', `/channels/${channel.id}/external-deliveries`))
      .body.deliveries
    expect(delivery).toMatchObject({ state: 'failed', failureCode: 'RATE_LIMITED' })
    expect(context.relay.deliveries.get('msg-1')!.state).toBe('failed')
    expect(context.hook.received.filter((x: any) => x.body.messageId === 'msg-1')).toHaveLength(5)
  })

  test('an answer to a message whose hand-over was never confirmed lands, and is not asked for again', async () => {
    const context = setup()
    const { channel } = await readyChat(context)
    context.hook.losesAnswers = true
    await post(context, channel.id, 'msg-1', 'hi')
    await context.settle()
    expect(context.hook.received).toHaveLength(2)
    await context.answer(context.hook.received[1]!.body.claim, 'Hello.', 'r-1')
    await context.settle()
    const [delivery] = (await context.call('GET', `/channels/${channel.id}/external-deliveries`))
      .body.deliveries
    expect(delivery).toMatchObject({ state: 'answered' })
    const later = Date.now() + 60_000
    setSystemTime(later)
    stops.push(() => setSystemTime())
    await context.settle()
    expect(context.hook.received).toHaveLength(2)
    expect(
      (await context.call('GET', `/channels/${channel.id}/messages?limit=10`)).body.messages
    ).toHaveLength(2)
  })

  test('an answer still lands after the clock is set back', async () => {
    const context = setup()
    const { channel } = await readyChat(context)
    await post(context, channel.id, 'msg-1', 'hi')
    await context.settle()
    setSystemTime(Date.now() - 3 * 3_600_000)
    stops.push(() => setSystemTime())
    await context.answer(context.hook.received[1]!.body.claim, 'Hello.', 'r-1')
    await context.settle()
    const [delivery] = (await context.call('GET', `/channels/${channel.id}/external-deliveries`))
      .body.deliveries
    expect(delivery).toMatchObject({ state: 'answered' })
  })

  test('after the clock is set far back an unanswered message is not asked about on every pass', async () => {
    const context = setup()
    const { channel } = await readyChat(context)
    await post(context, channel.id, 'msg-1', 'hi')
    await context.settle()
    const start = Date.now() - 3 * 3_600_000
    stops.push(() => setSystemTime())
    const asked = () => context.relay.calls.filter((call) => call.endsWith('/replies')).length
    const before = asked()
    // Ten minutes of passes, 3 s apart.
    for (let pass = 0; pass < 200; pass += 1) {
      setSystemTime(start + pass * 3_000)
      await context.local.externalAgents!.tick()
    }
    expect(asked() - before).toBeGreaterThan(0)
    expect(asked() - before).toBeLessThanOrEqual(11)
  })

  test('a message not sent yet goes soon after the clock is set back', async () => {
    const context = setup()
    const { channel } = await readyChat(context)
    context.hook.status = 503
    await post(context, channel.id, 'msg-1', 'hi')
    await context.settle()
    context.hook.status = 200
    setSystemTime(Date.now() - 3 * 3_600_000)
    stops.push(() => setSystemTime())
    await context.settle()
    const [delivery] = (await context.call('GET', `/channels/${channel.id}/external-deliveries`))
      .body.deliveries
    expect(delivery).toMatchObject({ state: 'sent' })
  })

  test.each([
    ['taken', 200],
    ['refused for now', 503],
  ])(
    'a full disk does not hand a message that was %s to the provider on every pass',
    async (_how, status) => {
      const context = setup()
      const { channel } = await readyChat(context)
      await post(context, channel.id, 'msg-0', 'first')
      await context.settle()
      const file = new Database(localAgentStorePath(context.dir))
      file.exec(
        "CREATE TRIGGER full BEFORE UPDATE ON external_agent_deliveries BEGIN SELECT RAISE(ABORT, 'disk full'); END"
      )
      context.hook.status = status
      const before = context.hook.received.length
      const handed = () => context.hook.received.length - before
      await post(context, channel.id, 'msg-1', 'hi')
      const start = Date.now()
      stops.push(() => setSystemTime())
      // Ten minutes of passes, 3 s apart.
      for (let pass = 0; pass < 200; pass += 1) {
        setSystemTime(start + pass * 3_000)
        await context.local.externalAgents!.tick()
      }
      if (status === 200) expect(handed()).toBe(1)
      else expect(handed()).toBeLessThanOrEqual(30)
      // Room again: what became of it is recorded, without another copy.
      file.exec('DROP TRIGGER full')
      file.close()
      const sent = handed()
      setSystemTime(start + 700_000)
      await context.settle()
      const [delivery] = (await context.call('GET', `/channels/${channel.id}/external-deliveries`))
        .body.deliveries
      if (status !== 200) return
      expect(handed()).toBe(sent)
      expect(delivery).toMatchObject({ messageId: 'msg-1', state: 'sent' })
    }
  )

  test('a message too large for the provider says so', async () => {
    const context = setup()
    const { channel } = await readyChat(context)
    await post(context, channel.id, 'msg-1', 'x'.repeat(210_000))
    await context.settle()
    const [delivery] = (await context.call('GET', `/channels/${channel.id}/external-deliveries`))
      .body.deliveries
    expect(delivery).toMatchObject({ state: 'failed', failureCode: 'MESSAGE_TOO_LARGE' })
  })

  test('one agent in two chats: each answer lands in the chat its message came from', async () => {
    const context = setup()
    const { agentId, channel } = await readyChat(context)
    const topic = (
      await context.call('POST', '/channels', {
        kind: 'direct_agent',
        agentId,
        title: 'Release notes',
      })
    ).body.channel
    expect(topic.id).not.toBe(channel.id)
    await post(context, channel.id, 'msg-a', 'First chat')
    await post(context, topic.id, 'msg-b', 'Second chat')
    await context.settle()
    const [toMain, toTopic] = [context.hook.received[1]!.body, context.hook.received[2]!.body]
    expect(toMain.messageId).toBe('msg-a')
    expect(toTopic.messageId).toBe('msg-b')
    // Each chat is its own conversation to the provider, and each message carries its own claim.
    expect(toMain.conversationRef).not.toBe(toTopic.conversationRef)
    expect(toMain.claim).not.toBe(toTopic.claim)
    // The second chat starts without the first chat's history.
    expect(toTopic.recentHistory ?? []).toEqual([])

    // Answered out of order: the topic's reply first.
    await context.answer(toTopic.claim, 'Topic answer', 'r-b')
    await context.answer(toMain.claim, 'Main answer', 'r-a')
    await context.settle()
    const read = async (id: string) =>
      Promise.all(
        (await context.call('GET', `/channels/${id}/messages?limit=10`)).body.messages.map(
          async (message: any) => [
            message.replyToMessageId ?? null,
            await context.local.content.open(message.bodySealed),
          ]
        )
      )
    expect(await read(channel.id)).toEqual([
      [null, 'First chat'],
      ['msg-a', 'Main answer'],
    ])
    expect(await read(topic.id)).toEqual([
      [null, 'Second chat'],
      ['msg-b', 'Topic answer'],
    ])
  })

  test('unlinking stops replies and new messages, and keeps the chat', async () => {
    const context = setup()
    const { agentId, channel } = await readyChat(context)
    await post(context, channel.id, 'msg-1', 'hi')
    await context.settle()
    const revoked = await context.call('DELETE', `/external-agents/${agentId}`)
    expect(revoked.body.link.state).toBe('revoked')
    expect(context.externalAgentSecrets.get(`${CONNECTION}:webhook`)).toBeUndefined()
    const [delivery] = (await context.call('GET', `/channels/${channel.id}/external-deliveries`))
      .body.deliveries
    expect(delivery.state).toBe('cancelled')
    expect((await post(context, channel.id, 'msg-2', 'still there?')).body).toEqual({
      code: 'external_agent_revoked',
    })
    expect(
      (await context.call('GET', `/channels/${channel.id}/messages?limit=10`)).body.messages
    ).toHaveLength(1)
  })
})

describe('an OpenAI dot', () => {
  test('is reached through its MCP Events subscription, signed by this machine, never through Adea', async () => {
    const context = setup()
    const created = await linkedGrok(context, 'openai_dot')
    const agentId = created.agent.id
    expect(created.agent.external).toMatchObject({ provider: 'openai_dot', webhookSet: false })
    expect(context.hook.dot).toHaveLength(0)
    const subscriptionId = await context.subscribe(DOT_CALLBACK, DOT_SECRET)
    // A pass finds the subscription (it is looked for every few seconds) and sends a ping.
    await context.settle()
    expect((await context.call('GET', `/external-agents/${agentId}`)).body.link).toMatchObject({
      state: 'pending',
      webhookSet: true,
    })
    expect(context.hook.dot).toHaveLength(1)
    const ping = context.hook.dot[0]!
    expect(ping.body).toMatchObject({ name: EXTERNAL_AGENT_EVENT_NAME, cursor: null })
    expect(ping.body.eventId).toMatch(/^evt_[a-f0-9]{32}$/)
    expect(ping.body.data).toMatchObject({ from: 'adea', kind: 'ping' })
    expect(ping.headers.get('x-mcp-subscription-id')).toBe(subscriptionId)
    expect(ping.headers.get('webhook-id')).toBe(ping.body.eventId)
    expect(ping.headers.get('webhook-signature')).toBe(
      await standardWebhookSignature({
        secret: DOT_SECRET,
        id: ping.body.eventId,
        timestamp: Number(ping.headers.get('webhook-timestamp')),
        body: ping.raw,
      })
    )
    // The relay was only asked to record the claim's hash; the text went straight to the dot.
    expect(context.relay.calls.some((call) => call.includes('/subscriptions'))).toBe(true)
    await context.answer(ping.body.data.claim, 'pong', 'r-ping')
    await context.settle()
    expect((await context.call('GET', `/external-agents/${agentId}`)).body.link.state).toBe('ready')

    const channel = (await context.call('POST', '/channels', { kind: 'direct_agent', agentId }))
      .body.channel
    const bodySealed = await context.local.content.seal('msg-1', 'prompt', 'Plan my week')
    await context.call('POST', `/channels/${channel.id}/messages`, {
      messageId: 'msg-1',
      bodySealed,
      leadTurn: true,
    })
    await context.settle()
    expect(context.hook.dot[1]!.body.data).toMatchObject({ kind: 'message', text: 'Plan my week' })
    await context.answer(context.hook.dot[1]!.body.data.claim, 'Here is the plan.', 'r-1')
    await context.settle()
    const messages = (await context.call('GET', `/channels/${channel.id}/messages?limit=10`)).body
      .messages
    expect(await context.local.content.open(messages[1].bodySealed)).toBe('Here is the plan.')
  })

  test('a gone subscription fails the message with its reason and is not retried', async () => {
    const context = setup()
    const created = await linkedGrok(context, 'openai_dot')
    await context.subscribe(DOT_CALLBACK, DOT_SECRET)
    await context.settle()
    await context.answer(context.hook.dot[0]!.body.data.claim, 'pong', 'r-ping')
    await context.settle()
    const channel = (
      await context.call('POST', '/channels', { kind: 'direct_agent', agentId: created.agent.id })
    ).body.channel
    context.hook.dotStatus = 410
    const bodySealed = await context.local.content.seal('msg-1', 'prompt', 'hi')
    await context.call('POST', `/channels/${channel.id}/messages`, {
      messageId: 'msg-1',
      bodySealed,
      leadTurn: true,
    })
    await context.settle()
    const [delivery] = (await context.call('GET', `/channels/${channel.id}/external-deliveries`))
      .body.deliveries
    expect(delivery).toMatchObject({ state: 'failed', failureCode: 'SUBSCRIPTION_GONE' })
    expect(context.hook.dot).toHaveLength(2)
  })
})

describe('a link made from this machine in a signed-in workspace', () => {
  const CLOUD_WORKSPACE = '5d2c1d7a-0a7b-4c1e-9f1e-3a8b2f6c1d00'
  const CLOUD_AGENT = '7a1e2b3c-4d5e-4f60-8a9b-0c1d2e3f4a5b'
  const CLOUD_AGENT_PATH = `/api/v1/workspaces/${CLOUD_WORKSPACE}/agents/${CLOUD_AGENT}`
  const CHANNEL = '9b8a7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d'

  /** The same relay, plus Adea's workspace routes the desktop binds and sets up through. */
  function signedInSetup() {
    const context = setup()
    const calls: { method: string; path: string; body: unknown }[] = []
    const cloudAgent = { id: CLOUD_AGENT, name: 'Research Bot', revision: 3 }
    const local = createDeviceLocalAgent({
      dataDir: dirs[dirs.length - 1]!,
      storePath: ':memory:',
      credentialStore: context.credentialStore,
      externalAgentSecrets: context.externalAgentSecrets,
      host: () => undefined,
      roamTurns: standInEngine(),
      externalAgentCloud: () => async (method, path, body) => {
        calls.push({ method, path, body })
        if (path === `/api/v1/workspaces/${CLOUD_WORKSPACE}/external-agent-bindings`)
          return { status: 201, body: { agent: { id: CLOUD_AGENT } } }
        if (method === 'GET' && path === CLOUD_AGENT_PATH)
          return { status: 200, body: { agent: cloudAgent } }
        if (path.startsWith(`/api/v1/workspaces/${CLOUD_WORKSPACE}/`))
          return { status: 200, body: { agent: { id: CLOUD_AGENT } } }
        return fakeCloud(method, path, body)
      },
    })
    const fakeCloud = context.relayCloud
    const agents = local.signedInExternalAgents!
    stops.push(() => agents.stop())
    return { ...context, agents, calls, cloudAgent }
  }

  test('names the agent in the workspace only while it has its default name', async () => {
    for (const named of ['Grok Bot', 'Research Bot']) {
      const context = signedInSetup()
      context.cloudAgent.name = named
      await context.agents.connect(CLOUD_WORKSPACE, { provider: 'grok_bot', label: named })
      await context.agents.saveWebhook(CLOUD_WORKSPACE, CLOUD_AGENT, {
        url: 'https://grok.test/routines/abc/webhook',
        key: 'routine-key',
      })
      await context.agents.tick()
      await context.answer(context.hook.received[0]!.body.claim, 'Name: Scout', 'r-ping')
      await context.agents.tick()
      expect(context.agents.view(CLOUD_WORKSPACE, CLOUD_AGENT)).toMatchObject({
        state: 'ready',
        reportedName: 'Scout',
      })
      expect(context.calls.filter(({ method }) => method === 'PATCH')).toEqual(
        named === 'Grok Bot'
          ? [
              {
                method: 'PATCH',
                path: `${CLOUD_AGENT_PATH}/presentation`,
                body: { expectedRevision: 3, name: 'Scout' },
              },
            ]
          : []
      )
    }
  })

  test('binds the agent in the workspace, delivers the text the window hands over, and holds the answer until it is posted', async () => {
    const context = signedInSetup()
    const made = await context.agents.connect(CLOUD_WORKSPACE, {
      provider: 'grok_bot',
      label: 'Research Bot',
    })
    expect(made.agentId).toBe(CLOUD_AGENT)
    expect(context.calls[1]).toMatchObject({
      method: 'POST',
      path: `/api/v1/workspaces/${CLOUD_WORKSPACE}/external-agent-bindings`,
      body: { connectionId: CONNECTION, name: 'Research Bot' },
    })
    // Another workspace never sees the link.
    expect(context.agents.list('another-workspace')).toEqual([])
    expect(() => context.agents.ping('another-workspace', CLOUD_AGENT)).toThrow()
    expect(() => context.agents.connector('another-workspace', CLOUD_AGENT)).toThrow()
    await expect(context.agents.renewConnector('another-workspace', CLOUD_AGENT)).rejects.toThrow()
    expect(context.agents.connector(CLOUD_WORKSPACE, CLOUD_AGENT).token).toBe(made.token)

    await context.agents.saveWebhook(CLOUD_WORKSPACE, CLOUD_AGENT, {
      url: 'https://grok.test/routines/abc/webhook',
      key: 'routine-key',
    })
    expect(context.calls.map((call) => call.path)).toContain(
      `/api/v1/workspaces/${CLOUD_WORKSPACE}/external-agent-bindings/${CLOUD_AGENT}/setup`
    )
    await context.agents.tick()
    const ping = context.hook.received.at(-1)!
    await context.answer(ping.body.claim, 'pong', 'reply-ping')
    await context.agents.tick()
    expect(context.agents.view(CLOUD_WORKSPACE, CLOUD_AGENT).state).toBe('ready')

    const delivery = context.agents.deliver(
      CLOUD_WORKSPACE,
      CLOUD_AGENT,
      CHANNEL,
      'msg-1',
      'What changed today?',
      [{ role: 'person', text: 'Hi' }]
    )
    expect(delivery.state).toBe('queued')
    await context.agents.tick()
    const sent = context.hook.received.at(-1)!
    expect(sent.body).toMatchObject({
      kind: 'message',
      text: 'What changed today?',
      recentHistory: [{ role: 'person', text: 'Hi' }],
    })
    await context.answer(sent.body.claim, 'Two merges.', 'reply-1')
    await context.agents.tick()
    // Held, not acknowledged: the window has yet to post it.
    const held = context.agents.held(CLOUD_WORKSPACE)
    expect(held).toEqual([
      expect.objectContaining({
        agentId: CLOUD_AGENT,
        channelId: CHANNEL,
        messageId: 'msg-1',
        replyId: 'reply-1',
        text: 'Two merges.',
      }),
    ])
    expect(context.relay.replies).toHaveLength(1)
    expect(context.agents.deliveries(CLOUD_WORKSPACE, CHANNEL)[0]?.state).toBe('sent')

    await context.agents.acknowledge(CLOUD_WORKSPACE, held[0]!.relayReplyId)
    expect(context.relay.replies).toHaveLength(0)
    expect(context.agents.held(CLOUD_WORKSPACE)).toEqual([])
    expect(context.agents.deliveries(CLOUD_WORKSPACE, CHANNEL)[0]?.state).toBe('answered')
    // A repeat hand-over of the same message is the same delivery, never a second send.
    const sends = context.hook.received.length
    context.agents.deliver(
      CLOUD_WORKSPACE,
      CLOUD_AGENT,
      CHANNEL,
      'msg-1',
      'What changed today?',
      []
    )
    await context.agents.tick()
    expect(context.hook.received).toHaveLength(sends)
    expect(() =>
      context.agents.deliver(CLOUD_WORKSPACE, CLOUD_AGENT, 'other-chat', 'msg-1', 'wrong chat', [])
    ).toThrow('external_agent_delivery_conflict')

    context.agents.deliver(CLOUD_WORKSPACE, CLOUD_AGENT, CHANNEL, 'msg-2', 'Follow up?', [])
    await context.agents.tick()
    await context.answer(context.hook.received.at(-1)!.body.claim, 'A third merge.', 'reply-2')
    await context.agents.tick()
    expect(context.agents.held(CLOUD_WORKSPACE)).toHaveLength(1)
    await context.agents.unlink(CLOUD_WORKSPACE, CLOUD_AGENT)
    expect(context.agents.held(CLOUD_WORKSPACE)).toEqual([])
    expect(() =>
      context.agents.deliver(CLOUD_WORKSPACE, CLOUD_AGENT, CHANNEL, 'msg-2', 'Follow up?', [])
    ).toThrow('external_agent_revoked')
  })

  test('a message too large for the provider fails with its reason, and the next one still goes', async () => {
    const context = signedInSetup()
    await context.agents.connect(CLOUD_WORKSPACE, { provider: 'grok_bot', label: 'Bot' })
    await context.agents.saveWebhook(CLOUD_WORKSPACE, CLOUD_AGENT, {
      url: 'https://grok.test/routines/abc/webhook',
      key: 'routine-key',
    })
    const deliver = (messageId: string, text: string) =>
      context.agents.deliver(CLOUD_WORKSPACE, CLOUD_AGENT, CHANNEL, messageId, text, [])
    expect(deliver('msg-large', 'x'.repeat(70_000))).toMatchObject({
      state: 'failed',
      failureCode: 'MESSAGE_TOO_LARGE',
    })
    deliver('msg-next', 'Still there?')
    await context.agents.tick()
    await context.agents.tick()
    expect(context.hook.received.at(-1)!.body.text).toBe('Still there?')
    expect(context.agents.deliveries(CLOUD_WORKSPACE, CHANNEL)).toContainEqual({
      messageId: 'msg-large',
      state: 'failed',
      failureCode: 'MESSAGE_TOO_LARGE',
      late: false,
    })
  })

  test('an agent that never answers is asked for ever more rarely, and its late answer still lands', async () => {
    const context = signedInSetup()
    const start = Date.now()
    const asked = () => context.calls.filter((call) => call.path.endsWith('/replies')).length
    /** Passes every 3 s from `from` to `to` minutes after the message, and how often Adea is asked. */
    const passes = async (from: number, to: number) => {
      const before = asked()
      for (let at = from * 60_000; at < to * 60_000; at += 3_000) {
        setSystemTime(new Date(start + at))
        await context.agents.tick()
      }
      return asked() - before
    }
    try {
      setSystemTime(new Date(start))
      await context.agents.connect(CLOUD_WORKSPACE, { provider: 'grok_bot', label: 'Quiet Bot' })
      await context.agents.saveWebhook(CLOUD_WORKSPACE, CLOUD_AGENT, {
        url: 'https://grok.test/routines/abc/webhook',
        key: 'routine-key',
      })
      await context.agents.tick()
      const { claim } = context.hook.received.at(-1)!.body
      expect(await passes(0, 1)).toBe(20)
      expect(await passes(20, 30)).toBeLessThanOrEqual(41)
      expect(await passes(120, 180)).toBeLessThanOrEqual(61)
      expect(await passes(2 * 1440, 2 * 1440 + 60)).toBeLessThanOrEqual(13)
      await context.answer(claim, 'pong', 'reply-late', true)
      await passes(2 * 1440 + 60, 2 * 1440 + 66)
      expect(context.agents.view(CLOUD_WORKSPACE, CLOUD_AGENT).state).toBe('ready')
    } finally {
      setSystemTime()
    }
  })

  test('recentHistory is capped, truncated per turn, newest-last, flagged when trimmed, and placed after claim/text', async () => {
    const context = signedInSetup()
    await context.agents.connect(CLOUD_WORKSPACE, { provider: 'grok_bot', label: 'Research Bot' })
    await context.agents.saveWebhook(CLOUD_WORKSPACE, CLOUD_AGENT, {
      url: 'https://grok.test/routines/abc/webhook',
      key: 'routine-key',
    })
    await context.agents.tick()

    // Short history is untouched and omits recentHistoryTrimmed.
    context.agents.deliver(CLOUD_WORKSPACE, CLOUD_AGENT, CHANNEL, 'msg-short', 'Hello', [
      { role: 'person', text: 'First' },
      { role: 'agent', text: 'Second' },
    ])
    await context.agents.tick()
    const shortReq = context.hook.received.at(-1)!
    expect(shortReq.body.recentHistory).toEqual([
      { role: 'person', text: 'First' },
      { role: 'agent', text: 'Second' },
    ])
    expect(shortReq.body.recentHistoryTrimmed).toBeUndefined()
    // claim and text come before recentHistory in the serialized JSON body.
    const rawShort = JSON.stringify(shortReq.body)
    expect(rawShort.indexOf('"claim"')).toBeLessThan(rawShort.indexOf('"recentHistory"'))
    expect(rawShort.indexOf('"text"')).toBeLessThan(rawShort.indexOf('"recentHistory"'))

    // More than 8 turns with long entries are capped, truncated, kept newest-last, and within ~6 KB.
    const longHistory = Array.from({ length: 12 }, (_, index) => ({
      role: (index % 2 === 0 ? 'person' : 'agent') as 'person' | 'agent',
      text: `turn-${index}-${'x'.repeat(600)}`,
    }))
    context.agents.deliver(
      CLOUD_WORKSPACE,
      CLOUD_AGENT,
      CHANNEL,
      'msg-long',
      'Latest question',
      longHistory
    )
    await context.agents.tick()
    const longReq = context.hook.received.at(-1)!
    expect(longReq.body.recentHistoryTrimmed).toBe(true)
    const sentHistory = longReq.body.recentHistory as { role: string; text: string }[]
    expect(sentHistory.length).toBeLessThanOrEqual(8)
    expect(sentHistory.length).toBeGreaterThan(0)
    // Newest turn is last and truncated with ellipsis.
    expect(sentHistory.at(-1)!.text.startsWith('turn-11-')).toBe(true)
    expect(sentHistory.at(-1)!.text.endsWith('…')).toBe(true)
    expect(sentHistory.at(-1)!.text.length).toBeLessThanOrEqual(400)
    // Total webhook body stays compact (~4-6 KB).
    expect(new TextEncoder().encode(JSON.stringify(longReq.body)).byteLength).toBeLessThan(6 * 1024)
  })

  test('a group message goes once per agent, in a conversation of its own, and a refused answer is dropped', async () => {
    const context = signedInSetup()
    await context.agents.connect(CLOUD_WORKSPACE, { provider: 'grok_bot', label: 'Research Bot' })
    await context.agents.saveWebhook(CLOUD_WORKSPACE, CLOUD_AGENT, {
      url: 'https://grok.test/routines/abc/webhook',
      key: 'routine-key',
    })
    await context.agents.tick()
    const GROUP = 'c1d2e3f4-5a6b-4c7d-8e9f-0a1b2c3d4e5f'
    const group = {
      title: 'Launch',
      participants: ['Octy', 'Research Bot'],
      addressed: ['Research Bot'],
    }
    const handOver = (messageId: string) =>
      context.agents.deliverToGroup(
        CLOUD_WORKSPACE,
        CLOUD_AGENT,
        GROUP,
        messageId,
        'Do you agree?',
        [{ role: 'agent', text: 'Looks good', author: 'Octy' }],
        group
      )
    expect(handOver('msg-1').state).toBe('queued')
    await context.agents.tick()
    const sent = context.hook.received.at(-1)!
    expect(sent.body).toMatchObject({
      conversationRef: await externalAgentGroupConversationRef(CLOUD_WORKSPACE, GROUP, CLOUD_AGENT),
      group,
      recentHistory: [{ role: 'agent', text: 'Looks good', author: 'Octy' }],
      text: 'Do you agree?',
    })
    // The agent's direct chat is another conversation, and told nothing about the group.
    context.agents.deliver(CLOUD_WORKSPACE, CLOUD_AGENT, CHANNEL, 'msg-d', 'Between us', [])
    await context.agents.tick()
    const direct = context.hook.received.at(-1)!
    expect(direct.body.conversationRef).not.toBe(sent.body.conversationRef)
    expect(direct.body).not.toHaveProperty('group')
    expect(direct.body.recentHistory).toEqual([])

    const sends = context.hook.received.length
    expect(handOver('msg-1').state).toBe('sent')
    await context.agents.tick()
    expect(context.hook.received).toHaveLength(sends)

    await context.answer(sent.body.claim, 'I do.', 'reply-1')
    await context.agents.tick()
    const [held] = context.agents.held(CLOUD_WORKSPACE)
    expect(held).toMatchObject({ channelId: GROUP, group: true, messageId: 'msg-1', text: 'I do.' })
    // The group no longer takes it: it leaves this machine and the relay, and does not come back.
    await context.agents.discard(CLOUD_WORKSPACE, held!.relayReplyId)
    await context.agents.tick()
    expect(context.agents.held(CLOUD_WORKSPACE)).toEqual([])
    expect(context.agents.deliveries(CLOUD_WORKSPACE, GROUP)[0]?.state).toBe('cancelled')
    expect(context.relay.replies.filter((reply) => reply.id === held!.relayReplyId)).toEqual([])
  })

  test('a held reply survives restart and a failed acknowledgement without replaying its message', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'external-agent-ack-'))
    dirs.push(dir)
    const { relay, cloud, answer } = fakeRelay()
    const { hook, fetchImpl } = fakeWebhook()
    const keys = new Map<string, string>()
    const signedInCloud: ExternalAgentCloud = async (method, path, body) => {
      if (path === `/api/v1/workspaces/${CLOUD_WORKSPACE}/external-agent-bindings`)
        return { status: 201, body: { agent: { id: CLOUD_AGENT } } }
      if (path.startsWith(`/api/v1/workspaces/${CLOUD_WORKSPACE}/`))
        return { status: 200, body: { agent: { id: CLOUD_AGENT } } }
      return cloud(method, path, body)
    }
    const open = () => {
      const store = openLocalAgentStore(join(dir, 'agent.sqlite'))
      const agents = createSignedInExternalAgents({
        tables: store.signedIn,
        cloud: () => signedInCloud,
        secrets: {
          get: (key) => keys.get(key),
          set: (key, value) => {
            keys.set(key, value)
          },
          delete: (key) => {
            keys.delete(key)
          },
        },
        fetchImpl,
      })
      return { store, agents }
    }
    let device = open()
    const restart = () => {
      device.agents.stop()
      device.store.close()
      device = open()
    }
    try {
      await device.agents.connect(CLOUD_WORKSPACE, { provider: 'grok_bot', label: 'Research Bot' })
      await device.agents.saveWebhook(CLOUD_WORKSPACE, CLOUD_AGENT, {
        url: 'https://grok.test/routines/abc/webhook',
        key: 'routine-key',
      })
      await device.agents.tick()
      await answer(hook.received.at(-1)!.body.claim, 'pong', 'reply-ping')
      await device.agents.tick()
      expect(device.agents.view(CLOUD_WORKSPACE, CLOUD_AGENT).state).toBe('ready')
      device.agents.deliver(CLOUD_WORKSPACE, CLOUD_AGENT, CHANNEL, 'msg-1', 'What changed?', [])
      await device.agents.tick()
      await answer(hook.received.at(-1)!.body.claim, 'Two merges.', 'reply-1')
      await device.agents.tick()
      const held = device.agents.held(CLOUD_WORKSPACE)
      expect(held).toHaveLength(1)
      // The window posted the answer, but the device exited before acknowledging it.
      restart()
      await device.agents.tick()
      expect(device.agents.held(CLOUD_WORKSPACE)).toEqual(held)
      relay.failAcknowledgements = 1
      await device.agents.acknowledge(CLOUD_WORKSPACE, held[0]!.relayReplyId)
      expect(relay.replies).toHaveLength(1)
      expect(device.agents.deliveries(CLOUD_WORKSPACE, CHANNEL)[0]?.state).toBe('answered')
      const sends = hook.received.length
      // The acknowledgement must also survive a restart after the device marked it answered.
      restart()
      await device.agents.tick()
      expect(relay.replies).toHaveLength(0)
      expect(device.agents.held(CLOUD_WORKSPACE)).toEqual([])
      expect(device.agents.deliveries(CLOUD_WORKSPACE, CHANNEL)[0]?.state).toBe('answered')
      expect(hook.received).toHaveLength(sends)
    } finally {
      device.agents.stop()
      device.store.close()
    }
  })

  test('a message whose hand-over was not confirmed is not sent again while its answer waits for the window', async () => {
    const context = signedInSetup()
    await context.agents.connect(CLOUD_WORKSPACE, { provider: 'grok_bot', label: 'Bot' })
    await context.agents.saveWebhook(CLOUD_WORKSPACE, CLOUD_AGENT, {
      url: 'https://grok.test/routines/abc/webhook',
      key: 'routine-key',
    })
    await context.agents.tick()
    context.hook.losesAnswers = true
    context.agents.deliver(CLOUD_WORKSPACE, CLOUD_AGENT, CHANNEL, 'msg-1', 'What changed?', [])
    await context.agents.tick()
    const sends = context.hook.received.length
    await context.answer(context.hook.received.at(-1)!.body.claim, 'Two merges.', 'reply-1')
    await context.agents.tick()
    expect(context.agents.held(CLOUD_WORKSPACE)).toHaveLength(1)
    // The window that posts the answer is closed: nothing acknowledges it yet.
    setSystemTime(Date.now() + 60_000)
    stops.push(() => setSystemTime())
    await context.agents.tick()
    expect(context.hook.received).toHaveLength(sends)
    expect(context.agents.deliveries(CLOUD_WORKSPACE, CHANNEL)[0]?.state).toBe('sent')
  })

  /** A linked device whose clock the test moves. */
  async function clockedDevice() {
    const { relay, cloud, answer } = fakeRelay()
    const { hook, fetchImpl } = fakeWebhook()
    const keys = new Map<string, string>()
    let clock = Date.now()
    const store = openLocalAgentStore(':memory:')
    const agents = createSignedInExternalAgents({
      tables: store.signedIn,
      cloud: () => async (method, path, body) =>
        path.startsWith(`/api/v1/workspaces/${CLOUD_WORKSPACE}/`)
          ? { status: 201, body: { agent: { id: CLOUD_AGENT } } }
          : cloud(method, path, body),
      secrets: {
        get: (key) => keys.get(key),
        set: (key, value) => void keys.set(key, value),
        delete: (key) => void keys.delete(key),
      },
      fetchImpl,
      now: () => new Date(clock),
    })
    stops.push(() => {
      agents.stop()
      store.close()
    })
    await agents.connect(CLOUD_WORKSPACE, { provider: 'grok_bot', label: 'Research Bot' })
    await agents.saveWebhook(CLOUD_WORKSPACE, CLOUD_AGENT, {
      url: 'https://grok.test/routines/abc/webhook',
      key: 'routine-key',
    })
    await agents.tick()
    return {
      relay,
      answer,
      hook,
      agents,
      say: () => agents.deliver(CLOUD_WORKSPACE, CLOUD_AGENT, CHANNEL, 'msg-1', 'Hi', []),
      state: () => agents.deliveries(CLOUD_WORKSPACE, CHANNEL)[0],
      async pass(ms: number) {
        clock += ms
        await agents.tick()
      },
    }
  }

  test('a message waits out an outage of Adea, and fails only when it lasts', async () => {
    const device = await clockedDevice()
    const sends = device.hook.received.length
    device.relay.down = true
    device.say()
    for (let minute = 0; minute < 10; minute += 1) await device.pass(60_000)
    expect(device.state()).toMatchObject({ state: 'queued' })
    device.relay.down = false
    await device.pass(60_000)
    expect(device.state()).toMatchObject({ state: 'sent' })
    expect(device.hook.received).toHaveLength(sends + 1)

    const lasting = await clockedDevice()
    lasting.relay.down = true
    lasting.say()
    await lasting.pass(0)
    await lasting.pass(31 * 60_000)
    expect(lasting.state()).toMatchObject({ state: 'failed', failureCode: 'RELAY_UNAVAILABLE' })
  })

  test('a message the agent already answered is not handed over again', async () => {
    const device = await clockedDevice()
    const sends = device.hook.received.length
    device.hook.losesAnswers = true
    device.say()
    await device.pass(0)
    expect(device.hook.received).toHaveLength(sends + 1)
    await device.answer(device.hook.received.at(-1)!.body.claim, 'Hello.', 'reply-1')
    await device.pass(60_000)
    await device.pass(60_000)
    expect(device.hook.received).toHaveLength(sends + 1)
    expect(device.agents.held(CLOUD_WORKSPACE)).toMatchObject([{ text: 'Hello.' }])
  })

  test('a binding Adea refuses takes the link back', async () => {
    const context = setup()
    const local = createDeviceLocalAgent({
      dataDir: dirs[dirs.length - 1]!,
      storePath: ':memory:',
      credentialStore: context.credentialStore,
      externalAgentSecrets: context.externalAgentSecrets,
      host: () => undefined,
      roamTurns: standInEngine(),
      externalAgentCloud: () => async (method, path, body) =>
        path.startsWith('/api/v1/workspaces/')
          ? { status: 403, body: { code: 'forbidden' } }
          : context.relayCloud(method, path, body),
    })
    stops.push(() => local.signedInExternalAgents!.stop())
    await expect(
      local.signedInExternalAgents!.connect(CLOUD_WORKSPACE, {
        provider: 'grok_bot',
        label: 'Research Bot',
      })
    ).rejects.toMatchObject({ code: 'forbidden' })
    expect(context.relay.revoked).toBe(true)
    expect(local.signedInExternalAgents!.list(CLOUD_WORKSPACE)).toEqual([])
  })

  test('shares an attached file by default, and keeps metadata only when sharing is off or the file is over the cap', async () => {
    const context = setup()
    let fixtureResponse: Response | undefined
    let holdUpload: (() => Promise<void>) | undefined
    const uploads: unknown[] = []
    const cloud: ExternalAgentCloud = async (method, path, body) => {
      if (method === 'DELETE' && path === `/api/v1/account/external-agents/${CONNECTION}/files`)
        return { status: 200, body: { ended: 0 } }
      if (method === 'POST' && path === `/api/v1/account/external-agents/${CONNECTION}/files`) {
        uploads.push(body)
        await holdUpload?.()
        return {
          status: 201,
          body: {
            url: `https://octy.ink/api/external-agent-files/${'u'.repeat(43)}`,
            expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
            sizeBytes: 5,
          },
        }
      }
      if (path === `/api/v1/workspaces/${CLOUD_WORKSPACE}/external-agent-bindings`)
        return { status: 201, body: { agent: { id: CLOUD_AGENT } } }
      if (path.startsWith(`/api/v1/workspaces/${CLOUD_WORKSPACE}/`))
        return { status: 200, body: { agent: { id: CLOUD_AGENT } } }
      return context.relayCloud(method, path, body)
    }
    const store = openLocalAgentStore(':memory:')
    const keys = new Map<string, string>()
    const resultIndexPath = join(context.dir, 'octy-result-files.json')
    const agents = createSignedInExternalAgents({
      tables: store.signedIn,
      cloud: () => cloud,
      resultIndexPath,
      secrets: {
        get: (key) => keys.get(key),
        set: (key, value) => void keys.set(key, value),
        delete: (key) => void keys.delete(key),
      },
      fetchImpl: ((input, init) => {
        if (input === 'https://attachment.invalid/file') return Promise.resolve(fixtureResponse!)
        return globalThis.fetch(input, init)
      }) as typeof fetch,
    })
    stops.push(() => {
      agents.stop()
      store.close()
    })
    const file = join(context.dir, 'notes.txt')
    writeFileSync(file, 'hello')
    rememberOctyResultFile(resultIndexPath, 'art-notes', file)
    await agents.connect(CLOUD_WORKSPACE, { provider: 'grok_bot', label: 'Research Bot' })
    await agents.saveWebhook(CLOUD_WORKSPACE, CLOUD_AGENT, {
      url: 'https://grok.test/routines/abc/webhook',
      key: 'routine-key',
    })
    await agents.tick()
    await context.answer(context.hook.received.at(-1)!.body.claim, 'pong', 'reply-ping')
    await agents.tick()
    expect(agents.fileSharing(CLOUD_WORKSPACE, CLOUD_AGENT)).toBe(true)

    agents.deliver(
      CLOUD_WORKSPACE,
      CLOUD_AGENT,
      CHANNEL,
      'msg-share',
      'See this',
      [],
      [{ name: 'notes.txt', mimeType: 'text/plain', sizeBytes: 5, artifactId: 'art-notes' }]
    )
    await agents.tick()
    expect(uploads).toHaveLength(1)
    expect(context.hook.received.at(-1)!.body.howToReply).toContain(
      'Download each url right away before answering, because the links expire after 15 minutes.'
    )
    expect(context.hook.received.at(-1)!.body.howToReply).toContain(
      'Forward every attachment exactly as given (name, mimeType, sizeBytes, url)'
    )
    expect(context.hook.received.at(-1)!.body.attachments).toEqual([
      {
        name: 'notes.txt',
        mimeType: 'text/plain',
        sizeBytes: 5,
        url: `https://octy.ink/api/external-agent-files/${'u'.repeat(43)}`,
      },
    ])

    await agents.setFileSharing(CLOUD_WORKSPACE, CLOUD_AGENT, false)
    expect(agents.fileSharing(CLOUD_WORKSPACE, CLOUD_AGENT)).toBe(false)
    agents.deliver(
      CLOUD_WORKSPACE,
      CLOUD_AGENT,
      CHANNEL,
      'msg-off',
      'See this',
      [],
      [{ name: 'notes.txt', mimeType: 'text/plain', sizeBytes: 5, artifactId: 'art-notes' }]
    )
    await agents.tick()
    expect(uploads).toHaveLength(1)
    expect(context.hook.received.at(-1)!.body.attachments).toEqual([
      { name: 'notes.txt', mimeType: 'text/plain', sizeBytes: 5 },
    ])
    expect(context.hook.received.at(-1)!.body.howToReply).toContain(
      'The attachments listed in this message have no download links: treat them as name/type only.'
    )
    expect(context.hook.received.at(-1)!.body.howToReply).not.toContain('Download each url')

    await agents.setFileSharing(CLOUD_WORKSPACE, CLOUD_AGENT, true)
    agents.deliver(
      CLOUD_WORKSPACE,
      CLOUD_AGENT,
      CHANNEL,
      'msg-big',
      'See this',
      [],
      [
        {
          name: 'big.bin',
          mimeType: 'application/octet-stream',
          sizeBytes: 25 * 1024 * 1024 + 1,
          artifactId: 'art-notes',
        },
      ]
    )
    await agents.tick()
    expect(uploads).toHaveLength(1)
    expect(context.hook.received.at(-1)!.body.attachments).toEqual([
      { name: 'big.bin', mimeType: 'application/octet-stream', sizeBytes: 25 * 1024 * 1024 + 1 },
    ])

    agents.deliver(
      CLOUD_WORKSPACE,
      CLOUD_AGENT,
      CHANNEL,
      'msg-opaque',
      'See this',
      [],
      [
        {
          name: 'report.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 12,
          reference: 'outputs/report',
        },
      ]
    )
    await agents.tick()
    expect(uploads).toHaveLength(1)
    expect(context.hook.received.at(-1)!.body.attachments).toEqual([
      { name: 'report.pdf', mimeType: 'application/pdf', sizeBytes: 12 },
    ])

    // Only the file this machine published as the picked artifact is read: never a path in the
    // message, a reference (a coworker can copy one), or an entry written before this check.
    const secret = join(context.dir, 'private.txt')
    writeFileSync(secret, 'private')
    writeFileSync(
      resultIndexPath,
      JSON.stringify({
        ...JSON.parse(readFileSync(resultIndexPath, 'utf8')),
        'octy-result/abc': { path: secret },
        'art-old': { path: secret, machineId: 'another-machine' },
      })
    )
    for (const [index, pointsAt] of [
      { reference: secret },
      { reference: `file://${secret}` },
      { reference: 'octy-result/abc' },
      { artifactId: 'octy-result/abc' },
      { artifactId: 'art-old' },
      { artifactId: 'art-unknown' },
      { artifactId: 'constructor' },
    ].entries()) {
      agents.deliver(
        CLOUD_WORKSPACE,
        CLOUD_AGENT,
        CHANNEL,
        `msg-other-${index}`,
        'See this',
        [],
        [{ name: 'notes.txt', ...pointsAt }]
      )
      await agents.tick()
      expect(uploads).toHaveLength(1)
      expect(context.hook.received.at(-1)!.body.attachments).toEqual([{ name: 'notes.txt' }])
    }
    // Nor what a link put in the published file's place points at.
    const swapped = join(context.dir, 'swapped.txt')
    writeFileSync(swapped, 'mine')
    rememberOctyResultFile(resultIndexPath, 'art-swapped', swapped)
    rmSync(swapped)
    symlinkSync(secret, swapped)
    agents.deliver(
      CLOUD_WORKSPACE,
      CLOUD_AGENT,
      CHANNEL,
      'msg-swapped',
      'See this',
      [],
      [{ name: 'swapped.txt', artifactId: 'art-swapped' }]
    )
    await agents.tick()
    expect(uploads).toHaveLength(1)
    // In a group a file goes by name only, whatever the hand-over says.
    agents.deliverToGroup(
      CLOUD_WORKSPACE,
      CLOUD_AGENT,
      'group-channel',
      'msg-group',
      'See this',
      [],
      { title: 'Launch', participants: ['Research Bot'], addressed: ['Research Bot'] },
      [{ name: 'notes.txt', artifactId: 'art-notes' }]
    )
    await agents.tick()
    expect(uploads).toHaveLength(1)
    expect(context.hook.received.at(-1)!.body.attachments).toEqual([{ name: 'notes.txt' }])

    const limit = 25 * 1024 * 1024
    const deliverFixture = (id: string) =>
      agents.deliver(
        CLOUD_WORKSPACE,
        CLOUD_AGENT,
        CHANNEL,
        id,
        'See this',
        [],
        [{ name: 'fixture.bin', reference: 'https://attachment.invalid/file' }]
      )
    let declaredReads = 0
    let declaredCancelled = false
    fixtureResponse = new Response(
      new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            declaredReads += 1
            controller.enqueue(new Uint8Array(1))
            controller.close()
          },
          cancel() {
            declaredCancelled = true
          },
        },
        { highWaterMark: 0 }
      ),
      { headers: { 'content-length': String(limit + 1) } }
    )
    deliverFixture('msg-declared-large')
    await agents.tick()
    expect(declaredReads).toBe(0)
    expect(declaredCancelled).toBe(true)
    expect(uploads).toHaveLength(1)
    expect(context.hook.received.at(-1)!.body.attachments).toEqual([{ name: 'fixture.bin' }])

    let reads = 0
    let cancelled = false
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const ack = Promise.withResolvers<void>()
    const chunk = new Uint8Array(1024 * 1024)
    const stream = new ReadableStream<Uint8Array>(
      {
        start(c) {
          controller = c
        },
        pull(c) {
          reads += 1
          if (reads <= limit / chunk.length + 1) c.enqueue(chunk)
        },
        cancel() {
          cancelled = true
          return ack.promise
        },
      },
      { highWaterMark: 0 }
    )
    fixtureResponse = new Response(stream, { headers: { 'content-length': '1' } })
    deliverFixture('msg-stream-large')
    const tick = agents.tick()
    try {
      expect(await Promise.race([tick.then(() => true), Bun.sleep(1000).then(() => false)])).toBe(
        true
      )
      expect(reads).toBe(limit / chunk.length + 1)
      expect(cancelled).toBe(true)
      expect(stream.locked).toBe(false)
      expect(uploads).toHaveLength(1)
      expect(context.hook.received.at(-1)!.body.attachments).toEqual([{ name: 'fixture.bin' }])
    } finally {
      ack.resolve()
      if (!cancelled) controller.close()
      await tick
    }

    fixtureResponse = new Response(new Uint8Array(limit))
    deliverFixture('msg-exact-limit')
    await agents.tick()
    expect(uploads).toHaveLength(2)
    expect((uploads.at(-1) as { contentBase64: string }).contentBase64.length).toBe(
      Math.ceil(limit / 3) * 4
    )
    expect(context.hook.received.at(-1)!.body.attachments).toEqual([
      {
        name: 'fixture.bin',
        sizeBytes: limit,
        url: `https://octy.ink/api/external-agent-files/${'u'.repeat(43)}`,
      },
    ])

    // Fetch supplies decoded bytes; a transport encoding's declared length is not the file size.
    fixtureResponse = new Response(new Uint8Array([1, 2, 3]), {
      headers: { 'content-length': String(limit + 1), 'content-encoding': 'gzip' },
    })
    deliverFixture('msg-decoded-length')
    await agents.tick()
    expect(uploads).toHaveLength(3)
    expect((uploads.at(-1) as { contentBase64: string }).contentBase64).toBe('AQID')
    expect(context.hook.received.at(-1)!.body.attachments[0]).toMatchObject({ sizeBytes: 3 })

    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    let once = false
    fixtureResponse = new Response(
      new ReadableStream<Uint8Array>(
        {
          async pull(source) {
            if (once) return
            once = true
            entered.resolve()
            await resume.promise
            source.enqueue(new Uint8Array([9, 8, 7]))
            source.close()
          },
        },
        { highWaterMark: 0 }
      )
    )
    const beforeUploads = uploads.length
    deliverFixture('msg-sharing-off-during-read')
    const pending = agents.tick()
    try {
      await entered.promise
      await agents.setFileSharing(CLOUD_WORKSPACE, CLOUD_AGENT, false)
      expect(agents.fileSharing(CLOUD_WORKSPACE, CLOUD_AGENT)).toBe(false)
    } finally {
      resume.resolve()
      await pending
    }
    expect(uploads).toHaveLength(beforeUploads)
    expect(context.hook.received.at(-1)!.body.attachments).toEqual([{ name: 'fixture.bin' }])

    // An upload already started while sharing was on cannot be unsent, but its new URL must
    // never be handed to the agent after the person turns sharing off.
    await agents.setFileSharing(CLOUD_WORKSPACE, CLOUD_AGENT, true)
    fixtureResponse = new Response(new Uint8Array([6, 5, 4]))
    const uploading = Promise.withResolvers<void>()
    const uploaded = Promise.withResolvers<void>()
    holdUpload = async () => {
      uploading.resolve()
      await uploaded.promise
    }
    deliverFixture('msg-sharing-off-during-upload')
    const pendingUpload = agents.tick()
    try {
      await uploading.promise
      expect(uploads).toHaveLength(beforeUploads + 1)
      await agents.setFileSharing(CLOUD_WORKSPACE, CLOUD_AGENT, false)
      expect(agents.fileSharing(CLOUD_WORKSPACE, CLOUD_AGENT)).toBe(false)
    } finally {
      uploaded.resolve()
      await pendingUpload
      holdUpload = undefined
    }
    expect(context.hook.received.at(-1)!.body.attachments).toEqual([{ name: 'fixture.bin' }])
    expect(context.hook.received.at(-1)!.body.howToReply).not.toContain('Download each url')
    expect(context.hook.received.at(-1)!.body.howToReply).toContain(
      'The attachments listed in this message have no download links'
    )
  })

  test('turning sharing off ends the download links already given out, once Adea is reached', async () => {
    const context = setup()
    const FILES = `/api/v1/account/external-agents/${CONNECTION}/files`
    /** Links Adea still serves: ended by a DELETE, never by this machine alone. */
    const live = new Set<string>()
    let made = 0
    let reachable = true
    let holdUpload: (() => Promise<void>) | undefined
    const cloud: ExternalAgentCloud = async (method, path, body) => {
      if (path === FILES) {
        if (!reachable) throw new Error('offline')
        if (method === 'DELETE') {
          const ended = live.size
          live.clear()
          return { status: 200, body: { ended } }
        }
        await holdUpload?.()
        const url = `https://octy.ink/api/external-agent-files/${String((made += 1)).padStart(43, 'u')}`
        live.add(url)
        return { status: 201, body: { url } }
      }
      if (path === `/api/v1/workspaces/${CLOUD_WORKSPACE}/external-agent-bindings`)
        return { status: 201, body: { agent: { id: CLOUD_AGENT } } }
      if (path.startsWith(`/api/v1/workspaces/${CLOUD_WORKSPACE}/`))
        return { status: 200, body: { agent: { id: CLOUD_AGENT } } }
      return context.relayCloud(method, path, body)
    }
    const store = openLocalAgentStore(':memory:')
    const keys = new Map<string, string>()
    const resultIndexPath = join(context.dir, 'octy-result-files.json')
    let clock = Date.now()
    const open = () =>
      createSignedInExternalAgents({
        tables: store.signedIn,
        cloud: () => cloud,
        resultIndexPath,
        secrets: {
          get: (key) => keys.get(key),
          set: (key, value) => void keys.set(key, value),
          delete: (key) => void keys.delete(key),
        },
        now: () => new Date(clock),
      })
    let agents = open()
    stops.push(() => {
      agents.stop()
      store.close()
    })
    const file = join(context.dir, 'notes.txt')
    writeFileSync(file, 'hello')
    rememberOctyResultFile(resultIndexPath, 'art-notes', file)
    await agents.connect(CLOUD_WORKSPACE, { provider: 'grok_bot', label: 'Research Bot' })
    await agents.saveWebhook(CLOUD_WORKSPACE, CLOUD_AGENT, {
      url: 'https://grok.test/routines/abc/webhook',
      key: 'routine-key',
    })
    await agents.tick()
    await context.answer(context.hook.received.at(-1)!.body.claim, 'pong', 'reply-ping')
    await agents.tick()
    let messages = 0
    const send = () => {
      agents.deliver(
        CLOUD_WORKSPACE,
        CLOUD_AGENT,
        CHANNEL,
        `msg-link-${(messages += 1)}`,
        'See this',
        [],
        [{ name: 'notes.txt', artifactId: 'art-notes' }]
      )
      return agents.tick()
    }
    const sentUrl = () => context.hook.received.at(-1)!.body.attachments[0].url
    const share = (enabled: boolean) => agents.setFileSharing(CLOUD_WORKSPACE, CLOUD_AGENT, enabled)

    // Off ends what went out, before the switch answers.
    await send()
    expect(live).toContain(sentUrl())
    await share(false)
    expect(live.size).toBe(0)

    // Out of reach, the switch is still off, and a later pass ends the link.
    await share(true)
    await send()
    reachable = false
    expect(await share(false)).toBe(false)
    expect(live.size).toBe(1)
    // Turned on again meanwhile: nothing new goes out before the old link ended.
    await share(true)
    await send()
    expect(sentUrl()).toBeUndefined()
    await share(false)
    reachable = true
    await agents.tick()
    expect(live.size).toBe(0)

    // An upload under way when it was turned off is stored after the rest ended: ended too.
    await share(true)
    const uploading = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    holdUpload = async () => {
      uploading.resolve()
      await resume.promise
    }
    const pending = send()
    await uploading.promise
    await share(false)
    resume.resolve()
    await pending
    holdUpload = undefined
    expect(sentUrl()).toBeUndefined()
    expect(live.size).toBe(0)

    // Quit before Adea was reached: the next run ends it.
    await share(true)
    await send()
    expect(live.size).toBe(1)
    reachable = false
    await share(false)
    agents.stop()
    reachable = true
    agents = open()
    agents.start(60 * 60_000)
    await agents.tick()
    expect(live.size).toBe(0)

    // Links end by themselves after 15 minutes, so an Adea out of reach is not asked for ever.
    await share(true)
    await send()
    reachable = false
    await share(false)
    clock += 15 * 60_000
    await agents.tick()
    reachable = true
    await agents.tick()
    expect(live.size).toBe(1)
  })

  test('a dot receives only a correctly signed metadata-only event when sharing turns off during subscription lookup', async () => {
    const context = setup()
    let uploads = 0
    let holdSubscription: (() => Promise<void>) | undefined
    const cloud: ExternalAgentCloud = async (method, path, body) => {
      if (method === 'POST' && path === `/api/v1/account/external-agents/${CONNECTION}/files`) {
        uploads += 1
        return {
          status: 201,
          body: { url: `https://octy.ink/api/external-agent-files/${'u'.repeat(43)}` },
        }
      }
      if (
        method === 'GET' &&
        path === `/api/v1/account/external-agents/${CONNECTION}/subscriptions` &&
        uploads
      ) {
        await holdSubscription?.()
      }
      if (path === `/api/v1/workspaces/${CLOUD_WORKSPACE}/external-agent-bindings`)
        return { status: 201, body: { agent: { id: CLOUD_AGENT } } }
      if (path.startsWith(`/api/v1/workspaces/${CLOUD_WORKSPACE}/`))
        return { status: 200, body: { agent: { id: CLOUD_AGENT } } }
      return context.relayCloud(method, path, body)
    }
    const store = openLocalAgentStore(':memory:')
    const keys = new Map<string, string>()
    const resultIndexPath = join(context.dir, 'octy-result-files.json')
    const agents = createSignedInExternalAgents({
      tables: store.signedIn,
      cloud: () => cloud,
      resultIndexPath,
      secrets: {
        get: (key) => keys.get(key),
        set: (key, value) => void keys.set(key, value),
        delete: (key) => void keys.delete(key),
      },
      fetchImpl: globalThis.fetch,
    })
    stops.push(() => {
      agents.stop()
      store.close()
    })
    await agents.connect(CLOUD_WORKSPACE, { provider: 'openai_dot', label: 'Research Dot' })
    const subscriptionId = await context.subscribe(DOT_CALLBACK, DOT_SECRET)
    await agents.tick()
    await context.answer(context.hook.dot.at(-1)!.body.data.claim, 'pong', 'reply-ping')
    await agents.tick()
    expect(agents.fileSharing(CLOUD_WORKSPACE, CLOUD_AGENT)).toBe(true)
    const file = join(context.dir, 'fixture.txt')
    writeFileSync(file, 'abc')
    rememberOctyResultFile(resultIndexPath, 'art-fixture', file)
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    holdSubscription = async () => {
      entered.resolve()
      await resume.promise
    }
    agents.deliver(
      CLOUD_WORKSPACE,
      CLOUD_AGENT,
      CHANNEL,
      'msg-dot-off',
      'See this',
      [],
      [{ name: 'fixture.txt', artifactId: 'art-fixture' }]
    )
    const pending = agents.tick()
    try {
      await entered.promise
      expect(uploads).toBe(1)
      await agents.setFileSharing(CLOUD_WORKSPACE, CLOUD_AGENT, false)
      expect(agents.fileSharing(CLOUD_WORKSPACE, CLOUD_AGENT)).toBe(false)
    } finally {
      resume.resolve()
      await pending
    }
    const sent = context.hook.dot.at(-1)!
    expect(sent.body.data.attachments).toEqual([{ name: 'fixture.txt', sizeBytes: 3 }])
    expect(sent.body.data.howToReply).not.toContain('Download each url')
    expect(sent.headers.get('x-mcp-subscription-id')).toBe(subscriptionId)
    expect(sent.headers.get('webhook-signature')).toBe(
      await standardWebhookSignature({
        secret: DOT_SECRET,
        id: sent.body.eventId,
        timestamp: Number(sent.headers.get('webhook-timestamp')),
        body: sent.raw,
      })
    )
  })
})

describe('linking an agent that is cut off', () => {
  const CLOUD_WORKSPACE = 'wrk_cloud'
  const CLOUD_AGENT = 'agt_bound'

  test('a link this machine cannot save leaves no agent, no key and no link at Adea', async () => {
    const context = setup()
    const agents = async () => (await context.call('GET', '/agents')).body.length
    const before = await agents()
    // The agent is written and its link is not, as on a disk that fills up in between.
    const db = new Database(localAgentStorePath(dirs.at(-1)!))
    db.exec(`CREATE TRIGGER full BEFORE INSERT ON external_agent_links
      BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END`)
    db.close()
    const created = await context.call('POST', '/external-agents', {
      provider: 'grok_bot',
      label: 'Research Bot',
    })
    expect(created.status).toBe(503)
    expect(await agents()).toBe(before)
    expect(context.relay.revoked).toBe(true)
  })

  test('a link the app stopped in the middle of is taken back at the next start', async () => {
    const { relay, cloud } = fakeRelay()
    const store = openLocalAgentStore(':memory:')
    const keys = new Map<string, string>()
    let binding: () => Promise<{ status: number; body: unknown }> = () => new Promise(() => {})
    const start = () => {
      const agents = createSignedInExternalAgents({
        tables: store.signedIn,
        cloud: () => async (method, path, body) =>
          path.startsWith('/api/v1/workspaces/') ? binding() : cloud(method, path, body),
        secrets: {
          get: (key) => keys.get(key),
          set: (key, value) => void keys.set(key, value),
          delete: (key) => void keys.delete(key),
        },
      })
      stops.push(() => agents.stop())
      return agents
    }
    stops.push(() => store.close())
    const input = { provider: 'grok_bot', label: 'Research Bot' } as const
    // Stopped while the workspace makes the agent: the answer never comes.
    const stopped = start()
    void stopped.connect(CLOUD_WORKSPACE, input)
    while (keys.size === 0) await new Promise((resolve) => setImmediate(resolve))
    // Still being made: its own passes leave it alone.
    await stopped.tick()
    expect(relay.revoked).toBe(false)

    const restarted = start()
    expect(restarted.list(CLOUD_WORKSPACE)).toEqual([])
    relay.down = true
    await restarted.tick()
    expect(relay.revoked).toBe(false)
    relay.down = false
    await restarted.tick()
    expect(relay.revoked).toBe(true)
    expect(keys.size).toBe(0)

    binding = async () => ({ status: 201, body: { agent: { id: CLOUD_AGENT } } })
    relay.revoked = false
    await restarted.connect(CLOUD_WORKSPACE, input)
    await restarted.tick()
    expect(relay.revoked).toBe(false)
    expect(restarted.list(CLOUD_WORKSPACE)).toHaveLength(1)
  })
})

describe('where a link keeps its keys', () => {
  const connect = async (
    externalAgentSecrets: ReturnType<typeof createMemoryKeychainPort>,
    provider: ExternalAgentProvider = 'grok_bot'
  ) => {
    const context = setup()
    const lines: string[] = []
    const local = createDeviceLocalAgent({
      dataDir: dirs[dirs.length - 1]!,
      storePath: ':memory:',
      credentialStore: context.credentialStore,
      externalAgentSecrets,
      host: () => undefined,
      roamTurns: standInEngine(),
      log: (line) => lines.push(line),
      externalAgentCloud: () => async (method, path, body) =>
        path.startsWith('/api/v1/workspaces/')
          ? { status: 201, body: { agent: { id: 'agt_bound' } } }
          : context.relayCloud(method, path, body),
    })
    const agents = local.signedInExternalAgents!
    stops.push(() => agents.stop())
    return {
      ...context,
      agents,
      lines,
      linked: agents.connect('wrk_cloud', { provider, label: 'Research Bot' }),
    }
  }

  test('links a Grok Bot and a dot with the macOS Keychain adapter', async () => {
    for (const provider of ['grok_bot', 'openai_dot'] as const) {
      const items = new Map<string, string>()
      const keychain = createSystemKeychainPort({
        service: 'com.adea.desktop.external-agents',
        runSecurity: (args) => {
          const account = args[args.indexOf('-a') + 1]!
          if (args[0] === 'add-generic-password') items.set(account, args.at(-1)!)
          return Buffer.from(`${items.get(account) ?? ''}\n`)
        },
      })
      const { agents, linked } = await connect(keychain, provider)
      expect((await linked).agentId).toBe('agt_bound')
      // Its reply key and its connection key; then the webhook.
      expect(items.size).toBe(2)
      if (provider !== 'grok_bot') continue
      await agents.saveWebhook('wrk_cloud', 'agt_bound', {
        url: 'https://code.grok.com/webhooks/routines/1',
        key: 'k'.repeat(64),
      })
      expect(items.size).toBe(3)
    }
  })

  test('links with a keyring that is read once at boot, and finds the key after a restart', async () => {
    const items = new Map<string, string>()
    const open = () =>
      createSecretsKeychainPort({
        secrets: {
          get: async ({ name }) => items.get(name) ?? null,
          set: async ({ name, value }) => void items.set(name, value),
          delete: async ({ name }) => items.delete(name),
        },
        accounts: EXTERNAL_AGENT_ACCOUNTS,
      })
    const port = await open()
    await (
      await connect(externalAgentKeysInItems(port))
    ).linked
    await port.flushed()
    const [account, key] = Object.entries(
      JSON.parse(items.get(EXTERNAL_AGENT_KEYS_ACCOUNT)!) as Record<string, string>
    )[0]!
    expect(externalAgentKeysInItems(await open()).get(account)).toBe(key)
  })

  test('a keyring that refuses the write after it was sent takes the link back too', async () => {
    const port = await createSecretsKeychainPort({
      secrets: {
        get: async () => null,
        set: async () => {
          throw new Error('Cannot create an item in a locked collection')
        },
      },
      accounts: EXTERNAL_AGENT_ACCOUNTS,
    })
    const { linked, relay, agents } = await connect(externalAgentKeysInItems(port))
    await expect(linked).rejects.toMatchObject({ code: 'credential_store_unavailable' })
    expect(relay.revoked).toBe(true)
    expect(agents.list('wrk_cloud')).toEqual([])
  })

  test('a store that refuses the key takes the link back and says why', async () => {
    const full = externalAgentKeysInItems(createMemoryKeychainPort(), 10)
    const { linked, relay, lines, agents } = await connect(full)
    await expect(linked).rejects.toMatchObject({ code: 'credential_store_unavailable' })
    expect(relay.revoked).toBe(true)
    expect(agents.list('wrk_cloud')).toEqual([])
    expect(lines.join('\n')).toContain('no room for another linked agent')
  })
})

describe('checking for replies in the background', () => {
  test('a message sent while the keyring is locked does not end the shell', async () => {
    const context = setup()
    const { agent } = await linkedGrok(context)
    const unhandled: unknown[] = []
    const note = (error: unknown) => unhandled.push(error)
    process.on('unhandledRejection', note)
    context.relay.keyringLocked = true
    expect((await context.call('POST', `/external-agents/${agent.id}/ping`)).status).toBe(200)
    await Bun.sleep(5)
    process.off('unhandledRejection', note)
    expect(unhandled).toEqual([])
  })

  test('a check that fails is reported once, does not end the shell, and is tried again', async () => {
    const lines: string[] = []
    let resolveThreeChecks = () => {}
    const threeChecks = new Promise<void>((resolve) => {
      resolveThreeChecks = resolve
    })
    let checks = 0
    const relay = createExternalAgentRelay({
      store: { openExternalDeliveries: () => [] } as never,
      // Without a keyring the sign-in cannot be read.
      cloud: () => {
        checks++
        if (checks >= 3) resolveThreeChecks()
        throw new Error('keyring unavailable')
      },
      secrets: { get: () => undefined, set: () => {}, delete: () => {} },
      workspaceId: () => WORKSPACE,
      createAgent: () => 'agent',
      messageText: async () => undefined,
      history: async () => [],
      appendReply: () => {},
      log: (line) => lines.push(line),
    })
    stops.push(() => relay.stop())
    relay.start(1)
    await threeChecks
    await Bun.sleep(5)
    expect(lines).toEqual(['external agent: checking failed: Error: keyring unavailable'])
  })
})

test('a damaged conversation store never stops the app from starting', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'local-agent-external-'))
  dirs.push(dir)
  const storePath = join(dir, 'local-agent', 'conversations.sqlite')
  mkdirSync(join(dir, 'local-agent'))
  writeFileSync(storePath, 'not a database')
  // The shell makes this while it starts; a throw here ended the process before its window loaded.
  const local = createDeviceLocalAgent({
    dataDir: dir,
    credentialStore: createInMemoryVaultKeyStore(),
    externalAgentSecrets: createMemoryKeychainPort(),
    host: () => undefined,
    roamTurns: standInEngine(),
    externalAgentCloud: () => undefined,
  })
  stops.push(() => local.externalAgents?.stop())
  const answer = await local.request({ method: 'GET', path: `${base}/agents` })
  expect(answer.status).toBe(200)
  // A new store opens in its place; the damaged one is kept beside it.
  const kept = readdirSync(join(dir, 'local-agent')).filter((name) => /\.corrupt-\d+$/.test(name))
  expect(kept).toHaveLength(1)
  expect(readFileSync(join(dir, 'local-agent', kept[0]!), 'utf8')).toBe('not a database')
})
