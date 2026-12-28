// adea#493: chat connections of a signed-in workspace belong to one account there. They run on this
// computer, only while that account is signed in, and no other account sees or uses them. The bots
// are Telegram fakes that record which token polls; the Pi host is only named, never called.
import { afterEach, describe, expect, test } from 'bun:test'

import type { TelegramBinding } from '../shell/src/local-agent/messaging/contract'
import { createMessagingConnector } from '../shell/src/local-agent/messaging/connector'
import { createLocalAgent } from '../shell/src/local-agent/service'
import { openLocalAgentStore } from '../shell/src/local-agent/store'
import { derivePiDeviceIdentity } from '../shell/src/pi-device/identity'
import { deriveLocalPiDevicePairing } from '../shell/src/pi-device/local-pairing'
import { scriptedEngine } from './support/engine-stand-in'

const WORKSPACE = '0b0e7c5a-6f0e-4a55-8f5e-2f1f5f7c1a11'
const HOME = '7d8c1c52-1b0f-4d0c-9c54-0a3f1de3b222'
const AGENT = 'agent-hosted'
const tokenOf = (bot: number) => [String(bot), 'x'.repeat(35)].join(':')

const seeded = (fill: number) => {
  const seed = Buffer.alloc(32, fill)
  const identity = derivePiDeviceIdentity(seed)
  return { identity, pairing: deriveLocalPiDevicePairing(seed, identity) }
}
const device = seeded(7)
const alice = { ...seeded(8), sessionId: 'session-alice' }
const bob = { ...seeded(9), sessionId: 'session-bob' }
const ownerOf = (account: typeof alice) =>
  `signed-in:${account.pairing.relay.principalId}:${WORKSPACE}`

const until = async (check: () => boolean, ms = 3_000) => {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not reached')
    await Bun.sleep(5)
  }
}

const binding = (bot: number, owner: string, agentId: string): TelegramBinding => ({
  id: `binding-${bot}`,
  provider: 'telegram',
  workspaceId: owner,
  agentId,
  botId: bot,
  username: `bot_${bot}`,
  chatId: 77,
  senderId: 77,
  read: true,
  post: true,
  pairingDigest: null,
  createdAt: Date.now(),
  lastMessageId: 0,
  provedAt: null,
})

/** Bots that never have a message; `polling` holds the bots asked for one since it was cleared. */
function telegram() {
  const polling = new Set<number>()
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input)
    if (url.origin !== 'https://api.telegram.org') return new Response('{}', { status: 503 })
    const bot = Number(/\/bot(\d+):/.exec(url.pathname)?.[1])
    if (url.pathname.endsWith('/getMe'))
      return Response.json({
        ok: true,
        result: { id: bot, username: `bot_${bot}`, is_bot: true, can_join_groups: false },
      })
    if (url.pathname.endsWith('/getWebhookInfo'))
      return Response.json({ ok: true, result: { url: '' } })
    init?.signal?.throwIfAborted()
    polling.add(bot)
    await Bun.sleep(10)
    return Response.json({ ok: true, result: [] })
  }) as typeof fetch
  return { polling, fetchImpl }
}

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

function world() {
  const store = openLocalAgentStore(':memory:')
  const vault = new Map<string, string>()
  const bots = telegram()
  const state = {
    signedIn: undefined as typeof alice | undefined,
    /** The account whose session paired the running host; undefined while it serves locally. */
    paired: undefined as typeof alice | undefined,
    vaultFails: false,
    agents: { status: 200, body: [{ id: AGENT, name: 'Scout', lifecycleState: 'active' }] } as {
      status: number
      body: unknown
    },
    cloudCalls: [] as string[],
  }
  const agent = createLocalAgent({
    store,
    scope: () => device,
    host: () => {
      const account = state.paired ?? device
      return {
        workspaceId: state.paired ? WORKSPACE : HOME,
        pairing: account.pairing,
        ...(state.paired
          ? { signedIn: { sessionId: state.paired.sessionId, contentKeys: async () => [] } }
          : {}),
      }
    },
    roamTurns: scriptedEngine(() => ({ lead: {} })),
    signedInMessaging: () => {
      if (state.vaultFails) throw new Error('keychain locked')
      return state.signedIn && { workspaceId: WORKSPACE, sessionId: state.signedIn.sessionId }
    },
    authorizeMessaging: (id) => id === (state.signedIn ? WORKSPACE : HOME),
    messagingSecrets: {
      get: (id) => vault.get(id),
      set: (id, value) => void vault.set(id, value),
      delete: (id) => void vault.delete(id),
    },
    externalAgents: {
      cloud: () => async (method, path) => {
        state.cloudCalls.push(`${method} ${path}`)
        return state.agents
      },
      secrets: { get: () => undefined, set: () => {}, delete: () => {} },
    },
    fetchImpl: bots.fetchImpl,
  })
  cleanups.push(() => agent.messaging?.close())
  const add = (row: TelegramBinding) => {
    store.insertMessagingBinding(row)
    vault.set(row.id, tokenOf(row.botId))
  }
  const enter = (account: typeof alice | undefined) => {
    state.signedIn = account
    state.paired = account
    agent.messaging!.refresh()
  }
  const request = async (method: string, workspace: string, path: string, body?: unknown) =>
    (await agent.request({
      method,
      path: `/v1/workspaces/${workspace}/messaging-connections/${path}`,
      ...(body === undefined ? {} : { body }),
    })) as { status: number; body: any }
  /** The bots asked for messages from now on. */
  const polledNow = async () => {
    await Bun.sleep(40)
    bots.polling.clear()
    await Bun.sleep(60)
    return [...bots.polling].toSorted()
  }
  return { store, vault, bots, state, agent, add, enter, request, polledNow }
}

describe('chat connections in a signed-in workspace', () => {
  test('run only while their own account is signed in, and this machine’s own resume after', async () => {
    const { store, bots, state, agent, add, enter, polledNow } = world()
    const lead = (
      (await agent.request({ method: 'GET', path: `/v1/workspaces/${HOME}/agents` })) as any
    ).body[0].id as string
    add(binding(1, device.pairing.controlPlaneWorkspaceId, lead))
    add(binding(2, ownerOf(alice), AGENT))
    add(binding(3, ownerOf(bob), 'agent-of-bob'))
    agent.messaging!.start()
    await until(() => bots.polling.has(1))
    expect(await polledNow()).toEqual([1])

    enter(alice)
    await until(() => bots.polling.has(2))
    expect(await polledNow()).toEqual([2])

    // The host still paired by the earlier session never lends its account to the new one.
    state.signedIn = bob
    agent.messaging!.refresh()
    expect(await polledNow()).toEqual([])
    enter(bob)
    await until(() => bots.polling.has(3))
    expect(await polledNow()).toEqual([3])

    enter(undefined)
    expect(await polledNow()).toEqual([1])
    expect(store.messagingBindings()).toHaveLength(3)
  })

  test('nothing runs while the credential store cannot say who is signed in', async () => {
    const { bots, state, agent, add, enter, polledNow } = world()
    add(binding(2, ownerOf(alice), AGENT))
    agent.messaging!.start()
    enter(alice)
    await until(() => bots.polling.has(2))
    state.vaultFails = true
    agent.messaging!.refresh()
    expect(await polledNow()).toEqual([])
  })

  test('a host that restarts keeps the session’s connections', async () => {
    const { bots, state, agent, add, enter, polledNow } = world()
    add(binding(2, ownerOf(alice), AGENT))
    agent.messaging!.start()
    enter(alice)
    await until(() => bots.polling.has(2))
    state.paired = undefined
    agent.messaging!.refresh()
    expect(await polledNow()).toEqual([2])
  })

  test('another account neither sees nor changes them', async () => {
    const { vault, store, agent, add, enter, request } = world()
    add(binding(2, ownerOf(alice), AGENT))
    agent.messaging!.start()
    enter(alice)
    expect((await request('GET', WORKSPACE, AGENT)).body.bindings).toMatchObject([
      { id: 'binding-2', username: 'bot_2', paired: true },
    ])
    enter(bob)
    expect((await request('GET', WORKSPACE, AGENT)).body.bindings).toEqual([])
    for (const [method, body] of [
      ['PATCH', { read: false, post: false }],
      ['DELETE', undefined],
      ['POST', undefined],
    ] as const)
      expect(await request(method, WORKSPACE, `${AGENT}/binding-2`, body)).toMatchObject({
        status: 409,
        body: { code: 'binding_not_found' },
      })
    enter(undefined)
    expect((await request('GET', HOME, AGENT)).body.bindings).toEqual([])
    // Only the workspace in use answers.
    expect((await request('GET', WORKSPACE, AGENT)).status).toBe(404)
    expect(vault.has('binding-2')).toBe(true)
    expect(store.messagingBinding('binding-2')).toMatchObject({ read: true, post: true })
  })

  test('an agent gone from the workspace takes its connection and token with it; an unanswered list does not', async () => {
    const { vault, store, state, agent, add, enter, request } = world()
    add(binding(2, ownerOf(alice), AGENT))
    add(binding(3, ownerOf(bob), 'agent-of-bob'))
    enter(alice)
    agent.messaging!.start()
    state.agents = { status: 503, body: null }
    expect((await request('GET', WORKSPACE, AGENT)).body).toMatchObject({
      bindings: [{ id: 'binding-2' }],
      telegramAvailable: false,
    })
    // Connecting reads the list again rather than trusting the last answer.
    state.agents = {
      status: 200,
      body: [
        { id: 'lead', name: 'Octy', lifecycleState: 'active', isWorkspaceLead: true },
        { id: AGENT, name: 'Scout', lifecycleState: 'archived' },
      ],
    }
    await request('POST', WORKSPACE, AGENT, { provider: 'telegram', token: tokenOf(5) })
    expect(store.messagingBinding('binding-2')).toBeUndefined()
    expect(vault.has('binding-2')).toBe(false)
    expect(store.messagingBinding('binding-3')).toBeDefined()
    expect(new Set(state.cloudCalls)).toEqual(
      new Set([`GET /api/v1/workspaces/${WORKSPACE}/agents`])
    )
  })
})

describe('connecting a bot', () => {
  function connector(owner: () => string | undefined, fetchImpl = telegram().fetchImpl) {
    const store = openLocalAgentStore(':memory:')
    const vault = new Map<string, string>()
    const connecting = createMessagingConnector({
      store,
      workspaceId: owner,
      eligible: () => true,
      run: async () => ({ state: 'offline' }),
      secrets: {
        get: (id) => vault.get(id),
        set: (id, token) => void vault.set(id, token),
        delete: (id) => void vault.delete(id),
      },
      fetchImpl,
    })
    cleanups.push(() => connecting.close())
    return { store, vault, connecting }
  }

  test('a bot another account uses on this computer is a conflict, and its new token is not kept', async () => {
    const { store, vault, connecting } = connector(() => ownerOf(bob))
    store.insertMessagingBinding(binding(2, ownerOf(alice), AGENT))
    await expect(connecting.connect('agent-of-bob', tokenOf(2), () => true)).rejects.toMatchObject({
      code: 'binding_conflict',
    })
    expect(vault.size).toBe(0)
  })

  test('a bot that is reachable again stops reading as offline, across a restart too', async () => {
    const { store, vault, connecting } = connector(() => ownerOf(alice))
    const rows = [
      { row: { chatId: null, senderId: null }, shows: 'waiting_for_pairing' },
      { row: {}, shows: 'waiting_for_reply' },
      { row: { provedAt: Date.now() }, shows: 'ready' },
      { row: { provedAt: Date.now(), post: false }, shows: 'paused' },
    ]
    rows.forEach(({ row }, index) => {
      const saved = { ...binding(index + 1, ownerOf(alice), `agent-${index}`), ...row }
      store.insertMessagingBinding(saved)
      vault.set(saved.id, tokenOf(index + 1))
      store.saveMessagingActivity(saved.id, index % 2 ? 'rate_limited' : 'offline')
    })
    connecting.start()
    const shown = () => rows.map((_, index) => store.messagingActivity(`binding-${index + 1}`))
    const wanted = rows.map((entry) => entry.shows)
    await until(() => shown().join() === wanted.join()).catch(() => undefined)
    expect(shown().join()).toBe(wanted.join())
  })

  test('switching account while the bot is checked connects nothing', async () => {
    let owner: string | undefined = ownerOf(alice)
    const bots = telegram()
    const { store, vault, connecting } = connector(() => owner, (async (
      input: RequestInfo | URL,
      init?: RequestInit
    ) => {
      const answer = await bots.fetchImpl(input, init)
      owner = ownerOf(bob)
      return answer
    }) as typeof fetch)
    await expect(connecting.connect(AGENT, tokenOf(2), () => true)).rejects.toMatchObject({
      code: 'agent_unavailable',
    })
    expect(store.messagingBindings()).toEqual([])
    expect(vault.size).toBe(0)
  })
})
