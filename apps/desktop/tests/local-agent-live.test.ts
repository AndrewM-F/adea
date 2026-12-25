// A durable lead turn on the real Pi host bundle with no account: the only fake is the model
// provider, scripted on the host's own fetch. Gated: it runs only when ADEA_PI_HOST_BUNDLE names a
// pi-host bundle built from a Control Plane that composes the production lead and the Octy v2 lead profile (workspace-v9.1.1
// or later), because the bundle is not part of this repository.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  generateContentKey,
  importContentKey,
  wrapContentKey,
} from '@adea-ai/runtime-gateway-protocol/content-key'

import { signLocalKeyring } from '../shell/src/local-agent/host-session'
import { createLocalAgent } from '../shell/src/local-agent/service'
import { openLocalAgentStore } from '../shell/src/local-agent/store'
import { type PiHostState, startPiHost } from '../shell/src/pi-device/host'
import { derivePiDeviceIdentity } from '../shell/src/pi-device/identity'
import { deriveLocalPiDevicePairing } from '../shell/src/pi-device/local-pairing'
import { type ChatProvider, startChatProviders } from './support/chat-provider-servers'
import {
  CHILD_CONCLUSION,
  LEAD_ANSWER,
  fakeModelProviderSource,
} from './support/fake-model-provider'

const bundle = process.env.ADEA_PI_HOST_BUNDLE
const live = bundle ? describe : describe.skip
// A child's own thread (its run read over the relay, and replies to it) needs a host that serves
// `pi-durable.lead.child-message` (Control Plane !54); an older bundle skips those checks.
const childThread =
  bundle && readFileSync(bundle, 'utf8').includes('pi-durable.lead.child-message')
    ? test
    : test.skip

const API_KEY = 'sk-live-test-key'
const PORT = 3293
const READINESS_REASON = new Set([
  'PI_HOST_DATA_DIRECTORY_NOT_PRIVATE',
  'PI_HOST_OWNER_RECORD_MALFORMED',
  'PI_HOST_PORT_IN_USE',
  'PI_HOST_STORE_HELD',
  'PI_HOST_STORE_INSPECTION_UNAVAILABLE',
])

type ReadinessExit = { attempt: number; code?: number; reason?: string }

function readinessReason(reason: string | undefined): string {
  const code = reason?.split(':', 1)[0] ?? ''
  return READINESS_REASON.has(code) ? code : reason ? 'unrecognized' : 'none'
}

function readinessSummary(
  states: readonly PiHostState[],
  reason: string | undefined,
  exits: readonly ReadinessExit[] = []
): string {
  const history = exits.slice(-4).map(({ attempt, code, reason: exitReason }) => {
    const status =
      typeof code === 'number' && Number.isSafeInteger(code) && code >= 0 && code <= 255
        ? code
        : 'unknown'
    return `${attempt}:${status}/${readinessReason(exitReason)}`
  })
  return `states=${states.join(' → ') || 'none'}; reason=${readinessReason(reason)}${history.length ? `; exits=${history.join(', ')}` : ''}`
}

test('Pi host readiness summary does not include raw diagnostic detail', () => {
  expect(
    readinessSummary(['running', 'store_held'], 'PI_HOST_STORE_HELD: fixture-private-marker')
  ).toBe('states=running → store_held; reason=PI_HOST_STORE_HELD')
  expect(readinessSummary([], 'fixture-private-marker')).toBe('states=none; reason=unrecognized')
  expect(
    readinessSummary([], undefined, [
      { attempt: 1, code: 0 },
      { attempt: 2, code: 7 },
      { attempt: 3, code: 143, reason: 'PI_HOST_STORE_HELD: fixture-private-marker' },
      { attempt: 4, code: Number.NaN, reason: 'fixture-private-marker' },
      { attempt: 5, code: 42 },
    ])
  ).toBe(
    'states=none; reason=none; exits=2:7/none, 3:143/PI_HOST_STORE_HELD, 4:unknown/unrecognized, 5:42/none'
  )
})

function telegramFixture() {
  const textUpdates: { update_id: number; message: object }[] = []
  const replies: number[] = []
  const replyAttempts: number[] = []
  let acknowledgedOffset = 0
  let lostReplyResponse: number | undefined
  const token = ['123456789', 'x'.repeat(35)].join(':')
  const keys = new Map<string, string>()
  return {
    token,
    replies,
    replyAttempts,
    get acknowledgedOffset() {
      return acknowledgedOffset
    },
    loseReplyResponse(messageId: number) {
      lostReplyResponse = messageId
    },
    secrets: {
      get: (id: string) => keys.get(id),
      set: (id: string, value: string) => {
        keys.set(id, value)
      },
      delete: (id: string) => {
        keys.delete(id)
      },
    },
    send(
      updateId: number,
      messageId: number,
      senderId: number,
      text: string,
      type = 'private',
      date = Math.floor(Date.now() / 1000)
    ) {
      textUpdates.push({
        update_id: updateId,
        message: {
          message_id: messageId,
          date,
          text,
          from: { id: senderId, is_bot: false },
          chat: { id: senderId, type },
        },
      })
    },
    fetchImpl: (async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input)
      if (url.origin !== 'https://api.telegram.org') return fetch(input, init)
      const method = url.pathname.split('/').at(-1)
      if (method === 'getMe')
        return Response.json({
          ok: true,
          result: {
            id: 123456789,
            username: 'adea_fixture_bot',
            is_bot: true,
            can_join_groups: false,
          },
        })
      if (method === 'getWebhookInfo') return Response.json({ ok: true, result: { url: '' } })
      if (method === 'getUpdates') {
        await Bun.sleep(25)
        const { offset = 0 } = JSON.parse(String(init?.body))
        acknowledgedOffset = Math.max(acknowledgedOffset, offset)
        return Response.json({
          ok: true,
          result: textUpdates.filter((update) => update.update_id >= offset),
        })
      }
      if (method === 'sendMessage') {
        const body = JSON.parse(String(init?.body))
        expect(body.chat_id).toBe(77)
        expect(body.text).toContain(LEAD_ANSWER)
        const id: number = body.reply_parameters.message_id
        replyAttempts.push(id)
        if (id === lostReplyResponse) {
          lostReplyResponse = undefined
          throw new Error('Telegram response lost after sending')
        }
        replies.push(id)
        return Response.json({
          ok: true,
          result: {
            message_id: 500 + replies.length,
            chat: { id: 77 },
            reply_to_message: { message_id: id },
          },
        })
      }
      throw new Error('Unexpected Telegram operation')
    }) as typeof fetch,
  }
}

live('a durable lead turn on the real Pi host, with no account', () => {
  let dir = ''
  let stop = () => {}
  let agent: ReturnType<typeof createLocalAgent>
  let workspace = ''
  let channelId = ''
  const telegram = telegramFixture()
  let simulateOffline = false

  const request = async (method: string, path: string, body?: unknown, headers = {}) =>
    (await agent.request({ method, path, headers, ...(body === undefined ? {} : { body }) })) as {
      handled: true
      status: number
      body: any
    }
  const v1 = () => `/v1/workspaces/${workspace}`
  let delegated: { messageId: string; status: any } | undefined

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'local-agent-live-'))
    copyFileSync(bundle!, join(dir, 'pi-host.js'))
    writeFileSync(join(dir, 'fake.js'), fakeModelProviderSource(API_KEY))
    const wrapper = "import './fake.js'\nawait import('./pi-host.js')\n"
    writeFileSync(join(dir, 'wrapper.js'), wrapper)
    const seed = randomBytes(32)
    const identity = derivePiDeviceIdentity(seed)
    const pairing = deriveLocalPiDevicePairing(seed, identity)
    const states: PiHostState[] = []
    const exits: ReadinessExit[] = []
    let attempt = 0
    const host: ReturnType<typeof startPiHost> = startPiHost({
      bundle: {
        path: join(dir, 'wrapper.js'),
        sha256: createHash('sha256').update(wrapper).digest('hex'),
      },
      dataDir: join(dir, 'data'),
      keyringHeadFile: join(dir, 'desktop-keyring-head.json'),
      port: PORT,
      pairing,
      identity,
      onState: (state) => {
        if (states.at(-1) === state) return
        if (states.length === 8) states.shift()
        states.push(state)
        if (state === 'running') attempt += 1
        if (state === 'exited') {
          if (exits.length === 4) exits.shift()
          exits.push({ attempt, code: host.lastExitCode?.(), reason: host.notReadyReason?.() })
        }
      },
    })
    stop = () => host.stop()
    for (let tries = 0; tries < 80 && !host.ready(); tries += 1)
      await new Promise((resolve) => setTimeout(resolve, 500))
    if (!host.ready())
      throw new Error(
        `Pi host did not become ready: ${readinessSummary(states, host.notReadyReason?.(), exits)}`
      )
    workspace = randomUUID()
    const running = {
      workspaceId: workspace,
      hostOrigin: `http://127.0.0.1:${PORT}`,
      pairing,
      identity,
      ready: () => !simulateOffline && host.ready(),
      recheck: () => host.recheck(),
    }
    agent = createLocalAgent({
      store: openLocalAgentStore(':memory:'),
      scope: () => ({ identity, pairing }),
      host: () => running,
      keyHost: () => running,
      messagingSecrets: telegram.secrets,
      authorizeMessaging: (id) => id === workspace,
      fetchImpl: telegram.fetchImpl,
    })
  }, 60_000)

  afterAll(() => {
    agent?.messaging?.close()
    stop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  async function runTurn(
    prompt: string,
    onTick?: (status: any, messageId: string) => Promise<void>
  ) {
    const messageId = randomUUID()
    const bodySealed = await agent.content.seal(messageId, 'prompt', prompt)
    const posted = await request(
      'POST',
      `${v1()}/channels/${channelId}/messages`,
      { messageId, bodySealed, leadTurn: true },
      { 'idempotency-key': `post-${messageId}` }
    )
    expect(posted.status).toBe(201)
    let status = ((await agent.invoke('turns', 'prepare', [messageId])) as any).leadTurn
    expect(JSON.stringify(status)).toContain('prepared')
    status = ((await agent.invoke('turns', 'start', [messageId, status])) as any).leadTurn
    for (let tries = 0; tries < 60 && !['completed', 'failed'].includes(status.state); tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 500))
      status = ((await agent.invoke('turns', 'status', [messageId, status])) as any).leadTurn
      await onTick?.(status, messageId)
    }
    return { messageId, status }
  }

  test('a provider key, a connection and a default model need no account', async () => {
    const created = await request('POST', `/workspaces/${workspace}/provider-keys`, {
      provider: 'openai',
      idempotencyKey: 'live-key-create-0001',
      secret: API_KEY,
    })
    expect(created.status).toBe(201)
    expect(JSON.stringify(created.body)).not.toContain(API_KEY)
    const listed = await request('GET', `/workspaces/${workspace}/provider-keys`)
    expect(listed.body).toMatchObject({ canManage: true })
    const credential = created.body.connection
    const models = (method: string, ...args: unknown[]) =>
      agent.invoke('models', method, [workspace, ...args]) as Promise<any>
    const connection = (
      await models('createModelConnection', {
        credentialRef: credential.credentialId,
        credentialRevision: credential.revision,
        idempotencyKey: 'live-conn-create-0001',
      })
    ).connection
    const choice = { connectionRef: connection.connectionRef, providerModel: 'gpt-5' }
    const defaults = await models('setWorkspaceModelDefaults', {
      expectedRevision: 0,
      lead: choice,
      child: choice,
      direct: choice,
      idempotencyKey: 'live-defaults-0001',
    })
    expect(defaults.defaults.lead).toEqual(choice)
    const lead = (await request('POST', `${v1()}/agents/lead`, {})).body.lead
    channelId = (
      await request(
        'POST',
        `${v1()}/channels`,
        { kind: 'direct_agent', agentId: lead.id },
        { 'idempotency-key': 'live-channel' }
      )
    ).body.channel.id
  }, 60_000)

  test('a turn completes and its sealed answer opens in the conversation', async () => {
    const { status } = await runTurn('hello octy')
    expect(status.state).toBe('completed')
    const listed = await request('GET', `${v1()}/channels/${channelId}/messages?limit=20`)
    const answer = listed.body.messages.find((message: any) => message.sender.kind === 'agent')
    expect(await agent.content.open(answer.bodySealed)).toContain(LEAD_ANSWER)
  }, 60_000)

  test('a paired private messaging account reaches its named agent in order and revokes cleanly', async () => {
    const named = (await request('POST', `${v1()}/agents`, { name: 'Channel Agent' })).body.agent
    const path = `${v1()}/messaging-connections/${named.id}`
    const connected = await request('POST', path, { provider: 'telegram', token: telegram.token })
    if (!(await request('GET', path)).body.telegramAvailable) {
      expect(connected.status).toBe(409)
      expect(connected.body).toEqual({ code: 'messaging_host_unsupported' })
      return
    }
    expect(connected.status).toBe(201)
    const id = connected.body.id
    const code = new URL(connected.body.link).searchParams.get('start')
    const lead = (await request('GET', `${v1()}/agents/lead`)).body.lead
    expect(await request('DELETE', `${v1()}/messaging-connections/${lead.id}/${id}`)).toMatchObject(
      {
        status: 409,
        body: { code: 'binding_not_found' },
      }
    )
    expect(await request('POST', path, { message: { from: { id: 77 } } })).toMatchObject({
      status: 409,
      body: { code: 'unsupported_provider' },
    })
    telegram.send(1, 1, 77, `/start ${code}`)
    telegram.send(2, 90, 88, 'Wrong account')
    telegram.send(3, 90, 77, 'Wrong chat', 'group')
    telegram.send(4, 2, 77, 'Expired', 'private', Math.floor(Date.now() / 1000) - 3601)
    telegram.send(5, 3, 77, 'First private message')
    telegram.send(6, 3, 77, 'Duplicate private message')
    telegram.send(7, 1, 77, 'Late private message')
    telegram.send(8, 4, 77, 'Second private message')
    const deadline = Date.now() + 30_000
    while (telegram.replies.length < 2 && Date.now() < deadline) await Bun.sleep(100)
    expect(telegram.replies).toEqual([3, 4])
    expect((await request('GET', path)).body).toMatchObject({
      bindings: [{ activity: 'ready', paired: true, provedAt: expect.any(Number) }],
    })
    try {
      simulateOffline = true
      telegram.send(9, 5, 77, 'Accepted when the same host returns')
      const offlineDeadline = Date.now() + 10_000
      let activity: string | undefined
      while (activity !== 'offline' && Date.now() < offlineDeadline) {
        activity = (await request('GET', path)).body.bindings[0]?.activity
        if (activity !== 'offline') await Bun.sleep(50)
      }
      expect(activity).toBe('offline')
      expect(telegram.replies).toEqual([3, 4])
    } finally {
      simulateOffline = false
    }
    const onlineDeadline = Date.now() + 15_000
    while (telegram.replies.length < 3 && Date.now() < onlineDeadline) await Bun.sleep(100)
    expect(telegram.replies).toEqual([3, 4, 5])

    const waitUntil = async (condition: () => boolean | Promise<boolean>) => {
      const waitDeadline = Date.now() + 10_000
      while (!(await condition()) && Date.now() < waitDeadline) await Bun.sleep(50)
      expect(await condition()).toBe(true)
    }
    telegram.loseReplyResponse(6)
    telegram.send(10, 6, 77, 'Reply whose Telegram response is lost')
    await waitUntil(
      async () => (await request('GET', path)).body.bindings[0]?.activity === 'delivery_uncertain'
    )

    expect((await request('PATCH', `${path}/${id}`, { read: true, post: false })).status).toBe(204)
    telegram.send(11, 7, 77, 'Posting is paused')
    await waitUntil(() => telegram.acknowledgedOffset > 11)
    expect(telegram.replyAttempts).toEqual([3, 4, 5, 6])

    expect((await request('PATCH', `${path}/${id}`, { read: true, post: true })).status).toBe(204)
    telegram.send(12, 8, 77, 'Posting is enabled again')
    await waitUntil(() => telegram.replies.includes(8))
    expect(telegram.replyAttempts).toEqual([3, 4, 5, 6, 8])
    expect(telegram.replies).toEqual([3, 4, 5, 8])
    expect((await request('DELETE', `${path}/${id}`)).status).toBe(204)
    expect((await request('GET', path)).body.bindings).toEqual([])
    expect(telegram.secrets.get(id)).toBeUndefined()
  }, 60_000)

  test('a question the lead asks is answered from the Agent view and the turn resumes', async () => {
    let answered = false
    const { status } = await runTurn('please ask me which island', async (current, messageId) => {
      if (current.state !== 'awaiting_input' || answered) return
      const page = (await agent.invoke('events', 'leadTurnEvents', [
        { dispatchId: current.dispatchId, messageId, afterSeq: 0, waitMs: 0 },
      ])) as any
      const asked = page.events.find((event: any) => event.kind === 'question.requested')
      if (!asked) return
      await agent.invoke('events', 'answerQuestion', [
        {
          dispatchId: current.dispatchId,
          messageId,
          requestId: asked.payload.requestId,
          answers: [{ questionId: 'island', optionIds: ['vieques'] }],
        },
      ])
      answered = true
    })
    expect(answered).toBe(true)
    expect(status.state).toBe('completed')
  }, 90_000)
  test('a child the lead delegates to runs on this machine and its conclusion joins the conversation', async () => {
    const { messageId, status } = await runTurn('please delegate the ferry research')
    expect(status.state).toBe('completed')
    delegated = { messageId, status }
    const conclusions = async () => {
      const listed = await request('GET', `${v1()}/channels/${channelId}/messages?limit=50`)
      const opened = await Promise.all(
        listed.body.messages
          .filter((message: any) => message.sender.kind === 'agent' && message.bodySealed)
          .map((message: any) => agent.content.open(message.bodySealed))
      )
      return opened.filter((text) => String(text).includes(CHILD_CONCLUSION))
    }
    // Observing the turn's children (the Child jobs panel's read) delivers a finished child.
    for (let tries = 0; tries < 20 && (await conclusions()).length === 0; tries += 1) {
      await agent.invoke('turns', 'children', [messageId, status, {}])
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
    expect(await conclusions()).toHaveLength(1)
  }, 90_000)

  childThread(
    "a child's own run opens in its thread, and a finished child takes no reply",
    async () => {
      const { messageId, status } = delegated!
      const read = (await agent.invoke('turns', 'children', [messageId, status, {}])) as any
      const child = read.childObservations.children[0]
      expect(child.runtimeSessionId).toMatch(/^ses_/)
      // The child's page is sealed under the lead turn's prompt message and opened here.
      const page = (await agent.invoke('events', 'sessionEvents', [
        { runtimeSessionId: child.runtimeSessionId, messageId, afterSeq: 0, waitMs: 0 },
      ])) as any
      expect(page.events.length).toBeGreaterThan(0)
      expect(JSON.stringify(page.events)).toContain(CHILD_CONCLUSION)
      // The child has finished, so a reply is refused rather than starting a run.
      const reply = agent.invoke('events', 'messageChild', [
        {
          dispatchId: status.dispatchId,
          delegationId: child.delegationId,
          messageId,
          requestId: `pi-child-message:${randomBytes(16).toString('hex')}`,
          text: 'Also check the evening ferry.',
        },
      ])
      await expect(reply).rejects.toThrow('PI_CHILD_NOT_RUNNING')
    },
    60_000
  )
})

// adea#493: a host paired for a signed-in workspace serves another Control Plane workspace, as
// another principal, under a content key a manager made (never derived from this device).
live('a chat-app turn for a signed-in workspace on the real Pi host', () => {
  const HOSTED = '0b0e7c5a-6f0e-4a55-8f5e-2f1f5f7c1a11'
  const AGENT = 'agent-hosted'
  let dir = ''
  let stop = () => {}
  let agent: ReturnType<typeof createLocalAgent>
  let session: string | undefined = 'session-1'
  const telegram = telegramFixture()
  const asked: string[] = []

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'local-agent-live-hosted-'))
    copyFileSync(bundle!, join(dir, 'pi-host.js'))
    writeFileSync(join(dir, 'fake.js'), fakeModelProviderSource(API_KEY))
    const wrapper = "import './fake.js'\nawait import('./pi-host.js')\n"
    writeFileSync(join(dir, 'wrapper.js'), wrapper)
    const seeded = () => {
      const seed = randomBytes(32)
      const identity = derivePiDeviceIdentity(seed)
      return { identity, pairing: deriveLocalPiDevicePairing(seed, identity) }
    }
    const device = seeded()
    const { identity, pairing } = seeded()
    const { keyring, primary } = await signLocalKeyring({ identity, pairing })
    const contentKey = await generateContentKey(2)
    const kept = await importContentKey(2, contentKey.raw)
    const wrapsFile = join(dir, 'wraps.json')
    const wrap = await wrapContentKey({
      contentKey,
      keyring,
      recipientKeyId: primary.keyId,
      signer: primary,
      now: new Date(),
    })
    writeFileSync(wrapsFile, JSON.stringify({ wraps: [wrap] }), { mode: 0o600 })
    const host = startPiHost({
      bundle: {
        path: join(dir, 'wrapper.js'),
        sha256: createHash('sha256').update(wrapper).digest('hex'),
      },
      dataDir: join(dir, 'data'),
      keyringHeadFile: join(dir, 'desktop-keyring-head.json'),
      contentKeyWrapsFile: wrapsFile,
      port: PORT + 1,
      pairing,
      identity,
    })
    stop = () => host.stop()
    for (let tries = 0; tries < 80 && !host.ready(); tries += 1) await Bun.sleep(500)
    if (!host.ready()) throw new Error('Pi host did not become ready')
    const running = {
      workspaceId: HOSTED,
      hostOrigin: `http://127.0.0.1:${PORT + 1}`,
      pairing,
      identity,
      ready: () => host.ready(),
      recheck: () => host.recheck(),
      signedIn: { sessionId: 'session-1', contentKeys: async () => [kept] },
    }
    agent = createLocalAgent({
      store: openLocalAgentStore(':memory:'),
      scope: () => device,
      host: () => running,
      keyHost: () => running,
      messagingSecrets: telegram.secrets,
      signedInMessaging: () =>
        session === undefined ? undefined : { workspaceId: HOSTED, sessionId: session },
      authorizeMessaging: (id) => id === HOSTED,
      externalAgents: {
        cloud: () => async (method, path) => {
          asked.push(`${method} ${path}`)
          return {
            status: 200,
            body: [{ id: AGENT, name: 'Channel Agent', lifecycleState: 'active' }],
          }
        },
        secrets: { get: () => undefined, set: () => {}, delete: () => {} },
      },
      fetchImpl: telegram.fetchImpl,
    })
    agent.messaging!.start()
  }, 60_000)

  afterAll(() => {
    agent?.messaging?.close()
    stop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  test('answers once through the chosen agent, and signing out stops it', async () => {
    const request = async (method: string, path: string, body?: unknown) =>
      (await agent.request({ method, path, ...(body === undefined ? {} : { body }) })) as {
        status: number
        body: any
      }
    const key = await request('POST', `/workspaces/${HOSTED}/provider-keys`, {
      provider: 'openai',
      idempotencyKey: 'live-hosted-key-0001',
      secret: API_KEY,
    })
    expect(key.status).toBe(201)
    const models = (method: string, input: unknown) =>
      agent.invoke('models', method, [HOSTED, input]) as Promise<any>
    const { connection } = await models('createModelConnection', {
      credentialRef: key.body.connection.credentialId,
      credentialRevision: key.body.connection.revision,
      idempotencyKey: 'live-hosted-conn-0001',
    })
    const choice = { connectionRef: connection.connectionRef, providerModel: 'gpt-5' }
    await models('setWorkspaceModelDefaults', {
      expectedRevision: 0,
      lead: choice,
      child: choice,
      direct: choice,
      idempotencyKey: 'live-hosted-defaults-0001',
    })

    const path = `/v1/workspaces/${HOSTED}/messaging-connections/${AGENT}`
    const connected = await request('POST', path, { provider: 'telegram', token: telegram.token })
    expect(connected.status).toBe(201)
    const code = new URL(connected.body.link).searchParams.get('start')
    telegram.send(1, 1, 77, `/start ${code}`)
    telegram.send(2, 2, 77, 'Hello from Telegram')
    telegram.send(3, 2, 77, 'Hello from Telegram')
    const deadline = Date.now() + 30_000
    while (telegram.replies.length < 1 && Date.now() < deadline) await Bun.sleep(100)
    await Bun.sleep(500)
    expect(telegram.replies).toEqual([2])
    expect((await request('GET', path)).body).toMatchObject({
      bindings: [{ activity: 'ready', paired: true }],
    })
    // Adea was asked which agents the workspace has, and told nothing else.
    expect(new Set(asked)).toEqual(new Set([`GET /api/v1/workspaces/${HOSTED}/agents`]))

    session = undefined
    agent.messaging!.refresh()
    telegram.send(4, 3, 77, 'After signing out')
    await Bun.sleep(1_000)
    expect(telegram.replyAttempts).toEqual([2])
    expect(telegram.acknowledgedOffset).toBeLessThanOrEqual(4)
  }, 60_000)
})

// adea#436 and adea#493: the three chat apps together, on this machine's own workspace and on a
// signed-in one. The gateway talks to a local server that speaks each provider's bot API over real
// HTTP and WebSockets, and every answer comes from a turn on the real Pi host.
for (const [index, kind] of (['this machine’s own', 'a signed-in'] as const).entries())
  live(`Telegram, Slack and Discord in ${kind} workspace on the real Pi host`, () => {
    const signedIn = kind === 'a signed-in'
    const workspace = signedIn ? '0b0e7c5a-6f0e-4a55-8f5e-2f1f5f7c1a22' : randomUUID()
    const PROVIDERS = ['telegram', 'slack', 'discord'] as const
    const port = PORT + 2 + index
    const vault = new Map<string, string>()
    const asked: string[] = []
    const ids = {} as Record<ChatProvider, string>
    const chat = startChatProviders()
    const RealWebSocket = globalThis.WebSocket
    let dir = ''
    let agentId = 'agent-hosted'
    let session: string | undefined = 'session-1'
    let host: ReturnType<typeof startPiHost> | undefined
    let agent: ReturnType<typeof createLocalAgent>
    let boot = async () => {}

    const request = async (method: string, path: string, body?: unknown) =>
      (await agent.request({ method, path, ...(body === undefined ? {} : { body }) })) as {
        status: number
        body: any
      }
    const connections = () => `/v1/workspaces/${workspace}/messaging-connections/${agentId}`
    const bindingOf = async (provider: ChatProvider) =>
      (await request('GET', connections())).body.bindings.find(
        (row: any) => row.provider === provider
      )
    const until = async (what: string, check: () => boolean | Promise<boolean>, ms = 60_000) => {
      const deadline = Date.now() + ms
      while (!(await check())) {
        if (Date.now() > deadline) throw new Error(`not reached: ${what}`)
        await Bun.sleep(50)
      }
    }
    /** The texts the model was given, one entry per request the host sent it. */
    const modelRequests = (): string[] =>
      existsSync(join(dir, 'requests.jsonl'))
        ? readFileSync(join(dir, 'requests.jsonl'), 'utf8').trim().split('\n')
        : []
    const down = async () => {
      agent.messaging!.close()
      host?.stop()
      await until('the Pi host stopped', () => !host?.ready())
    }

    beforeAll(async () => {
      dir = mkdtempSync(join(tmpdir(), 'local-agent-live-chat-'))
      copyFileSync(bundle!, join(dir, 'pi-host.js'))
      writeFileSync(join(dir, 'fake.js'), fakeModelProviderSource(API_KEY))
      // Records what the model is sent, so a test can see which turn read which messages.
      writeFileSync(
        join(dir, 'record.js'),
        `import { appendFileSync } from 'node:fs'
const answer = globalThis.fetch
globalThis.fetch = async (url, options) => {
  const request = new Request(url, options)
  if (new URL(request.url).pathname === '/v1/responses')
    appendFileSync(${JSON.stringify(join(dir, 'requests.jsonl'))}, JSON.stringify((await request.clone().json()).input) + '\\n')
  return answer(request)
}
`
      )
      const wrapper = "import './fake.js'\nimport './record.js'\nawait import('./pi-host.js')\n"
      writeFileSync(join(dir, 'wrapper.js'), wrapper)
      const seeded = () => {
        const seed = randomBytes(32)
        const identity = derivePiDeviceIdentity(seed)
        return { identity, pairing: deriveLocalPiDevicePairing(seed, identity) }
      }
      const device = seeded()
      const owner = signedIn ? seeded() : device
      const wrapsFile = join(dir, 'wraps.json')
      let contentKeys: Awaited<ReturnType<typeof importContentKey>>[] = []
      if (signedIn) {
        const { keyring, primary } = await signLocalKeyring(owner)
        const contentKey = await generateContentKey(2)
        contentKeys = [await importContentKey(2, contentKey.raw)]
        const wrap = await wrapContentKey({
          contentKey,
          keyring,
          recipientKeyId: primary.keyId,
          signer: primary,
          now: new Date(),
        })
        writeFileSync(wrapsFile, JSON.stringify({ wraps: [wrap] }), { mode: 0o600 })
      }
      globalThis.WebSocket = class extends RealWebSocket {
        constructor(url: string | URL) {
          super(chat.socketAddress(String(url)))
        }
      } as typeof WebSocket
      boot = async () => {
        const started = startPiHost({
          bundle: {
            path: join(dir, 'wrapper.js'),
            sha256: createHash('sha256').update(wrapper).digest('hex'),
          },
          dataDir: join(dir, 'data'),
          keyringHeadFile: join(dir, 'desktop-keyring-head.json'),
          ...(signedIn ? { contentKeyWrapsFile: wrapsFile } : {}),
          port,
          ...owner,
        })
        host = started
        await until('the Pi host is ready', () => started.ready(), 40_000)
        const running = {
          workspaceId: workspace,
          hostOrigin: `http://127.0.0.1:${port}`,
          ...owner,
          ready: () => started.ready(),
          recheck: () => started.recheck(),
          ...(signedIn
            ? { signedIn: { sessionId: 'session-1', contentKeys: async () => contentKeys } }
            : {}),
        }
        agent = createLocalAgent({
          store: openLocalAgentStore(join(dir, 'agent.sqlite')),
          scope: () => device,
          host: () => running,
          keyHost: () => running,
          messagingSecrets: {
            get: (id) => vault.get(id),
            set: (id, value) => void vault.set(id, value),
            delete: (id) => void vault.delete(id),
          },
          authorizeMessaging: (id) => id === workspace,
          fetchImpl: chat.fetchImpl,
          ...(signedIn
            ? {
                signedInMessaging: () =>
                  session === undefined
                    ? undefined
                    : { workspaceId: workspace, sessionId: session },
                externalAgents: {
                  cloud: () => async (method: string, path: string, body?: unknown) => {
                    asked.push(`${method} ${path} ${JSON.stringify(body) ?? ''}`.trim())
                    return {
                      status: 200,
                      body: [{ id: agentId, name: 'Channel Agent', lifecycleState: 'active' }],
                    }
                  },
                  secrets: { get: () => undefined, set: () => {}, delete: () => {} },
                },
              }
            : {}),
        })
        agent.messaging!.start()
      }
      await boot()

      const key = await request('POST', `/workspaces/${workspace}/provider-keys`, {
        provider: 'openai',
        idempotencyKey: 'live-chat-key-0001',
        secret: API_KEY,
      })
      const models = (method: string, input: unknown) =>
        agent.invoke('models', method, [workspace, input]) as Promise<any>
      const { connection } = await models('createModelConnection', {
        credentialRef: key.body.connection.credentialId,
        credentialRevision: key.body.connection.revision,
        idempotencyKey: 'live-chat-conn-0001',
      })
      const choice = { connectionRef: connection.connectionRef, providerModel: 'gpt-5' }
      await models('setWorkspaceModelDefaults', {
        expectedRevision: 0,
        lead: choice,
        child: choice,
        direct: choice,
        idempotencyKey: 'live-chat-defaults-0001',
      })
      if (!signedIn)
        agentId = (
          await request('POST', `/v1/workspaces/${workspace}/agents`, { name: 'Channel Agent' })
        ).body.agent.id
    }, 90_000)

    afterAll(() => {
      globalThis.WebSocket = RealWebSocket
      agent?.messaging?.close()
      host?.stop()
      chat.stop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    })

    /** Sends one message through each provider and waits for exactly one answer to each. */
    async function roundTrip(
      label: string,
      providers: readonly ChatProvider[],
      send = (provider: ChatProvider) => chat.send(provider, `${label} on ${provider}`)
    ) {
      const before = Object.fromEntries(
        PROVIDERS.map((provider) => [provider, chat.replies[provider].length])
      )
      const sent = providers.map((provider) => [provider, send(provider)] as const)
      for (const [provider] of sent)
        await until(
          `${label}: ${provider} answers`,
          () => chat.replies[provider].length > before[provider]!
        )
      // Each message was delivered twice, so a second answer would come now.
      await Bun.sleep(1_000)
      for (const provider of PROVIDERS)
        expect(chat.replies[provider].length - before[provider]!).toBe(
          providers.includes(provider) ? 1 : 0
        )
      for (const [provider, message] of sent) {
        const reply = chat.replies[provider].at(-1)!
        expect(reply.text).toContain(LEAD_ANSWER)
        // Slack answers in the direct message itself unless the person wrote in a thread.
        expect(reply.to).toBe(provider === 'slack' ? null : message)
        expect(reply.conversation).toBe(
          { telegram: '77', slack: 'D1', discord: '200000000000000001' }[provider]
        )
        expect(await bindingOf(provider)).toMatchObject({ activity: 'ready', paired: true })
      }
    }

    test('each connects, pairs with one person, and is Ready only after its first answer', async () => {
      for (const provider of PROVIDERS) {
        const connected = await request('POST', connections(), {
          provider,
          ...chat.credentials[provider],
        })
        expect(connected.status).toBe(201)
        ids[provider] = connected.body.id
        await until(`${provider} is connected`, () => chat.connections[provider] > 0)
        // A message without the code pairs nobody.
        chat.send(provider, 'let me in', { from: 'stranger' })
        chat.send(
          provider,
          provider === 'telegram'
            ? `/start ${new URL(connected.body.link).searchParams.get('start')}`
            : connected.body.code
        )
        await until(`${provider} is paired`, async () => (await bindingOf(provider)).paired)
        expect(await bindingOf(provider)).toMatchObject({
          activity: 'waiting_for_reply',
          provedAt: null,
        })
      }
      expect(chat.replies).toEqual({ telegram: [], slack: [], discord: [] })
      await roundTrip('First message', PROVIDERS)
      for (const provider of PROVIDERS)
        expect((await bindingOf(provider)).provedAt).toEqual(expect.any(Number))
      expect(modelRequests()).toHaveLength(3)
    }, 120_000)

    test('a second message continues its own conversation and no other', async () => {
      await roundTrip('Second message', PROVIDERS)
      for (const provider of PROVIDERS) {
        const read = modelRequests().findLast((input) =>
          input.includes(`Second message on ${provider}`)
        )!
        expect(read).toContain(`First message on ${provider}`)
        for (const other of PROVIDERS.filter((name) => name !== provider))
          expect(read).not.toContain(`message on ${other}`)
      }
    }, 120_000)

    test('another person, a group and a server channel reach no agent', async () => {
      for (const provider of PROVIDERS) {
        chat.send(provider, 'Not your owner', { from: 'stranger' })
        chat.send(provider, 'Not a direct message', { elsewhere: true })
      }
      await roundTrip('After the strangers', PROVIDERS)
      expect(modelRequests().join('\n')).not.toMatch(/Not your owner|Not a direct message/)
    }, 120_000)

    test('a dropped connection comes back, and what was missed is answered once', async () => {
      const before = { ...chat.connections }
      await roundTrip('While disconnected', PROVIDERS, (provider) => {
        chat.drop(provider)
        const id = chat.send(provider, `While disconnected on ${provider}`, { missed: true })
        if (provider === 'telegram') setTimeout(() => chat.restore(), 500)
        return id
      })
      for (const provider of PROVIDERS)
        expect(chat.connections[provider]).toBeGreaterThan(before[provider])
    }, 120_000)

    test('after the computer was off, each missed message is answered once', async () => {
      await down()
      await roundTripAfterRestart()
    }, 180_000)

    async function roundTripAfterRestart() {
      const missed = Object.fromEntries(
        PROVIDERS.map((provider) => [
          provider,
          chat.send(provider, `While off on ${provider}`, { missed: true }),
        ])
      )
      const answered = structuredClone(chat.replies)
      await Bun.sleep(500)
      expect(chat.replies).toEqual(answered)
      await boot()
      for (const provider of PROVIDERS)
        await until(
          `${provider} answers after the restart`,
          () => chat.replies[provider].length > answered[provider].length
        )
      await Bun.sleep(1_000)
      for (const provider of PROVIDERS) {
        expect(chat.replies[provider]).toHaveLength(answered[provider].length + 1)
        if (provider !== 'slack') expect(chat.replies[provider].at(-1)!.to).toBe(missed[provider]!)
      }
    }

    test('each pauses and resumes on its own while the others answer', async () => {
      for (const paused of PROVIDERS) {
        const path = `${connections()}/${ids[paused]}`
        expect((await request('PATCH', path, { read: true, post: false })).status).toBe(204)
        await Bun.sleep(1_500)
        const quiet = `Said while ${paused} was paused`
        chat.send(paused, quiet)
        await roundTrip(
          `Beside a paused ${paused}`,
          PROVIDERS.filter((provider) => provider !== paused)
        )
        expect(await bindingOf(paused)).toMatchObject({ activity: 'paused' })
        expect(modelRequests().join('\n')).not.toContain(quiet)
        expect((await request('PATCH', path, { read: true, post: true })).status).toBe(204)
        await Bun.sleep(1_500)
        await roundTrip(`Resumed ${paused}`, [paused])
      }
    }, 240_000)

    if (signedIn)
      test('signing out stops all three, another account sees none, and signing in resumes', async () => {
        const answered = structuredClone(chat.replies)
        session = undefined
        agent.messaging!.refresh()
        await Bun.sleep(500)
        for (const provider of PROVIDERS)
          chat.send(provider, `Signed out on ${provider}`, { missed: true })
        await Bun.sleep(3_000)
        expect(chat.replies).toEqual(answered)
        // Another session this computer has not joined the workspace for.
        session = 'session-2'
        agent.messaging!.refresh()
        expect((await request('GET', connections())).body.bindings ?? []).toEqual([])
        await Bun.sleep(1_000)
        expect(chat.replies).toEqual(answered)
        session = 'session-1'
        agent.messaging!.refresh()
        for (const provider of PROVIDERS)
          await until(
            `${provider} answers after signing in again`,
            () => chat.replies[provider].length > answered[provider].length
          )
        await roundTrip('Signed in again', PROVIDERS)
      }, 180_000)

    test('each disconnects on its own, and no token was kept or sent anywhere else', async () => {
      const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) =>
        entry.isFile()
      )
      expect(files.length).toBeGreaterThan(3)
      for (const file of files) {
        const kept = readFileSync(join(file.parentPath, file.name))
        for (const secret of chat.secrets) expect(kept.includes(secret)).toBe(false)
      }
      // Adea was asked which agents the workspace has, and told nothing else.
      expect([...new Set(asked)]).toEqual(
        signedIn ? [`GET /api/v1/workspaces/${workspace}/agents`] : []
      )
      expect(chat.problems).toEqual([])

      const left = new Set<ChatProvider>(PROVIDERS)
      for (const provider of ['slack', 'telegram', 'discord'] as const) {
        expect((await request('DELETE', `${connections()}/${ids[provider]}`)).status).toBe(204)
        left.delete(provider)
        expect(vault.has(ids[provider])).toBe(false)
        expect(await bindingOf(provider)).toBeUndefined()
        await Bun.sleep(500)
        chat.send(provider, `After disconnecting ${provider}`)
        if (left.size) await roundTrip(`Without ${provider}`, [...left])
      }
      await Bun.sleep(1_000)
      expect(vault.size).toBe(0)
      expect(modelRequests().join('\n')).not.toContain('After disconnecting')
    }, 180_000)
  })
