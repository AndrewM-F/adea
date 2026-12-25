// The local agent's read state and machine drivers, against the real SQLite store: what the Agent
// view's unread badges count, what marking everything read writes, and that a model-connection
// client follows the host session it was made for.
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
