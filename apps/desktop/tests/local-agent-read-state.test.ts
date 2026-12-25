// The local agent's read state and machine drivers, against the real SQLite store: what the Agent
// view's unread badges count, what marking everything read writes, and that a model-connection
// client follows the host session it was made for.
import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, spyOn, test } from 'bun:test'

import { createLocalAgent } from '../shell/src/local-agent/service'
import { openLocalAgentStore, type LocalAgentStore } from '../shell/src/local-agent/store'
import { derivePiDeviceIdentity } from '../shell/src/pi-device/identity'
import { deriveLocalPiDevicePairing } from '../shell/src/pi-device/local-pairing'

const WORKSPACE = 'wrk_personal'
const STAMP = '2026-11-03T00:00:00.000Z'
const stores: LocalAgentStore[] = []
afterEach(() => {
  for (const store of stores.splice(0)) store.close()
})

function seededStore() {
  const store = openLocalAgentStore(':memory:')
  stores.push(store)
  return store
}

function channel(store: LocalAgentStore, id: string) {
  store.insertChannel({
    id,
    kind: 'direct_agent',
    title: id,
    agentId: 'lead',
    version: 1,
    lifecycleState: 'active',
    visibility: 'participants',
    sortOrder: 0,
    createdAt: STAMP,
    updatedAt: STAMP,
    idempotencyKey: null,
  })
}

function message(
  store: LocalAgentStore,
  channelId: string,
  id: string,
  options: { fromUser?: boolean; thread?: string } = {}
) {
  return store.appendMessage({
    id,
    channelId,
    sender: options.fromUser ? { kind: 'user', userId: 'u' } : { kind: 'agent', agentId: 'lead' },
    bodySealed: {
      workspaceId: WORKSPACE,
      messageId: id,
      field: 'body',
      ckv: 1,
      nonce: 'n',
      ciphertext: id,
    },
    bodyStatus: null,
    mentions: [],
    replyToMessageId: null,
    threadRootMessageId: options.thread ?? null,
    createdAt: STAMP,
    updatedAt: STAMP,
    idempotencyKey: null,
  })
}

function localAgent(store: LocalAgentStore) {
  return createLocalAgent({
    store,
    scope: () =>
      ({
        identity: {},
        pairing: { controlPlaneWorkspaceId: WORKSPACE, relay: { principalId: 'user:u' } },
      }) as never,
    host: () => undefined,
    now: () => new Date(STAMP),
  })
}

async function readStates(local: ReturnType<typeof localAgent>, method = 'GET') {
  const answer = await local.request({ method, path: `/v1/workspaces/${WORKSPACE}/read-state` })
  if (!answer.handled) throw new Error('unhandled')
  return (answer.body as { readState: Record<string, unknown>[] }).readState
}

describe('the local read state', () => {
  test("counts the lead's top-level messages after the read mark, not deleted ones or the person's own", async () => {
    const store = seededStore()
    channel(store, 'ch1')
    message(store, 'ch1', 'u1', { fromUser: true })
    const root = message(store, 'ch1', 'a1')
    message(store, 'ch1', 'a2')
    message(store, 'ch1', 'reply', { thread: root.id })
    const removed = message(store, 'ch1', 'a3')
    store.deleteMessage(removed.id, removed.version, STAMP)
    const [state] = await readStates(localAgent(store))
    expect(state).toMatchObject({
      channelId: 'ch1',
      lastReadSequence: 0,
      latestTopLevelSequence: 5,
      topLevelUnreadCount: 2,
      unread: true,
    })
  })

  test('counts at most the first hundred messages after the mark', async () => {
    const store = seededStore()
    channel(store, 'ch1')
    for (let index = 0; index < 130; index += 1) message(store, 'ch1', `a${index}`)
    store.saveReadState({
      channelId: 'ch1',
      lastReadSequence: 10,
      manuallyUnread: false,
      readAt: STAMP,
      updatedAt: STAMP,
    })
    const [state] = await readStates(localAgent(store))
    expect(state).toMatchObject({ lastReadSequence: 10, topLevelUnreadCount: 100 })
  })

  test('marking a conversation unread keeps what was read, as Adea does', async () => {
    const store = seededStore()
    channel(store, 'ch1')
    message(store, 'ch1', 'a1')
    message(store, 'ch1', 'a2')
    const latest = store.latestSequence('ch1')
    const local = localAgent(store)
    const mark = async (action: string) => {
      const answer = await local.request({
        method: 'POST',
        path: `/v1/workspaces/${WORKSPACE}/read-state/channels/ch1`,
        body: { action },
      })
      if (!answer.handled) throw new Error('unhandled')
      return (answer.body as { readState: Record<string, unknown>[] }).readState[0]
    }
    await mark('read')
    expect(await mark('unread')).toMatchObject({
      lastReadSequence: latest,
      manuallyUnread: true,
      readAt: STAMP,
      topLevelUnreadCount: 0,
      unread: true,
    })
    message(store, 'ch1', 'a3')
    expect((await readStates(local))[0]).toMatchObject({ topLevelUnreadCount: 1 })
  })

  test('names the changed conversations and answers only those', async () => {
    const store = seededStore()
    for (const id of ['ch1', 'ch2', 'ch3']) channel(store, id)
    const local = localAgent(store)
    const answer = await local.request({
      method: 'GET',
      path: `/v1/workspaces/${WORKSPACE}/read-state?channelIds=ch1,ch3,missing`,
    })
    if (!answer.handled) throw new Error('unhandled')
    const states = (answer.body as { readState: { channelId: string }[] }).readState
    expect(states.map((state) => state.channelId)).toEqual(['ch1', 'ch3'])
  })

  test('the waiting lead turns read is answered locally, empty when none waits', async () => {
    const store = seededStore()
    channel(store, 'ch1')
    const local = localAgent(store)
    const answer = await local.request({
      method: 'GET',
      path: `/v1/workspaces/${WORKSPACE}/lead-turns?state=awaiting_input`,
    })
    expect(answer).toMatchObject({ handled: true, status: 200, body: { leadTurns: [] } })
  })

  test("an open Tasks view's followed conversations are answered with the active turns", async () => {
    const store = seededStore()
    for (const id of ['ch1', 'ch2', 'ch3']) channel(store, id)
    const turn = (channelId: string, state: string, dispatchId?: string) => {
      message(store, channelId, `${channelId}-m`, { fromUser: true })
      store.insertLeadTurn({
        intentId: `${channelId}-i`,
        channelId,
        messageId: `${channelId}-m`,
        status: { state, ...(dispatchId ? { dispatchId } : {}) },
        requested: null,
        admittedAt: STAMP,
      })
    }
    turn('ch1', 'running', 'd1')
    turn('ch2', 'completed', 'd2')
    const answer = await localAgent(store).request({
      method: 'GET',
      path: `/v1/workspaces/${WORKSPACE}/lead-turns?state=active&channelIds=ch1,ch2,ch3,gone`,
    })
    expect(answer).toMatchObject({
      status: 200,
      body: {
        leadTurns: [{ channelId: 'ch1', intentId: 'ch1-i', dispatchId: 'd1', state: 'running' }],
        latest: [
          { channelId: 'ch1', turn: { intentId: 'ch1-i', state: 'running' } },
          { channelId: 'ch2', turn: { intentId: 'ch2-i', state: 'completed' } },
          { channelId: 'ch3', turn: null },
        ],
      },
    })
  })

  test('marking everything read moves every channel to its latest message', async () => {
    const store = seededStore()
    for (const id of ['ch1', 'ch2']) {
      channel(store, id)
      message(store, id, `${id}-a`)
      message(store, id, `${id}-b`)
    }
    const states = await readStates(localAgent(store), 'POST')
    expect(states.map((state) => [state.channelId, state.lastReadSequence, state.unread])).toEqual([
      ['ch1', 2, false],
      ['ch2', 2, false],
    ])
  })

  test('a stale read mark never makes messages already read unread again', async () => {
    const store = seededStore()
    channel(store, 'ch1')
    for (let index = 0; index < 8; index += 1) message(store, 'ch1', `a${index}`)
    const local = localAgent(store)
    await readStates(local, 'POST')
    const answer = await local.request({
      method: 'POST',
      path: `/v1/workspaces/${WORKSPACE}/read-state/channels/ch1`,
      body: { action: 'read', lastReadSequence: 5 },
    })
    expect(answer).toMatchObject({
      handled: true,
      status: 200,
      body: { readState: [{ lastReadSequence: 8, topLevelUnreadCount: 0, unread: false }] },
    })
  })

  test('renaming a conversation is not activity in it', async () => {
    const store = seededStore()
    channel(store, 'ch1')
    message(store, 'ch1', 'a1')
    store.updateChannel('ch1', 1, { title: 'Renamed' }, '2026-11-09T00:00:00.000Z')
    const [state] = await readStates(localAgent(store))
    expect(state).toMatchObject({ latestActivityAt: STAMP })
  })

  test('a thread lists its replies, not the message it is about', async () => {
    const store = seededStore()
    channel(store, 'ch1')
    message(store, 'ch1', 'root')
    message(store, 'ch1', 'other')
    message(store, 'ch1', 'reply', { fromUser: true, thread: 'root' })
    for (const page of ['', '&tail=true', '&beforeSequence=9']) {
      const answer = await localAgent(store).request({
        method: 'GET',
        path: `/v1/workspaces/${WORKSPACE}/channels/ch1/messages?threadRootMessageId=root${page}`,
      })
      if (!answer.handled) throw new Error('unhandled')
      const { messages } = answer.body as { messages: { id: string }[] }
      expect(messages.map(({ id }) => id)).toEqual(['reply'])
    }
  })

  test('a thread read mark is answered on this machine, never left to the network', async () => {
    const store = seededStore()
    channel(store, 'ch1')
    message(store, 'ch1', 'root')
    message(store, 'ch1', 'reply', { fromUser: true, thread: 'root' })
    const local = localAgent(store)
    const mark = (root: string, action: string) =>
      local.request({
        method: 'POST',
        path: `/v1/workspaces/${WORKSPACE}/read-state/threads/${root}`,
        body: { action, channelId: 'ch1' },
      })
    expect(await mark('root', 'read')).toMatchObject({
      handled: true,
      status: 200,
      // The thread's mark leaves the conversation's own alone.
      body: { readState: [{ channelId: 'ch1', lastReadSequence: 0, topLevelUnreadCount: 1 }] },
    })
    expect(await mark('root', 'unread')).toMatchObject({ handled: true, status: 501 })
    expect(await mark('missing', 'read')).toMatchObject({ handled: true, status: 404 })
  })

  test('reading the badges decodes no message rows', async () => {
    const store = seededStore()
    channel(store, 'ch1')
    for (let index = 0; index < 150; index += 1) message(store, 'ch1', `a${index}`)
    const local = localAgent(store)
    const parse = spyOn(JSON, 'parse')
    try {
      const [state] = await readStates(local)
      expect(state).toMatchObject({ topLevelUnreadCount: 100 })
      // Before: three JSON.parse per message (sender, sealed body, mentions) for 100 messages.
      expect(parse.mock.calls.length).toBeLessThan(10)
    } finally {
      parse.mockRestore()
    }
  })
})

describe('a long list of conversations', () => {
  /** How many statements `work` puts to the store. */
  async function statements(work: () => Promise<unknown>): Promise<number> {
    const query = spyOn(Database.prototype, 'query')
    try {
      await work()
      return query.mock.calls.length
    } finally {
      query.mockRestore()
    }
  }
  const listed = (count: number) => {
    const store = seededStore()
    for (let index = 0; index < count; index += 1) {
      channel(store, `ch${index}`)
      message(store, `ch${index}`, `a${index}`)
    }
    return { store, local: localAgent(store) }
  }
  const ask = async (
    local: ReturnType<typeof localAgent>,
    method: string,
    path: string,
    body?: unknown
  ) => {
    const answer = await local.request({
      method,
      path: `/v1/workspaces/${WORKSPACE}/${path}`,
      body,
    })
    if (!answer.handled) throw new Error('unhandled')
    return answer.body as { readState: Record<string, unknown>[]; partial?: true }
  }

  test('the badges and the live turns cost the same statements however many there are', async () => {
    const few = listed(2).local
    const many = listed(60).local
    for (const path of ['read-state', 'lead-turns?state=active', 'lead-turns?state=awaiting_input'])
      expect(await statements(() => ask(many, 'GET', path))).toBe(
        await statements(() => ask(few, 'GET', path))
      )
  })

  test('a mark is answered with its own conversation when asked, and with all for an older app', async () => {
    const { local } = listed(3)
    const read = { action: 'read' }
    const narrow = await ask(local, 'POST', 'read-state/channels/ch1?answer=channel', read)
    expect(narrow).toMatchObject({
      partial: true,
      readState: [{ channelId: 'ch1', lastReadSequence: 1, unread: false }],
    })
    expect(narrow.readState).toHaveLength(1)
    const whole = await ask(local, 'POST', 'read-state/channels/ch2', read)
    expect(whole.partial).toBeUndefined()
    expect(whole.readState.map(({ channelId, unread }) => [channelId, unread])).toEqual([
      ['ch0', true],
      ['ch1', false],
      ['ch2', false],
    ])
    expect(whole.readState[1]).toEqual(narrow.readState[0]!)
  })
})

describe('the turns that wait on the person', () => {
  const turn = (store: LocalAgentStore, intentId: string, status: object) =>
    store.insertLeadTurn({
      intentId,
      channelId: 'ch1',
      messageId: `m-${intentId}`,
      status: { intentId, ...status },
      requested: null,
      admittedAt: STAMP,
    })
  const turns = async (store: LocalAgentStore, state: string) => {
    const answer = await localAgent(store).request({
      method: 'GET',
      path: `/v1/workspaces/${WORKSPACE}/lead-turns?state=${state}`,
    })
    if (!answer.handled) throw new Error('unhandled')
    return (answer.body as { leadTurns: { intentId: string }[] }).leadTurns.map(
      ({ intentId }) => intentId
    )
  }

  test('a message held behind a waiting turn does not hide it', async () => {
    const store = seededStore()
    channel(store, 'ch1')
    turn(store, 'asks', { state: 'awaiting_input', dispatchId: `dispatch_${'a'.repeat(32)}` })
    turn(store, 'held', { state: 'blocked', reasonCode: 'CONVERSATION_BUSY' })
    expect(await turns(store, 'awaiting_input')).toEqual(['asks'])
    expect(await turns(store, 'active')).toEqual(['asks'])
  })

  test('a later turn that ran leaves the earlier one behind', async () => {
    const store = seededStore()
    channel(store, 'ch1')
    turn(store, 'asks', { state: 'awaiting_input', dispatchId: `dispatch_${'a'.repeat(32)}` })
    turn(store, 'done', { state: 'succeeded', dispatchId: `dispatch_${'b'.repeat(32)}` })
    turn(store, 'held', { state: 'blocked', reasonCode: 'CONVERSATION_BUSY' })
    expect(await turns(store, 'active')).toEqual([])
  })
})

describe('model connections on this machine', () => {
  test('a reopened host session gets a client that calls the new host, not the old one', async () => {
    const identity = derivePiDeviceIdentity(Buffer.alloc(32, 7))
    const pairing = deriveLocalPiDevicePairing(Buffer.alloc(32, 7), identity)
    const store = seededStore()
    let origin = 'http://127.0.0.1:1'
    const posted: string[] = []
    const local = createLocalAgent({
      store,
      scope: () => ({ identity, pairing }),
      host: () => ({ hostOrigin: origin, pairing, identity, ready: () => true }),
      fetchImpl: (async (url: URL | string, init?: RequestInit) => {
        if (init?.method === 'POST') {
          posted.push(new URL(String(url)).origin)
          return new Response('{}', { status: 503 })
        }
        return new Response('{}', { status: 200 })
      }) as typeof fetch,
    })
    const list = () =>
      local.invoke('models', 'listModelConnections', [WORKSPACE]).catch(() => undefined)
    await list()
    expect(posted).toEqual(['http://127.0.0.1:1'])
    origin = 'http://127.0.0.1:2'
    await list()
    expect(posted).toEqual(['http://127.0.0.1:1', 'http://127.0.0.1:2'])
  })
})
