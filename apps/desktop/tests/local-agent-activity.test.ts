// adea#439: an Octy turn's change of state reaches background-update delivery once, with a stable
// id, the turn's agent and a link to its conversation, and nothing from the conversation itself.
// The same state read again (a reconnect, a poll) is not a change. The Pi host is a fake session on
// a paired machine, as in local-agent-unservable-turn.test.ts.
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { RelayLeadError } from '@adea-ai/api-client/relay-lead'

import type { ActivityEvent } from '@adea-ai/dev-view/chat/notifications'

import { createLocalAgent, localActivityScopeKey } from '../shell/src/local-agent/service'
import { openLocalAgentStore } from '../shell/src/local-agent/store'
import { derivePiDeviceIdentity } from '../shell/src/pi-device/identity'
import { deriveLocalPiDevicePairing } from '../shell/src/pi-device/local-pairing'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const WORKSPACE = 'wrk_personal'
const base = `/v1/workspaces/${WORKSPACE}`

/** One signed host answer, as the relay hands it on. */
const answerOf = (operation: string, status: number, body: unknown) => ({
  operation,
  plaintext: Buffer.from(JSON.stringify({ status, body })).toString('base64url'),
  result: { targetDeviceId: 'this-mac' },
})

/** The host's refusal of a lead call: its code, its status, and the signed answer carrying both. */
const refusal = (operation: string, code: string, status = 503, details?: object) =>
  new RelayLeadError(
    code,
    status,
    answerOf(operation, status, {
      error: { code, message: 'Lead dispatch request could not be completed', details },
    }) as never
  )

function setup(now?: () => Date) {
  const dir = mkdtempSync(join(tmpdir(), 'local-agent-activity-'))
  dirs.push(dir)
  const identity = derivePiDeviceIdentity(Buffer.alloc(32, 7))
  const pairing = deriveLocalPiDevicePairing(Buffer.alloc(32, 7), identity)
  const store = openLocalAgentStore(join(dir, 'activity.sqlite'))
  // What the host does with a turn's reads and commands; each test says.
  const host = {
    status: async (_dispatchId: string): Promise<unknown> => {
      throw new Error('not set')
    },
    events: async (_request: unknown): Promise<unknown> => {
      throw new Error('not set')
    },
    lookup: async (_intentId: string): Promise<unknown> => {
      throw new Error('not set')
    },
    answerQuestion: async (_request: unknown): Promise<never> => {
      throw new Error('not set')
    },
  }
  const delivered: string[] = []
  const lead = {
    device: async () => ({ features: { leadIntentConversationSession: true } }),
    collectPrepare: async () => null,
    deliverIntent: async (intent: { intentId: string }) => {
      delivered.push(intent.intentId)
    },
    // Whether a follow-up prepares is all these tests read: it is handed over, then not answered.
    prepare: async () => {
      throw Object.assign(new Error('not in this test'), { code: 'RELAY_UNAVAILABLE' })
    },
    status: (dispatchId: string) => host.status(dispatchId),
    lookup: (intentId: string) => host.lookup(intentId),
    answerQuestion: (request: unknown) => host.answerQuestion(request),
    leadTurnEvents: (request: unknown) => host.events(request),
  }
  const changed: string[] = []
  const events: ActivityEvent[] = []
  const waits: (() => boolean)[] = []
  const local = createLocalAgent({
    store,
    ...(now ? { now } : {}),
    activity: (event, waiting) => {
      events.push(event)
      waits.push(waiting)
    },
    conversationChanged: (channelId) => changed.push(channelId),
    scope: () => ({ identity, pairing }),
    host: () => undefined,
    direct: {
      chosen: () => ({ kind: 'direct', id: 'this-mac' }),
      open: async () =>
        ({
          workspaceId: pairing.controlPlaneWorkspaceId,
          principalId: pairing.relay.principalId,
          deviceId: 'this-mac',
          lead,
        }) as never,
    },
  })
  const call = async (
    method: string,
    path: string,
    body?: unknown,
    headers?: Record<string, string>
  ) => {
    const result = await local.request({
      method,
      path: `${base}${path}`,
      ...(body === undefined ? {} : { body }),
      ...(headers ? { headers } : {}),
    })
    if (!result.handled) throw new Error(`unhandled ${method} ${path}`)
    return result as { handled: true; status: number; body: any }
  }
  return { local, store, call, host, delivered, events, waits, changed, pairing }
}

/** A chat with Octy whose turn the store says is running on its host. */
async function runningTurn(context: ReturnType<typeof setup>) {
  const octy = (await context.call('GET', '/agents/lead')).body.lead
  const channel = (
    await context.call('POST', '/channels', { kind: 'direct_agent', agentId: octy.id })
  ).body.channel
  await context.call('POST', `/channels/${channel.id}/messages`, {
    messageId: 'msg-1',
    bodySealed: await context.local.content.seal('msg-1', 'prompt', 'go'),
    leadTurn: true,
  })
  const turn = context.store.leadTurnForMessage('msg-1')!
  context.store.saveLeadTurnStatus(turn.intentId, {
    ...turn.status,
    state: 'running',
    dispatchId: 'dsp-1',
  })
  context.changed.length = 0
  return { channel, turn }
}

test('a message sent in one window is announced to the others, and a retry of it is not', async () => {
  const context = setup()
  const octy = (await context.call('GET', '/agents/lead')).body.lead
  const channel = (
    await context.call('POST', '/channels', { kind: 'direct_agent', agentId: octy.id })
  ).body.channel
  const path = `/channels/${channel.id}/messages`
  const body = {
    messageId: 'msg-1',
    bodySealed: await context.local.content.seal('msg-1', 'prompt', 'go'),
    leadTurn: true,
  }
  const headers = { 'idempotency-key': 'key-1' }
  expect((await context.call('POST', path, body, headers)).status).toBe(201)
  expect(context.changed).toEqual([channel.id])
  expect((await context.call('POST', path, body, headers)).status).toBe(200)
  expect((await context.call('POST', path, { messageId: 'msg-2' })).status).toBe(400)
  expect(context.changed).toEqual([channel.id])
})

describe('Octy turn updates', () => {
  test('a failed turn is announced once, with its agent and conversation and no content', async () => {
    const context = setup()
    const octy = (await context.call('GET', '/agents/lead')).body.lead
    const channel = (
      await context.call('POST', '/channels', { kind: 'direct_agent', agentId: octy.id })
    ).body.channel
    await context.call('POST', `/channels/${channel.id}/messages`, {
      messageId: 'msg-1',
      bodySealed: await context.local.content.seal('msg-1', 'prompt', 'say token_sk-secret'),
      leadTurn: true,
    })
    const turn = context.store.leadTurnForMessage('msg-1')!
    context.store.saveLeadTurnStatus(turn.intentId, {
      ...turn.status,
      state: 'awaiting_input',
      dispatchId: 'dsp-1',
    })
    context.events.length = 0
    context.host.status = async () => {
      throw refusal('pi-durable.lead.status', 'PI_PRODUCTION_PRODUCT_CHANGED')
    }
    const read = () =>
      context.local
        .invoke('turns', 'status', [turn.intentId, context.store.leadTurn(turn.intentId)!.status])
        .catch((error: unknown) => error)
    await read()
    await read()
    expect(context.events).toEqual([
      {
        id: `lead:${turn.intentId}:dsp-1:failed`,
        kind: 'failed',
        source: 'agent',
        scopeKey: localActivityScopeKey(context.pairing.controlPlaneWorkspaceId),
        agentId: octy.id,
        startedByPerson: true,
        link: {
          workspaceId: context.pairing.controlPlaneWorkspaceId,
          channelId: channel.id,
          messageId: 'msg-1',
        },
      },
    ])
    expect(JSON.stringify(context.events)).not.toContain('secret')
  })

  test('a turn finishes, unread and announced, while its conversation is not open', async () => {
    const context = setup()
    const { channel } = await runningTurn(context)
    const sealed = await context.local.content.sealField('msg-1', 'answer', 'All done.')
    let finish = () => {}
    const finished = new Promise<void>((resolve) => (finish = resolve))
    let done = false
    context.host.events = async () => {
      await finished
      return { events: [], nextSeq: 0, complete: true }
    }
    context.host.status = async () => {
      const status = done
        ? { state: 'completed', result: { output: { sealed } } }
        : { state: 'running' }
      return {
        data: status,
        answer: answerOf('pi-durable.lead.status', 200, { data: { status } }),
      }
    }
    // The window lists its conversations, as it does when it opens, and reads nothing more.
    await context.call('GET', '/channels')
    done = true
    finish()
    const deadline = Date.now() + 2_000
    while (!context.changed.length && Date.now() < deadline) await Bun.sleep(5)
    expect(context.changed).toEqual([channel.id])
    expect(context.events.map(({ kind }) => kind)).toEqual(['completed'])
    expect((await context.call('GET', '/read-state')).body.readState).toContainEqual(
      expect.objectContaining({ channelId: channel.id, topLevelUnreadCount: 1, unread: true })
    )
  })

  test('a turn goes on to its end after its question is answered and its conversation left', async () => {
    const context = setup()
    const { channel, turn } = await runningTurn(context)
    const waiting = { ...context.store.leadTurn(turn.intentId)!.status, state: 'awaiting_input' }
    context.store.saveLeadTurnStatus(turn.intentId, waiting)
    const sealed = await context.local.content.sealField('msg-1', 'answer', 'Blue it is.')
    context.host.answerQuestion = async () => ({ status: 'accepted' }) as never
    // The host still says it waits just after the answer, then runs, then finishes.
    let reads = 0
    context.host.status = async () => {
      reads += 1
      const status =
        reads === 1
          ? { state: 'awaiting_input' }
          : { state: 'completed', result: { output: { sealed } } }
      return { data: status, answer: answerOf('pi-durable.lead.status', 200, { data: { status } }) }
    }
    const pages = [
      { events: [{ kind: 'question.requested' }, { kind: 'question.resolved' }], nextSeq: 2 },
      { events: [], nextSeq: 2, complete: true },
    ]
    context.host.events = async () => ({ complete: false, ...pages.shift() })
    await context.local.invoke('events', 'answerQuestion', [
      { dispatchId: 'dsp-1', messageId: 'msg-1', requestId: 'q-1', answers: ['Blue'] },
    ])
    const deadline = Date.now() + 4_000
    while (!context.changed.length && Date.now() < deadline) await Bun.sleep(5)
    expect(context.changed).toEqual([channel.id])
    expect(context.store.leadTurn(turn.intentId)!.status.state).toBe('completed')
  })

  test('an answered turn that asks again is left to the person', async () => {
    const context = setup()
    const { turn } = await runningTurn(context)
    const waiting = { ...context.store.leadTurn(turn.intentId)!.status, state: 'awaiting_input' }
    context.store.saveLeadTurnStatus(turn.intentId, waiting)
    context.host.answerQuestion = async () => ({ status: 'accepted' }) as never
    context.host.status = async () => {
      const status = { state: 'awaiting_input' }
      return { data: status, answer: answerOf('pi-durable.lead.status', 200, { data: { status } }) }
    }
    let pages = 0
    context.host.events = async () => {
      pages += 1
      return { events: [], nextSeq: 0, complete: false }
    }
    await context.local.invoke('events', 'answerQuestion', [
      { dispatchId: 'dsp-1', messageId: 'msg-1', requestId: 'q-1', answers: ['Blue'] },
    ])
    await Bun.sleep(1_300)
    expect(pages).toBe(1)
  })

  test('a turn left running at the last quit fails when its host can no longer serve it', async () => {
    const context = setup()
    const { channel, turn } = await runningTurn(context)
    context.host.events = async () => {
      throw refusal('pi-durable.lead.events', 'PI_PRODUCTION_PRODUCT_CHANGED')
    }
    await context.call('GET', '/channels')
    const state = () => context.store.leadTurn(turn.intentId)!.status.state
    const deadline = Date.now() + 2_000
    while (state() === 'running' && Date.now() < deadline) await Bun.sleep(5)
    expect(state()).toBe('failed')
    expect(context.events.map(({ kind, link }) => [kind, link?.channelId])).toEqual([
      ['failed', channel.id],
    ])
  })

  test('a question answered just before the app quit is not still asked after it opens', async () => {
    const context = setup()
    const { channel, turn } = await runningTurn(context)
    context.store.saveLeadTurnStatus(turn.intentId, {
      ...context.store.leadTurn(turn.intentId)!.status,
      state: 'awaiting_input',
    })
    const sealed = await context.local.content.sealField('msg-1', 'answer', 'Blue it is.')
    let pages = 0
    context.host.events = async () => {
      pages += 1
      return { events: [], nextSeq: 0, complete: true }
    }
    context.host.status = async () => {
      const status = { state: 'completed', result: { output: { sealed } } }
      return { data: status, answer: answerOf('pi-durable.lead.status', 200, { data: { status } }) }
    }
    await context.call('GET', '/channels')
    const deadline = Date.now() + 1_000
    while (!context.changed.length && Date.now() < deadline) await Bun.sleep(5)
    expect(context.changed).toEqual([channel.id])
    expect((await context.call('GET', '/lead-turns?state=awaiting_input')).body.leadTurns).toEqual(
      []
    )
    // Once: a question that still waits is not read on every list.
    context.store.saveLeadTurnStatus(turn.intentId, {
      ...context.store.leadTurn(turn.intentId)!.status,
      state: 'awaiting_input',
    })
    await context.call('GET', '/channels')
    await Bun.sleep(20)
    expect(pages).toBe(1)
  })

  test('a conversation archived while its turn runs announces nothing', async () => {
    const context = setup()
    const { channel } = await runningTurn(context)
    let finish = () => {}
    let ask = () => {}
    const asked = new Promise<void>((resolve) => (ask = resolve))
    const finished = new Promise<void>((resolve) => (finish = resolve))
    context.host.events = async () => {
      ask()
      await finished
      return { events: [], nextSeq: 0, complete: true }
    }
    let reads = 0
    context.host.status = async () => {
      reads += 1
      const status = { state: 'failed' }
      return { data: status, answer: answerOf('pi-durable.lead.status', 200, { data: { status } }) }
    }
    const [listed] = (await context.call('GET', '/channels')).body
    await asked
    const archived = await context.local.request({
      method: 'DELETE',
      path: `${base}/channels/${channel.id}`,
      headers: { 'if-match': String(listed.version) },
    })
    expect(archived).toMatchObject({ status: 200 })
    finish()
    await Bun.sleep(30)
    expect(reads).toBe(0)
    expect(context.events).toEqual([])
  })

  test("a group agent's turn is followed under the id its prompt has on the host", async () => {
    const context = setup()
    const { channel, turn } = await runningTurn(context)
    // As a group message admits one turn for each agent it addresses: the first one is over.
    context.store.saveLeadTurnStatus(turn.intentId, { ...turn.status, state: 'completed' })
    context.store.insertLeadTurn({
      ...turn,
      intentId: 'group-2',
      agentId: (await context.call('GET', '/agents/lead')).body.lead.id,
      status: {
        ...turn.status,
        intentId: 'group-2',
        messageId: 'group-2',
        state: 'running',
        dispatchId: 'dsp-2',
      },
    })
    const sealed = await context.local.content.sealField('group-2', 'answer', 'Done too.')
    const asked: unknown[] = []
    context.host.events = async (request) => {
      asked.push(request)
      if ((request as { messageId: string }).messageId !== 'group-2')
        throw refusal('pi-durable.lead.events', 'PI_EVENTS_NOT_FOUND', 404)
      return { events: [], nextSeq: 0, complete: true }
    }
    context.host.status = async () => {
      const status = { state: 'completed', result: { output: { sealed } } }
      return { data: status, answer: answerOf('pi-durable.lead.status', 200, { data: { status } }) }
    }
    await context.call('GET', '/channels')
    const deadline = Date.now() + 1_000
    while (!context.changed.length && Date.now() < deadline) await Bun.sleep(5)
    expect(asked).toMatchObject([{ dispatchId: 'dsp-2', messageId: 'group-2' }])
    expect(context.changed).toEqual([channel.id])
  })

  test('a start its host never received is not asked about for ever', async () => {
    const context = setup()
    const { turn } = await runningTurn(context)
    context.store.saveLeadTurnStatus(turn.intentId, { ...turn.status, state: 'dispatch_pending' })
    let lookups = 0
    context.host.lookup = async () => {
      lookups += 1
      const body = { receipt: null }
      return { data: body, answer: answerOf('pi-durable.lead.lookup', 200, { data: body }) }
    }
    const wait = globalThis.setTimeout
    const timers = spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void) =>
      wait(run, 0)) as never)
    try {
      await context.call('GET', '/channels')
      await new Promise((resolve) => wait(resolve, 300))
    } finally {
      timers.mockRestore()
    }
    // Its host holds no receipt, so the turn can be started again.
    expect(lookups).toBe(1)
    expect(context.store.leadTurn(turn.intentId)?.status.state).toBe('prepared')
  })

  test('a second question in the same turn is announced, and the same one is not', async () => {
    let now = Date.now()
    const context = setup(() => new Date(now))
    const { turn } = await runningTurn(context)
    context.host.events = async () => ({ events: [], nextSeq: 0, complete: false })
    const read = async (state: string, later: number) => {
      now += later
      context.host.status = async () => ({
        data: { state },
        answer: answerOf('pi-durable.lead.status', 200, { data: { status: { state } } }),
      })
      await context.local.invoke('turns', 'status', [
        turn.intentId,
        context.store.leadTurn(turn.intentId)!.status,
      ])
    }
    await read('awaiting_input', 1000)
    expect(context.waits[0]!()).toBe(true)
    // An answer from before the question, landing after it.
    await read('running', 100)
    await read('awaiting_input', 1000)
    expect(new Set(context.events.map(({ id }) => id)).size).toBe(1)
    await read('running', 60_000)
    expect(context.waits[0]!()).toBe(false)
    await read('awaiting_input', 60_000)
    await read('awaiting_input', 60_000)
    expect(new Set(context.events.map(({ id }) => id)).size).toBe(2)
  })

  test('a question answered before the app quit is read once its machine is back', async () => {
    const context = setup()
    const { channel, turn } = await runningTurn(context)
    context.store.saveLeadTurnStatus(turn.intentId, {
      ...context.store.leadTurn(turn.intentId)!.status,
      state: 'awaiting_input',
    })
    let away = 0
    context.host.events = async () => {
      away += 1
      throw new Error('offline')
    }
    const wait = globalThis.setTimeout
    const timers = spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void) =>
      wait(run, 0)) as never)
    try {
      await context.call('GET', '/channels')
      await new Promise((resolve) => wait(resolve, 100))
      // A machine that stays away is not asked for ever.
      expect(away).toBeGreaterThan(1)
      expect(away).toBeLessThan(10)
    } finally {
      timers.mockRestore()
    }
    const sealed = await context.local.content.sealField('msg-1', 'answer', 'Blue it is.')
    context.host.events = async () => ({ events: [], nextSeq: 0, complete: true })
    context.host.status = async () => {
      const status = { state: 'completed', result: { output: { sealed } } }
      return { data: status, answer: answerOf('pi-durable.lead.status', 200, { data: { status } }) }
    }
    await context.call('GET', '/channels')
    const deadline = Date.now() + 1_000
    while (!context.changed.length && Date.now() < deadline) await Bun.sleep(5)
    expect(context.changed).toEqual([channel.id])
  })

  test('a slow read from before the turn finished does not set it running again', async () => {
    const context = setup()
    const { channel, turn } = await runningTurn(context)
    context.host.events = async () => ({ events: [], nextSeq: 0, complete: false })
    const reply = (status: object) => ({
      data: status,
      answer: answerOf('pi-durable.lead.status', 200, { data: { status } }),
    })
    let land = () => {}
    const slow = new Promise<void>((resolve) => (land = resolve))
    const read = () =>
      context.local.invoke('turns', 'status', [
        turn.intentId,
        context.store.leadTurn(turn.intentId)!.status,
      ])
    context.host.status = async () => {
      await slow
      return reply({ state: 'running' })
    }
    const before = read()
    await Bun.sleep(5)
    const sealed = await context.local.content.sealField('msg-1', 'answer', 'All done.')
    context.host.status = async () => reply({ state: 'completed', result: { output: { sealed } } })
    await read()
    land()
    await before
    expect(context.changed).toEqual([channel.id])
    expect(context.store.leadTurn(turn.intentId)!.status.state).toBe('completed')
  })
})
