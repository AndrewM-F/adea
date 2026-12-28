// A group whose agents answer from this computer's Pi Roam: the real store, service and turn driver
// over a stand-in Roam. Its agents answer in order, each once, each told what the others said, and
// one or all of them can be stopped.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { RoamTurnState } from '../../../packages/types/src/roam/turns'
import type { RoamSession } from '../shell/src/local-agent/roam-routes'
import { createRoamTurns } from '../shell/src/local-agent/roam-turns'
import { GROUP_ORDER_MS, GROUP_START_MS } from '../shell/src/local-agent/roam-group'
import { createLocalAgent } from '../shell/src/local-agent/service'
import { openLocalAgentStore } from '../shell/src/local-agent/store'
import { derivePiDeviceIdentity } from '../shell/src/pi-device/identity'
import { deriveLocalPiDevicePairing } from '../shell/src/pi-device/local-pairing'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const base = '/v1/workspaces/wrk_personal'
const until = async (what: () => unknown) => {
  for (let tries = 0; tries < 400; tries += 1) {
    if (await what()) return
    await Bun.sleep(5)
  }
  throw new Error('it did not happen')
}

/** Roam: it takes a message once by its request id, and runs whatever it is given. */
function fakeRoam() {
  type Message = {
    id: string
    session: string
    text: string
    state: RoamTurnState
    tell: () => void
  }
  const roam = {
    up: true,
    /** Set to keep Roam from saying whether it has a model, so a prepare stays on its way. */
    gate: undefined as Promise<void> | undefined,
    sessions: [] as { id: string; requestId: string }[],
    messages: [] as Message[],
    stops: [] as string[],
    end(id: string, state: RoamTurnState) {
      const message = roam.messages.find((each) => each.id === id)!
      message.state = state
      message.tell()
    },
  }
  const session: RoamSession = {
    async call(op, input) {
      const { requestId } = input as { requestId: string }
      if (op === 'turns.stop') {
        const message = roam.messages.find(({ id }) => id === requestId)
        if (!message) return { error: { code: 'not_found', reason: 'not_sent' } }
        if (message.state.state === 'working') {
          roam.stops.push(requestId)
          roam.end(requestId, { state: 'stopped', entry: 1 })
        }
        return { ok: message.state }
      }
      expect(op).toBe('turns.create')
      let chat = roam.sessions.find((each) => each.requestId === requestId)
      if (!chat) {
        chat = { id: `chat-${roam.sessions.length + 1}`, requestId }
        roam.sessions.push(chat)
      }
      return { ok: { session: chat.id, conversation: 'main' } }
    },
    watch(op, input, { event, end }) {
      if (!roam.up) {
        queueMicrotask(() => end({ code: 'unavailable' }))
        return () => {}
      }
      if (op === 'setup.status') {
        const model = { provider: 'p', model: 'm', thinking: 'off', offered: true }
        void Promise.resolve(roam.gate).then(() => event({ ready: true, model }))
        return () => {}
      }
      expect(op).toBe('turns.run')
      const asked = input as { session: string; text: string; requestId: string }
      let message = roam.messages.find(({ id }) => id === asked.requestId)
      if (!message) {
        message = {
          id: asked.requestId,
          session: asked.session,
          text: asked.text,
          state: { state: 'working', entry: 1 },
          tell: () => {},
        }
        roam.messages.push(message)
      }
      const mine = message
      mine.tell = () => event({ type: 'state', ...mine.state })
      queueMicrotask(() => mine.tell())
      return () => {
        mine.tell = () => {}
      }
    },
  }
  return { roam, session }
}

async function setup(names: readonly string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'roam-group-'))
  dirs.push(dir)
  const seed = Buffer.alloc(32, 7)
  const identity = derivePiDeviceIdentity(seed)
  const pairing = deriveLocalPiDevicePairing(seed, identity)
  const store = openLocalAgentStore(join(dir, 'store.sqlite'))
  const { roam, session } = fakeRoam()
  const clock = { ahead: 0 }
  const now = () => new Date(Date.now() + clock.ahead)
  const start = () =>
    createLocalAgent({
      store,
      now,
      scope: () => ({ identity, pairing }),
      host: () => undefined,
      roamTurns: {
        ...createRoamTurns({
          dir: join(dir, 'roam-turns'),
          session: () => session,
          current: () => 'home',
          now,
          retryMs: 5,
        }),
        available: () => true,
      },
    })
  const context = { local: start(), roam, store, clock, start, agents: [] as string[], group: '' }
  const { lead } = (await call(context, 'GET', '/agents/lead')).body
  context.agents.push(lead.id)
  for (const name of names)
    context.agents.push(
      (await call(context, 'POST', '/agents', { name, roleSummary: 'Helps.' })).body.agent.id
    )
  const agents = context.agents.map((agentId) => ({ agentId, workspaceId: 'wrk_personal' }))
  const body = { kind: 'group', title: 'Launch', selection: { humans: [], agents } }
  context.group = (await call(context, 'POST', '/channels', body, 'group')).body.channel.id
  return context
}
type Context = Awaited<ReturnType<typeof setup>>

async function call(
  context: Pick<Context, 'local'>,
  method: string,
  path: string,
  body?: unknown,
  key?: string
) {
  const result = await context.local.request({
    method,
    path: `${base}${path}`,
    ...(key ? { headers: { 'Idempotency-Key': key } } : {}),
    ...(body === undefined ? {} : { body }),
  })
  if (!result.handled) throw new Error(`unhandled ${method} ${path}`)
  return result as { handled: true; status: number; body: any }
}

/** The person writes to some of the group's agents; answers their turns in the order named. */
async function write(context: Context, id: string, text: string, agentIds: readonly string[]) {
  const sent = await call(
    context,
    'POST',
    `/channels/${context.group}/messages`,
    {
      messageId: id,
      bodySealed: await context.local.content.seal(id, 'body', text),
      mentions: [],
      groupAddressRequest: { schemaVersion: 'group-address/v1', agentIds },
    },
    id
  )
  expect(sent.status).toBe(201)
  return agentIds.map(
    (agentId) =>
      context.store
        .channelLeadTurns(context.group, 50)
        .find((turn) => turn.messageId === id && turn.agentId === agentId)!.intentId
  )
}
const stateOf = (context: Context, id: string) => context.store.leadTurn(id)!.status as any
const step = (context: Context, method: string, ...args: unknown[]) =>
  context.local.invoke('turns', method, args) as Promise<any>
/** What the open window does for a message just sent: every turn is prepared, and started if ready. */
const press = (context: Context, ids: readonly string[]) =>
  Promise.all(
    ids.map(async (id) => {
      const { leadTurn, machineQueue } = await step(context, 'prepare', id)
      if (leadTurn.state === 'prepared' && !machineQueue) await step(context, 'start', id, leadTurn)
    })
  )
const asked = (context: Context) => context.roam.messages.map(({ id }) => id)
/** Roam has the message, and the turn says so. */
const arrived = (context: Context, id: string) =>
  until(() => stateOf(context, id).dispatchId && asked(context).includes(id))
const answer = (context: Context, id: string, text: string) =>
  context.roam.end(id, { state: 'answered', text, entry: 1 })
const textOf = (context: Context, id: string) =>
  context.roam.messages.find((message) => message.id === id)!.text
const stop = (context: Context, message: string, agentId: string) =>
  call(context, 'POST', `/channels/${context.group}/turns/turn:${message}:${agentId}:1/cancel`)
const settled = (context: Context, id: string) =>
  until(() => ['completed', 'failed', 'cancelled'].includes(stateOf(context, id).state))

describe("a group's agents on Pi Roam", () => {
  test('answer in the order the message names them, each once, reading the answers before', async () => {
    const context = await setup(['Researcher', 'Writer'])
    const [octy, researcher, writer] = context.agents as [string, string, string]
    const ids = await write(context, 'm1', 'Plan the launch', [writer, octy, researcher])
    await press(context, ids)
    await until(() => asked(context).length === 1)
    expect(asked(context)).toEqual([ids[0]!])
    expect(stateOf(context, ids[1]!)).toMatchObject({
      state: 'blocked',
      reasonCode: 'CONVERSATION_BUSY',
    })
    // Nothing asks for the next turns again: the window may be closed.
    answer(context, ids[0]!, 'Start on Monday.')
    await until(() => asked(context).length === 2)
    answer(context, ids[1]!, 'Agreed.')
    await until(() => asked(context).length === 3)
    answer(context, ids[2]!, 'Two sources.')
    await settled(context, ids[2]!)
    expect(asked(context)).toEqual(ids)
    expect(new Set(context.roam.messages.map(({ session }) => session)).size).toBe(3)
    expect(textOf(context, ids[0]!)).not.toContain('Start on Monday.')
    expect(textOf(context, ids[1]!)).toContain('Writer: Start on Monday.')
    expect(textOf(context, ids[2]!)).toContain('Writer: Start on Monday.')
    expect(textOf(context, ids[2]!)).toContain('Agreed.')
    expect(textOf(context, ids[2]!)).toEndWith('Plan the launch')
    const { turns } = (await call(context, 'GET', `/channels/${context.group}/turns`)).body
    expect(turns.map(({ state }: any) => state)).toEqual(['responded', 'responded', 'responded'])
  })

  test('are told each thing once, also what was said to others and what a stopped turn missed', async () => {
    const context = await setup(['Researcher'])
    const [octy, researcher] = context.agents as [string, string]
    const first = await write(context, 'm1', 'Question one', [octy, researcher])
    await press(context, first)
    await until(() => asked(context).length === 1)
    answer(context, first[0]!, 'Octy one.')
    await until(() => asked(context).length === 2)
    answer(context, first[1]!, 'Researcher one.')
    await settled(context, first[1]!)
    // Stopped before it answered: what it was told may never have arrived.
    const [stopped] = await write(context, 'm2', 'Question two', [researcher])
    await press(context, [stopped!])
    await until(() => asked(context).length === 3)
    await arrived(context, stopped!)
    await stop(context, 'm2', researcher)
    await settled(context, stopped!)
    const [last] = await write(context, 'm3', 'Question three', [researcher])
    await press(context, [last!])
    await until(() => asked(context).length === 4)
    const text = textOf(context, last!)
    expect(text).toContain('Person: Question two')
    for (const known of ['Question one', 'Octy one.', 'Researcher one.'])
      expect(text).not.toContain(known)
    // The agent's own instructions were said with its first message.
    expect(textOf(context, first[1]!)).toContain('an agent the person created')
    expect(text).not.toContain('an agent the person created')
  })

  test("two messages sent at once: one agent takes them in turn, another agent's run beside", async () => {
    const context = await setup(['Researcher'])
    const [octy, researcher] = context.agents as [string, string]
    const [one] = await write(context, 'm1', 'First', [octy])
    const [two] = await write(context, 'm2', 'Second', [octy])
    const [beside] = await write(context, 'm3', 'Third', [researcher])
    await press(context, [two!, one!, beside!])
    await until(() => asked(context).length === 2)
    expect(asked(context).toSorted()).toEqual([one!, beside!].toSorted())
    answer(context, one!, 'Done.')
    await until(() => asked(context).length === 3)
    expect(asked(context).at(-1)).toBe(two!)
  })

  test('one that fails, is refused or never starts does not keep the others from answering', async () => {
    const context = await setup(['Researcher'])
    const [octy, researcher] = context.agents as [string, string]
    const failing = await write(context, 'm1', 'One', [octy, researcher])
    await press(context, failing)
    await until(() => asked(context).length === 1)
    context.roam.end(failing[0]!, { state: 'failed', reason: 'spend_limit_reached', entry: 1 })
    await until(() => asked(context).length === 2)
    answer(context, failing[1]!, 'Fine.')
    await settled(context, failing[1]!)

    const [, second] = await write(context, 'm2', 'Two', [octy, researcher])
    await press(context, [second!])
    expect(asked(context)).toHaveLength(2)
    context.clock.ahead = GROUP_START_MS + 1_000
    await press(context, [second!])
    await until(() => asked(context).length === 3)
  })

  test('one that takes long is not waited for until the others can no longer answer', async () => {
    const context = await setup(['Researcher'])
    const ids = await write(context, 'm1', 'One', context.agents)
    await press(context, ids)
    await until(() => asked(context).length === 1)
    context.clock.ahead = GROUP_ORDER_MS + 1_000
    await press(context, [ids[1]!])
    await until(() => asked(context).length === 2)
  })

  test('go on after a restart, each still answering once', async () => {
    const context = await setup(['Researcher'])
    const ids = await write(context, 'm1', 'One', context.agents)
    await press(context, ids)
    await arrived(context, ids[0]!)
    context.local = context.start()
    await call(context, 'GET', '/channels')
    answer(context, ids[0]!, 'Still here.')
    await until(() => asked(context).length === 2)
    answer(context, ids[1]!, 'So am I.')
    await settled(context, ids[1]!)
    expect(asked(context)).toEqual(ids)
  })

  test('keep their place while Roam is away', async () => {
    const context = await setup(['Researcher'])
    const ids = await write(context, 'm1', 'One', context.agents)
    await press(context, ids)
    await arrived(context, ids[0]!)
    context.roam.up = false
    answer(context, ids[0]!, 'Done.')
    await settled(context, ids[0]!)
    await Bun.sleep(50)
    expect(stateOf(context, ids[1]!)).toMatchObject({
      state: 'blocked',
      reasonCode: 'CONVERSATION_BUSY',
    })
    context.roam.up = true
    await step(context, 'status', ids[1]!, stateOf(context, ids[1]!))
    await press(context, [ids[1]!])
    await until(() => asked(context).length === 2)
  })
})

describe('stopping a group on Pi Roam', () => {
  test('one agent: the next goes on; one that waits is never sent', async () => {
    const context = await setup(['Researcher', 'Writer'])
    const [octy, researcher] = context.agents as [string, string]
    const ids = await write(context, 'm1', 'One', context.agents)
    await press(context, ids)
    await arrived(context, ids[0]!)
    expect((await stop(context, 'm1', researcher)).body.turn.state).toBe('cancelled')
    expect((await stop(context, 'm1', octy)).body.runtimeCancelRequested).toBe(true)
    await until(() => asked(context).length === 2)
    expect(asked(context)).toEqual([ids[0]!, ids[2]!])
    expect(context.roam.stops).toEqual([ids[0]!])
  })

  test('all of them: the one answering stops and none of the others starts', async () => {
    const context = await setup(['Researcher', 'Writer'])
    const ids = await write(context, 'm1', 'One', context.agents)
    await press(context, ids)
    await arrived(context, ids[0]!)
    const { status, body } = await call(context, 'POST', `/channels/${context.group}/turns/cancel`)
    expect(status).toBe(200)
    expect(body.turns).toHaveLength(3)
    for (const id of ids) await settled(context, id)
    await Bun.sleep(50)
    expect(asked(context)).toEqual([ids[0]!])
    expect(context.roam.stops).toEqual([ids[0]!])
    expect(ids.map((id) => stateOf(context, id).state)).toEqual(Array(3).fill('cancelled'))
  })

  test('a stop while the turn is being prepared holds, and a late start does nothing', async () => {
    const context = await setup([])
    const [id] = await write(context, 'm1', 'One', context.agents)
    const open = Promise.withResolvers<void>()
    context.roam.gate = open.promise
    const preparing = step(context, 'prepare', id!)
    const stopping = stop(context, 'm1', context.agents[0]!)
    await Bun.sleep(20)
    open.resolve()
    const { leadTurn } = await preparing
    expect((await stopping).body.turn.state).toBe('cancelled')
    await step(context, 'start', id!, leadTurn)
    await step(context, 'prepare', id!)
    await Bun.sleep(20)
    expect(stateOf(context, id!).state).toBe('cancelled')
    expect(asked(context)).toEqual([])
  })

  test('an agent taken out of ADEA while it waits does not answer', async () => {
    const context = await setup(['Researcher'])
    const ids = await write(context, 'm1', 'One', context.agents)
    await press(context, ids)
    await arrived(context, ids[0]!)
    const { status } = await call(context, 'DELETE', `/agents/${context.agents[1]}`)
    expect(status).toBeLessThan(300)
    answer(context, ids[0]!, 'Done.')
    await settled(context, ids[1]!)
    expect(asked(context)).toEqual([ids[0]!])
  })
})
