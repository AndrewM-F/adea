// ADEA's own turns on this computer's Pi Roam: the real store, service and turn driver over a
// stand-in Roam that takes each message once, as the bridge does.
import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { RoamRequest } from '../../../packages/types/src/roam/inbox'
import type { RoamEntry } from '../../../packages/types/src/roam/conversation'
import type { RoamAgentRow } from '../../../packages/types/src/roam/sessions'
import type { RoamTurnEvent, RoamTurnState } from '../../../packages/types/src/roam/turns'
import {
  decodeLeadApprovalAnswerResult,
  decodeLeadQuestionAnswerResult,
} from '../../../packages/api-client/src/relay-lead'
import { decodeRuntimeEvent } from '../../../packages/types/src/dev-runtime-event'
import { createPeerDevRuntimeHost } from '../shell/src/dev-runtime/peer/peer-host'
import type { RoamSession } from '../shell/src/local-agent/roam-routes'
import { createRoamTurns, type RoamTurns } from '../shell/src/local-agent/roam-turns'
import { createLocalAgent } from '../shell/src/local-agent/service'
import { openLocalAgentStore } from '../shell/src/local-agent/store'
import { createPairedRoamTurns } from '../shell/src/pi-device/direct-roam'
import { derivePiDeviceIdentity } from '../shell/src/pi-device/identity'
import { deriveLocalPiDevicePairing } from '../shell/src/pi-device/local-pairing'

const MACHINE = '0b0e7a52-6c0f-4d0a-9a55-0d5d3a1c2f10'
const dirs: string[] = []
const doors: (() => void)[] = []
afterEach(() => {
  for (const close of doors.splice(0)) close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const base = '/v1/workspaces/wrk_personal'
const until = async (what: () => unknown) => {
  for (let tries = 0; tries < 1_000; tries += 1) {
    if (await what()) return
    await Bun.sleep(5)
  }
  throw new Error('it did not happen')
}

/** Roam as the bridge serves it. A chat and a message are known by their request id, and made once. */
function fakeRoam() {
  type Message = {
    session: string
    text: string
    state: RoamTurnState
    before: RoamTurnEvent[]
    watchers: Set<(event: RoamTurnEvent) => void>
  }
  const roam = {
    up: true,
    usable: true,
    /** An app of before turns ran there. */
    loseNextCreate: false,
    sessions: [] as { id: string; name: string; requestId: string }[],
    removed: new Set<string>(),
    messages: new Map<string, Message>(),
    asks: 0,
    stops: [] as string[],
    said: [] as { op: string; input: any }[],
    settled: new Map<string, RoamRequest>(),
    ends: new Set<() => void>(),
    /** The subagents of the one session a test looks at, and what each conversation holds. */
    agents: [] as (RoamAgentRow & { archived?: true })[],
    entries: new Map<string, RoamEntry[]>(),
    cancelled: [] as string[],
    /** The model that new sessions start with, what is offered, and the model of each session. */
    standard: { provider: 'p', model: 'm', thinking: 'off' } as object,
    providers: [
      {
        id: 'p',
        name: 'P',
        available: true,
        models: [{ id: 'm', name: 'M', reasoning: false, contextWindow: 1 }],
      },
      {
        id: 'Own Server',
        name: 'Own Server',
        available: true,
        models: [
          { id: 'deep/r1', name: 'R1', reasoning: true, contextWindow: 1 },
          { id: '@odd/name', name: 'Odd', reasoning: false, contextWindow: 1 },
        ],
      },
    ],
    models: new Map<string, object>(),
    /** The bridge ends, as the desktop reports it. */
    breakOff() {
      for (const end of roam.ends) end()
    },
    show(id: string, event: RoamTurnEvent) {
      const message = roam.messages.get(id)!
      // The bridge tells whoever joins what there is, not how it came.
      if (event.type === 'progress' && !event.append) message.before.push(event)
      if (event.type === 'requests')
        message.before = [...message.before.filter(({ type }) => type !== 'requests'), event]
      for (const watcher of message.watchers) watcher(structuredClone(event))
    },
    tell(id: string, state: RoamTurnState) {
      const message = roam.messages.get(id)!
      message.state = state
      for (const watcher of message.watchers) watcher({ type: 'state', ...state })
    },
  }
  const down = { error: { code: 'unavailable' } }
  const session: RoamSession = {
    async call(op, raw) {
      if (!roam.up) return down
      const input = raw as any
      if (op === 'turns.create') {
        const known = roam.sessions.find(({ requestId }) => requestId === input.requestId)
        if (known && roam.removed.has(known.id))
          return { error: { code: 'not_found', reason: 'session_gone' } }
        const id = known?.id ?? `chat-${roam.sessions.length + 1}`
        if (!known) roam.sessions.push({ id, name: input.name, requestId: input.requestId })
        if (roam.loseNextCreate) {
          roam.loseNextCreate = false
          return { error: { code: 'conflict', reason: 'outcome_unknown' } }
        }
        return { ok: { session: id, conversation: 'main' } }
      }
      if (op === 'turns.stopSubagent') {
        roam.cancelled.push(input.conversation)
        return { ok: null }
      }
      if (op === 'conversation.entries') {
        const all = roam.entries.get(input.conversation) ?? []
        const older = all.filter(({ id }) => id < (input.before ?? Infinity))
        const entries = older.slice(-2)
        const before = older.length > 2 ? { before: entries[0]!.id } : {}
        return { ok: structuredClone({ entries, ...before }) }
      }
      if (op === 'sessions.models')
        return { ok: { complete: true, providers: structuredClone(roam.providers) } }
      if (op === 'setup.setModel') {
        roam.standard = input
        return { ok: { model: input } }
      }
      if (op === 'sessions.setModel') {
        const { session: of, conversation } = input
        roam.models.set(conversation ? `${of}/${conversation}` : of, input.model)
        return { ok: null }
      }
      if (op === 'turns.status') return { error: { code: 'not_found', reason: 'not_sent' } }
      if (op === 'turns.stop') {
        const message = roam.messages.get(input.requestId)
        if (!message) return { error: { code: 'not_found', reason: 'not_sent' } }
        if (message.state.state === 'working' || message.state.state === 'waiting') {
          roam.stops.push(input.requestId)
          roam.tell(input.requestId, { state: 'stopped', entry: 1 })
        }
        return { ok: message.state }
      }
      roam.said.push({ op, input })
      if (op === 'conversation.send') return { ok: null }
      const request = roam.settled.get(input.request)!
      if (op === 'inbox.read') return { ok: request }
      return { ok: { accepted: true, request } }
    },
    watch(op, input, { event, end }) {
      if (!roam.up) {
        queueMicrotask(() => end(down.error))
        return () => {}
      }
      if (op === 'setup.status') {
        const model = { ...roam.standard, offered: roam.usable }
        queueMicrotask(() => event({ ready: false, model: null }))
        queueMicrotask(() => event({ ready: true, model }))
        return () => {}
      }
      if (op === 'sessions.agent') {
        const rows = (archived?: true) =>
          roam.agents.filter((row) => row.archived === archived).map((row) => structuredClone(row))
        const model = roam.models.get(`${(input as any).session}/main`) ?? null
        queueMicrotask(() => event({ model, subagents: rows(), archivedSubagents: rows(true) }))
        return () => {}
      }
      if (op === 'conversation.watch') {
        const { conversation } = input as any
        const timer = setInterval(
          () => event({ type: 'change', entries: roam.entries.get(conversation) ?? [] }),
          5
        )
        return () => clearInterval(timer)
      }
      expect(op).toBe('turns.run')
      roam.asks += 1
      const { session: to, text, requestId, onCancel } = input as any
      expect(onCancel).toBe('leave')
      const message: Message = roam.messages.get(requestId) ?? {
        session: to,
        text,
        state: { state: 'working', entry: 1 },
        before: [],
        watchers: new Set(),
      }
      expect(message.text).toBe(text)
      roam.messages.set(requestId, message)
      // The model it is answered with stays the conversation's own.
      const own = `${to}/main`
      roam.models.set(own, roam.models.get(own) ?? roam.models.get(to) ?? roam.standard)
      message.watchers.add(event)
      const broken = () => {
        roam.ends.delete(broken)
        message.watchers.delete(event)
        end({ code: 'unavailable', reason: 'bridge_ended' })
      }
      roam.ends.add(broken)
      queueMicrotask(() => {
        for (const earlier of message.before) event(structuredClone(earlier))
        event({ type: 'state', ...message.state })
      })
      return () => message.watchers.delete(event)
    },
  }
  return { roam, session }
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'roam-turns-'))
  dirs.push(dir)
  const seed = Buffer.alloc(32, 7)
  const identity = derivePiDeviceIdentity(seed)
  const pairing = deriveLocalPiDevicePairing(seed, identity)
  const store = openLocalAgentStore(join(dir, 'store.sqlite'))
  const { roam, session } = fakeRoam()
  const state = { workspace: 'home' as string | undefined, begun: 0 }
  const turnsDir = join(dir, 'roam-turns')
  // A machine paired directly: its own Roam, behind the same door a real one has.
  const there = fakeRoam()
  const machine = { chosen: false, on: true, usable: true }
  const door = createPeerDevRuntimeHost({
    scope: { accountId: 'a', workspaceId: 'w', runtimeNodeId: 'n' },
    label: () => 'Server',
    dispatch: () => Promise.reject(new Error('Roam never reaches the Dev Runtime')),
    roam: () => (machine.on ? there.session : undefined),
    granted: () => true,
  })
  doors.push(() => door.detach())
  let turns!: RoamTurns
  const start = () =>
    createLocalAgent({
      store,
      scope: () => ({ identity, pairing }),
      host: () => undefined,
      direct: {
        chosen: () => (machine.chosen ? { kind: 'direct', id: MACHINE } : { kind: 'local' }),
        machines: () => [{ id: MACHINE, name: 'Server', usable: machine.usable }],
      },
      roamTurns: {
        ...(turns = createRoamTurns({
          dir: turnsDir,
          session: (workspace) => (workspace === 'home' ? session : undefined),
          current: () => state.workspace,
          retryMs: 5,
          gatherMs: 5,
        })),
        available: () => true,
        begin: () => {
          state.begun += 1
        },
        paired: createPairedRoamTurns({
          dir: join(dir, 'roam-turns-paired'),
          machines: {
            usable: () => machine.usable,
            peerDev: async (_id, request) => ({
              kind: 'answered',
              ...(await door(request, {
                peerId: 'desk',
                peerLabel: 'Desk',
                access: 'full',
                own: true,
              })),
            }),
          },
        }),
      },
    })
  const context = {
    local: start(),
    roam,
    there: there.roam,
    machine,
    state,
    store,
    turnsDir,
    turns: () => turns,
    restart: () => {},
    /** The turn was answered before this computer had Roam. */
    before(id: string, was: string) {
      const kept = new Database(join(dir, 'store.sqlite'))
      kept.run('UPDATE lead_turns SET host = NULL WHERE intent_id = ?', [id])
      kept.close()
      store.saveLeadTurnStatus(id, {
        ...store.leadTurn(id)!.status,
        dispatchId: 'old-1',
        state: was,
      })
    },
  }
  // What the process followed is gone with it; the files are not.
  context.restart = () => {
    for (const message of roam.messages.values()) message.watchers.clear()
    context.local = start()
  }
  return context
}
type Context = ReturnType<typeof setup>

async function call(context: Context, method: string, path: string, body?: unknown, key?: string) {
  const result = await context.local.request({
    method,
    path: `${base}${path}`,
    ...(key ? { headers: { 'Idempotency-Key': key } } : {}),
    ...(body === undefined ? {} : { body }),
  })
  if (!result.handled) throw new Error(`unhandled ${method} ${path}`)
  return result as { handled: true; status: number; body: any }
}
async function direct(context: Context) {
  const { lead } = (await call(context, 'GET', '/agents/lead')).body
  const { status, body } = await call(
    context,
    'POST',
    '/channels',
    { kind: 'direct_agent', agentId: lead.id },
    'direct-1'
  )
  expect(status).toBeLessThan(300)
  return body.channel ?? body
}
async function send(context: Context, channelId: string, id: string, text: string, extra = {}) {
  const sent = await call(
    context,
    'POST',
    `/channels/${channelId}/messages`,
    {
      messageId: id,
      bodySealed: await context.local.content.seal(id, 'prompt', text),
      mentions: [],
      leadTurn: true,
      ...extra,
    },
    id
  )
  expect(sent.status).toBe(201)
  return sent
}

const turnOf = (context: Context, intentId: string) =>
  context.store.leadTurn(intentId)!.status as Record<string, any>
const step = (context: Context, method: string, ...args: unknown[]) =>
  context.local.invoke('turns', method, args) as Promise<any>
/** The person presses send: the turn is prepared and started. */
async function run(context: Context, id: string) {
  const prepared = await step(context, 'prepare', id)
  expect(prepared.leadTurn).toMatchObject({ state: 'prepared' })
  const started = await step(context, 'start', id, prepared.leadTurn)
  expect(started.leadTurn.dispatchId).toBeString()
  await until(() => context.roam.messages.get(id))
}
const read = async (context: Context, id: string) =>
  (await step(context, 'status', id, turnOf(context, id))).leadTurn
async function answered(context: Context, channelId: string) {
  const { messages } = (await call(context, 'GET', `/channels/${channelId}/messages?limit=50`)).body
  const agents = messages.filter((message: any) => message.sender.kind === 'agent')
  return Promise.all(agents.map((message: any) => context.local.content.open(message.bodySealed)))
}

/** A group of the lead and one more agent, with a first message to both. */
async function askGroup(context: Context) {
  const { lead } = (await call(context, 'GET', '/agents/lead')).body
  const { agent } = (
    await call(context, 'POST', '/agents', { name: 'Researcher', roleSummary: 'Finds sources.' })
  ).body
  const agents = [lead, agent].map(({ id }) => ({ agentId: id, workspaceId: 'wrk_personal' }))
  const { channel } = (
    await call(
      context,
      'POST',
      '/channels',
      { kind: 'group', title: 'Launch', selection: { humans: [], agents } },
      'group-1'
    )
  ).body
  await send(context, channel.id, 'ask', 'Who starts?', {
    leadTurn: undefined,
    groupAddressRequest: {
      schemaVersion: 'group-address/v1',
      agentIds: agents.map(({ agentId }) => agentId),
    },
  })
  return channel
}

describe("an agent's turn on Pi Roam", () => {
  test('is sent once and its answer joins the conversation', async () => {
    const context = setup()
    const channel = await direct(context)
    await send(context, channel.id, 'one', 'Plan the day')
    expect(context.store.leadTurn('one')!.host).toBe('pi-roam')
    await run(context, 'one')
    const message = context.roam.messages.get('one')!
    expect(message.text).toEndWith('Plan the day')
    await until(async () => (await read(context, 'one')).state === 'running')
    context.roam.tell('one', { state: 'answered', text: 'Tea first.', entry: 1, answer: 3 })
    await until(async () => (await read(context, 'one')).state === 'completed')
    expect(JSON.stringify(await answered(context, channel.id))).toContain('Tea first.')
    expect(context.roam.asks).toBe(1)
    // Neither the prompt nor the answer is kept in the open.
    for (const name of readdirSync(context.turnsDir)) {
      const kept = readFileSync(join(context.turnsDir, name), 'utf8')
      expect(kept).not.toContain('Plan the day')
      expect(kept).not.toContain('Tea first.')
    }
  })

  test('tells its answer and its end as events the app accepts', async () => {
    const context = setup()
    const channel = await direct(context)
    await send(context, channel.id, 'one', 'Hello')
    await run(context, 'one')
    const { dispatchId } = turnOf(context, 'one')
    const request = { dispatchId, messageId: 'one', afterSeq: 0, waitMs: 5_000 }
    const page = context.local.invoke('events', 'leadTurnEvents', [request]) as Promise<any>
    context.roam.tell('one', { state: 'answered', text: 'Hi.', entry: 1, answer: 3 })
    const { events, nextSeq, complete } = await page
    expect(events.map(({ kind }: any) => kind)).toEqual(['turn.assistant_message', 'run.completed'])
    expect([nextSeq, complete]).toEqual([2, true])
    for (const event of events)
      expect(() => decodeRuntimeEvent(event, { source: 'native' })).not.toThrow()
  })

  test('keeps one session for each conversation, and gives instructions once', async () => {
    const context = setup()
    const channel = await direct(context)
    for (const [id, text] of [
      ['one', 'First'],
      ['two', 'Second'],
    ] as const) {
      await send(context, channel.id, id, text)
      await run(context, id)
      context.roam.tell(id, { state: 'answered', text: 'ok', entry: 1, answer: 3 })
      await until(async () => (await read(context, id)).state === 'completed')
    }
    expect(context.roam.sessions).toHaveLength(1)
    const [first, second] = [...context.roam.messages.values()]
    expect(first!.text).toEndWith('First')
    expect(second!.text).toBe('Second')
  })

  test('finds the session again when the answer to making it was lost', async () => {
    const context = setup()
    const channel = await direct(context)
    context.roam.loseNextCreate = true
    await send(context, channel.id, 'one', 'Hello')
    await run(context, 'one')
    expect(context.roam.sessions).toHaveLength(1)
  })

  test('goes on after a restart without being sent twice', async () => {
    const context = setup()
    const channel = await direct(context)
    await send(context, channel.id, 'one', 'Hello')
    await run(context, 'one')
    await until(async () => (await read(context, 'one')).state === 'running')
    context.restart()
    await read(context, 'one')
    await until(() => context.roam.asks === 2)
    context.roam.tell('one', { state: 'answered', text: 'Still here.', entry: 1, answer: 3 })
    await until(async () => (await read(context, 'one')).state === 'completed')
    expect(context.roam.messages.size).toBe(1)
    expect(JSON.stringify(await answered(context, channel.id))).toContain('Still here.')
  })

  test('goes on when the way to Roam breaks while it is answered', async () => {
    const context = setup()
    const channel = await direct(context)
    await send(context, channel.id, 'one', 'Hello')
    await run(context, 'one')
    await until(async () => (await read(context, 'one')).state === 'running')
    context.roam.breakOff()
    await until(() => context.roam.asks > 1)
    context.roam.tell('one', { state: 'answered', text: 'Back.', entry: 1, answer: 3 })
    await until(async () => (await read(context, 'one')).state === 'completed')
  })

  test("a person's stop stops it in Roam, and a stop nobody asked for reads as interrupted", async () => {
    const context = setup()
    const channel = await direct(context)
    await send(context, channel.id, 'one', 'Hello')
    await run(context, 'one')
    await until(async () => (await read(context, 'one')).state === 'running')
    await step(context, 'cancel', 'one', turnOf(context, 'one'))
    await until(async () => (await read(context, 'one')).state === 'cancelled')
    expect(context.roam.stops).toEqual(['one'])

    await send(context, channel.id, 'two', 'Again')
    await run(context, 'two')
    context.roam.tell('two', { state: 'stopped', entry: 1 })
    await until(async () => (await read(context, 'two')).state === 'failed')
    expect(turnOf(context, 'two').reasonCode).toBe('RUN_INTERRUPTED')
  })

  test('stopped before Roam took it, it is never sent', async () => {
    const context = setup()
    const channel = await direct(context)
    await send(context, channel.id, 'one', 'Hello')
    const { leadTurn } = await step(context, 'prepare', 'one')
    context.roam.up = false
    await step(context, 'start', 'one', leadTurn)
    await step(context, 'cancel', 'one', turnOf(context, 'one'))
    context.roam.up = true
    await until(async () => (await read(context, 'one')).state === 'cancelled')
    expect(context.roam.asks).toBe(0)
  })

  test('nothing runs while Roam is away or has no model, and it can be tried again', async () => {
    const context = setup()
    const channel = await direct(context)
    await send(context, channel.id, 'one', 'Hello')
    context.roam.up = false
    const away = (await step(context, 'prepare', 'one')).leadTurn
    expect(away).toMatchObject({ state: 'blocked', reasonCode: 'RUNTIME_UNAVAILABLE' })
    context.roam.up = true
    context.roam.usable = false
    const without = (await step(context, 'prepare', 'one')).leadTurn
    expect(without).toMatchObject({ reasonCode: 'MODEL_NOT_READY' })
    expect(without.readinessReason).toBe('MODEL_UNAVAILABLE')
    context.roam.usable = true
    await run(context, 'one')
  })

  test('goes on in a new session when the old one was removed in Roam', async () => {
    const context = setup()
    const channel = await direct(context)
    for (const id of ['one', 'two']) {
      await send(context, channel.id, id, 'Hello')
      await run(context, id)
      context.roam.tell(id, { state: 'answered', text: 'ok', entry: 1, answer: 3 })
      await until(async () => (await read(context, id)).state === 'completed')
      context.roam.removed.add('chat-1')
    }
    expect(context.roam.messages.get('two')!.session).toBe('chat-2')
  })

  test('a failure keeps its reason', async () => {
    const context = setup()
    const channel = await direct(context)
    await send(context, channel.id, 'one', 'Hello')
    await run(context, 'one')
    context.roam.tell('one', { state: 'failed', entry: 1, reason: 'spend_limit_reached' })
    await until(async () => (await read(context, 'one')).state === 'failed')
    expect(turnOf(context, 'one').reasonCode).toBe('SPEND_CAP_REACHED')
  })

  test('a model that only thought up to its length limit says so instead of an empty answer', async () => {
    const context = setup()
    const channel = await direct(context)
    for (const [id, text] of [
      ['one', ''],
      ['two', 'As far as it'],
    ] as const) {
      await send(context, channel.id, id, 'Hello')
      await run(context, id)
      context.roam.show(id, {
        type: 'progress',
        entries: [{ id: 2, type: 'answer', parts: [], stop: 'length', model: 'm' }],
      })
      context.roam.tell(id, { state: 'answered', text, entry: 1, answer: 2 })
      await until(async () => ['failed', 'completed'].includes((await read(context, id)).state))
    }
    expect(turnOf(context, 'one')).toMatchObject({ state: 'failed', reasonCode: 'ANSWER_TOO_LONG' })
    expect(turnOf(context, 'two').state).toBe('completed')
  })
})

describe('where a conversation goes on', () => {
  test('a chat from before Roam goes on there, and is told once what was said', async () => {
    const context = setup()
    const channel = await direct(context)
    await send(context, channel.id, 'one', 'My cat is called Miso')
    context.before('one', 'completed')
    for (const [id, text] of [
      ['three', 'What is my cat called?'],
      ['four', 'Thanks'],
    ] as const) {
      await send(context, channel.id, id, text)
      expect(context.store.leadTurn(id)!.host).toBe('pi-roam')
      await run(context, id)
      context.roam.tell(id, { state: 'answered', text: 'Miso.', entry: 1, answer: 3 })
      await until(async () => (await read(context, id)).state === 'completed')
    }
    const told = (id: string) => context.roam.messages.get(id)!.text
    expect(told('three')).toContain('My cat is called Miso')
    expect(told('three')).toEndWith('What is my cat called?')
    expect(told('four')).toBe('Thanks')
  })

  test('a group from before Roam goes on there, and each agent is told what was said', async () => {
    const context = setup()
    const channel = await askGroup(context)
    const before = context.store.channelLeadTurns(channel.id, 10)
    for (const { intentId } of before) context.before(intentId, 'completed')
    await send(context, channel.id, 'again', 'And then?', {
      leadTurn: undefined,
      groupAddressRequest: {
        schemaVersion: 'group-address/v1',
        agentIds: before.map(({ agentId }) => agentId),
      },
    })
    const turns = context.store.channelLeadTurns(channel.id, 2).toReversed()
    for (const { intentId, host } of turns) {
      expect(host).toBe('pi-roam')
      await run(context, intentId)
      context.roam.tell(intentId, { state: 'answered', text: 'Me.', entry: 1 })
      await until(async () => (await read(context, intentId)).state === 'completed')
      expect(context.roam.messages.get(intentId)!.text).toContain('Who starts?')
    }
  })

  test('the workspace it began in, also while another is open', async () => {
    const context = setup()
    const channel = await direct(context)
    await send(context, channel.id, 'one', 'Hello')
    await run(context, 'one')
    context.roam.tell('one', { state: 'answered', text: 'ok', entry: 1, answer: 3 })
    await until(async () => (await read(context, 'one')).state === 'completed')
    context.state.workspace = 'elsewhere'
    await send(context, channel.id, 'two', 'Again')
    await run(context, 'two')
    expect(context.roam.sessions).toHaveLength(1)
  })

  test("a group's agents each have a session of their own", async () => {
    const context = setup()
    const channel = await askGroup(context)
    const turns = context.store.channelLeadTurns(channel.id, 10)
    expect(turns).toHaveLength(2)
    for (const { intentId, host } of turns.toReversed()) {
      expect(host).toBe('pi-roam')
      await run(context, intentId)
      // The next agent answers once this one has.
      context.roam.tell(intentId, { state: 'answered', text: 'Me.', entry: 1 })
      await until(async () => (await read(context, intentId)).state === 'completed')
    }
    expect(context.roam.sessions).toHaveLength(2)
    for (const { text } of context.roam.messages.values()) expect(text).toContain('Researcher')
    expect(new Set([...context.roam.messages.values()].map(({ session }) => session)).size).toBe(2)
  })
})

describe('a model picked in the conversation', () => {
  const models = (context: Context, method: string, ...args: unknown[]) =>
    context.local.invoke('models', method, ['wrk_personal', ...args]) as Promise<any>
  /** Picks a model as the composer does: from the list, by name, for one message. */
  async function pick(context: Context, providerModel: string, thinkingLevel?: string) {
    const { connections } = await models(context, 'listModelConnections')
    const { connectionRef } = connections.find((connection: any) =>
      connection.models.some((model: any) => model.providerModel === providerModel)
    )
    const override = { connectionRef, providerModel, ...(thinkingLevel ? { thinkingLevel } : {}) }
    const { selection } = await models(context, 'resolveWorkspaceModelSelection', {
      role: 'lead',
      override,
    })
    const { selectionRef, selectionRevision } = selection
    return { requestedModelSelections: { lead: { selectionRef, selectionRevision } } }
  }

  test('is looked for without a first need of Roam: only a message is one', async () => {
    const context = setup()
    const channel = await direct(context)
    context.state.workspace = 'elsewhere'
    for (const method of ['listModelConnections', 'getWorkspaceModelDefaults'])
      await expect(models(context, method)).rejects.toMatchObject({ code: 'READINESS_UNAVAILABLE' })
    expect(context.state.begun).toBe(0)
    await send(context, channel.id, 'one', 'Hello')
    expect(context.state.begun).toBe(1)
  })

  test('comes from what Roam offers, with the model that new chats start with', async () => {
    const context = setup()
    const { connections, availability } = await models(context, 'listModelConnections')
    expect(availability).toBe('available')
    expect(
      connections.map(({ provider, fundingSource, models: rows }: any) => [
        provider,
        fundingSource,
        rows.map(({ providerModel, readiness }: any) => [providerModel, readiness.ready]),
      ])
    ).toEqual([
      ['p', 'byo_api', [['m', true]]],
      ['own-server', 'byo_api', [['deep/r1', true]]],
    ])
    const before = (await models(context, 'getWorkspaceModelDefaults')).defaults
    expect(before.lead).toEqual({
      connectionRef: connections[0].connectionRef,
      providerModel: 'm',
    })
    const lead = {
      connectionRef: connections[1].connectionRef,
      providerModel: 'deep/r1',
      thinkingLevel: 'high',
    }
    const change = { expectedRevision: before.revision, lead }
    const after = await models(context, 'setWorkspaceModelDefaults', {
      ...change,
      idempotencyKey: 'one',
    })
    expect(after.defaults.lead).toEqual(lead)
    expect(context.roam.standard).toMatchObject({ provider: 'Own Server', thinking: 'high' })
    expect(
      models(context, 'setWorkspaceModelDefaults', { ...change, idempotencyKey: 'two' })
    ).rejects.toMatchObject({ code: 'SELECTION_CHANGED' })
  })

  test('answers that message in Roam, and the next one is back on the usual model', async () => {
    const context = setup()
    const channel = await direct(context)
    await send(context, channel.id, 'one', 'Hello', {
      ...(await pick(context, 'deep/r1', 'high')),
      requestedPayer: { fundingSource: 'external_subscription' },
    })
    expect(context.store.leadTurn('one')!.host).toBe('pi-roam')
    await run(context, 'one')
    const session = context.roam.messages.get('one')!.session
    expect(context.roam.models.get(`${session}/main`)).toEqual({
      provider: 'Own Server',
      model: 'deep/r1',
      thinking: 'high',
    })
    context.roam.tell('one', { state: 'answered', text: 'Hi.', entry: 1, answer: 3 })
    await until(async () => (await read(context, 'one')).state === 'completed')
    context.restart()
    await send(context, channel.id, 'two', 'Again')
    await run(context, 'two')
    expect(context.roam.messages.get('two')!.session).toBe(session)
    expect(context.roam.models.get(`${session}/main`)).toMatchObject({ provider: 'p', model: 'm' })
  })

  test('is never told to think when it cannot', async () => {
    const context = setup()
    const channel = await direct(context)
    await send(context, channel.id, 'one', 'Hello', await pick(context, 'm', 'high'))
    await run(context, 'one')
    const session = context.roam.messages.get('one')!.session
    expect(context.roam.models.get(`${session}/main`)).toMatchObject({
      model: 'm',
      thinking: 'off',
    })
  })

  test('is refused once Roam does not offer it, and no other model answers', async () => {
    const context = setup()
    const channel = await direct(context)
    const picked = await pick(context, 'deep/r1', 'high')
    context.roam.providers.pop()
    await send(context, channel.id, 'one', 'Hello', picked)
    const { leadTurn } = await step(context, 'prepare', 'one')
    expect(leadTurn).toMatchObject({ state: 'blocked' })
    expect(context.roam.messages.size).toBe(0)
  })
})

describe('a turn on a paired machine', () => {
  const HOST = `pi-roam:${MACHINE}`
  function onMachine() {
    const context = setup()
    context.machine.chosen = true
    return context
  }

  test('runs in its Pi Roam, and the answer joins the conversation here', async () => {
    const context = onMachine()
    const channel = await direct(context)
    await send(context, channel.id, 'one', 'Plan the day')
    expect(context.store.leadTurn('one')!.host).toBe(HOST)
    await run({ ...context, roam: context.there }, 'one')
    context.there.tell('one', { state: 'answered', text: 'Tea first.', entry: 1, answer: 3 })
    await until(async () => (await read(context, 'one')).state === 'completed')
    expect(JSON.stringify(await answered(context, channel.id))).toContain('Tea first.')
    expect(context.there.messages.size).toBe(1)
    expect(context.roam.messages.size).toBe(0)
  })

  test('is not stopped by a lost way there, and is by the person', async () => {
    const context = onMachine()
    const channel = await direct(context)
    await send(context, channel.id, 'one', 'Hello')
    await run({ ...context, roam: context.there }, 'one')
    await until(async () => (await read(context, 'one')).state === 'running')
    context.there.breakOff()
    await until(() => context.there.asks > 1)
    expect(context.there.stops).toEqual([])
    await step(context, 'cancel', 'one', turnOf(context, 'one'))
    await until(async () => (await read(context, 'one')).state === 'cancelled')
    expect(context.there.stops).toEqual(['one'])
    expect(context.there.messages.size).toBe(1)
  }, 20_000)

  test('is refused there while its Roam is off or has no model', async () => {
    const cases: ((context: Context) => void)[] = [
      ({ machine }) => void (machine.on = false),
      ({ there }) => void (there.usable = false),
    ]
    for (const change of cases) {
      const context = onMachine()
      change(context)
      await send(context, (await direct(context)).id, 'one', 'Hello')
      expect(context.store.leadTurn('one')!.host).toBe(HOST)
      const { leadTurn } = await step(context, 'prepare', 'one')
      expect(leadTurn.state).toBe('blocked')
      expect(context.there.messages.size + context.roam.messages.size).toBe(0)
    }
  })

  test('the next message goes to the machine chosen by then', async () => {
    const context = setup()
    const channel = await direct(context)
    await send(context, channel.id, 'one', 'Hello')
    context.machine.chosen = true
    await send(context, channel.id, 'two', 'Again')
    expect(context.store.leadTurn('one')!.host).toBe('pi-roam')
    expect(context.store.leadTurn('two')!.host).toBe(HOST)
  })

  test('is refused, never moved, once that machine is unpaired', async () => {
    const context = onMachine()
    const channel = await direct(context)
    await send(context, channel.id, 'one', 'Hello')
    context.machine.usable = false
    const { leadTurn } = await step(context, 'prepare', 'one')
    expect(leadTurn.state).toBe('blocked')
    expect(context.roam.messages.size + context.there.messages.size).toBe(0)
  })

  test("a group's agents answer there in order, the second told what the first said", async () => {
    const context = onMachine()
    const channel = await askGroup(context)
    const [first, second] = context.store.channelLeadTurns(channel.id, 10).toReversed()
    expect([first!.host, second!.host]).toEqual([HOST, HOST])
    const there = { ...context, roam: context.there }
    await run(there, first!.intentId)
    const { leadTurn } = await step(context, 'prepare', second!.intentId)
    await step(context, 'start', second!.intentId, leadTurn)
    expect(context.there.messages.size).toBe(1)
    context.there.tell(first!.intentId, { state: 'answered', text: 'Me, at nine.', entry: 1 })
    await until(async () => (await read(context, first!.intentId)).state === 'completed')
    await until(() => context.there.messages.get(second!.intentId))
    expect(context.there.messages.get(second!.intentId)!.text).toContain('Me, at nine.')
    context.there.tell(second!.intentId, { state: 'answered', text: 'Then I follow.', entry: 1 })
    await until(async () => (await read(context, second!.intentId)).state === 'completed')
  }, 20_000)
})

describe('what a turn shows while it runs', () => {
  const parts = (...texts: string[]) => texts.map((text) => ({ type: 'text' as const, text }))
  const live = (text: string) => ({ working: true, parts: parts(text), tools: [], compactions: [] })
  const events = async (context: Context, id: string, waitMs = 0) => {
    const { dispatchId } = turnOf(context, id)
    const request = { dispatchId, messageId: id, afterSeq: 0, waitMs }
    const page = (await context.local.invoke('events', 'leadTurnEvents', [request])) as any
    for (const event of page.events)
      expect(() => decodeRuntimeEvent(event, { source: 'native' })).not.toThrow()
    return page.events as any[]
  }
  const started = async () => {
    const context = setup()
    const channel = await direct(context)
    await send(context, channel.id, 'one', 'Hello')
    await run(context, 'one')
    await until(async () => (await read(context, 'one')).state === 'running')
    return { context, channel }
  }
  const request = (detail: RoamRequest['detail']): RoamRequest => ({
    request: 'req-1',
    type: 'x',
    detail,
    workspace: 'chat-1',
    place: 'Launch',
    asker: 'agent',
    description: 'May I look in the folder?',
    why: 'To read the plan.',
    raisedAt: 1,
    expiresAt: 2,
    canAnswer: true,
    canWithdraw: false,
    answered: false,
    declined: false,
    outcome: null,
  })
  const ask = async (
    context: Context,
    detail: RoamRequest['detail'],
    over: RoamRequest['outcome']
  ) => {
    const open = request(detail)
    context.roam.settled.set('req-1', { ...open, outcome: over })
    context.roam.show('one', { type: 'requests', requests: [open] })
    context.roam.tell('one', { state: 'waiting', entry: 1 })
    await until(async () => (await read(context, 'one')).state === 'awaiting_input')
    const asked = (await events(context, 'one')).find(({ kind }) => kind.endsWith('.requested'))
    return { asked, dispatchId: turnOf(context, 'one').dispatchId, messageId: 'one' }
  }

  test('its words as they are written, and its tools, once each also after a restart', async () => {
    const { context } = await started()
    context.roam.show('one', { type: 'progress', live: live('Let me') })
    await until(async () => (await events(context, 'one')).length === 1)
    context.roam.show('one', { type: 'progress', append: [{ part: 0, text: ' look.' }] })
    await until(async () => (await events(context, 'one')).length === 2)
    const reading = {
      type: 'call' as const,
      call: 'c1',
      name: 'read',
      arguments: { path: 'plan.md' },
    }
    context.roam.show('one', {
      type: 'progress',
      entries: [
        {
          id: 2,
          type: 'answer',
          parts: [...parts('Let me look.'), reading],
          stop: 'toolUse',
          model: 'm',
        },
        { id: 3, type: 'result', call: 'c1', name: 'read', text: 'Tea', images: [], failed: false },
      ],
      live: live(''),
    })
    const before = await events(context, 'one')
    expect(before.map(({ kind }) => kind)).toEqual([
      'turn.assistant_delta',
      'turn.assistant_delta',
      'turn.assistant_message',
      'tool.started',
      'tool.completed',
    ])
    expect(before[1].payload).toMatchObject({ text: ' look.', deltaIndex: 1 })
    expect(before[4].payload.callId).toBe(before[3].payload.callId)
    await Bun.sleep(20)
    context.restart()
    await read(context, 'one')
    await until(() => context.roam.asks === 2)
    await Bun.sleep(20)
    expect(await events(context, 'one')).toEqual(before)
    context.roam.tell('one', { state: 'answered', text: 'Tea first.', entry: 1, answer: 4 })
    await until(async () => (await read(context, 'one')).state === 'completed')
    const after = await events(context, 'one')
    expect(after.slice(5).map(({ kind }) => kind)).toEqual([
      'turn.assistant_message',
      'run.completed',
    ])
    for (const name of readdirSync(context.turnsDir))
      expect(readFileSync(join(context.turnsDir, name), 'utf8')).not.toContain('plan.md')
  })

  test('a question, answered from the conversation', async () => {
    const { context } = await started()
    const detail = {
      kind: 'question' as const,
      question: 'Tea or coffee?',
      choices: ['Tea', 'Coffee'],
    }
    const outcome = { kind: 'resolved' as const, at: 3, said: 'Coffee' }
    const { asked, ...turn } = await ask(context, detail, outcome)
    const input = {
      ...turn,
      requestId: asked.payload.requestId,
      question: asked.payload,
      answers: [{ questionId: 'answer', optionIds: ['choice-2'] }],
    }
    const answer = (await context.local.invoke('events', 'answerQuestion', [input])) as any
    expect(answer).toMatchObject({ outcome: 'answered', requestEventId: asked.eventId })
    const { issuedAt, ...data } = answer
    expect(() => decodeLeadQuestionAnswerResult(data, input, issuedAt)).not.toThrow()
    expect(context.roam.said).toEqual([
      {
        op: 'inbox.answer',
        input: { request: 'req-1', reply: { kind: 'question', text: 'Coffee' } },
      },
    ])
    expect((await events(context, 'one')).at(-1)).toMatchObject({
      kind: 'question.resolved',
      payload: { answers: input.answers },
    })
    // A retry of an answer that was taken reads so, and Roam gets it once.
    const again = (await context.local.invoke('events', 'answerQuestion', [input])) as any
    expect(again.outcome).toBe('already_answered')
    expect(context.roam.said).toHaveLength(1)
  })

  test('an approval, bound to what was shown', async () => {
    const { context } = await started()
    const outcome = { kind: 'resolved' as const, at: 3 }
    const { asked, dispatchId } = await ask(context, { kind: 'access', renews: false }, outcome)
    const { requestId: approvalId, effectDigest } = asked.payload
    expect(asked.payload.prompt).toContain(
      'It applies to “Launch” and everything in it, for 1 hour.'
    )
    const decide = (more: object) =>
      context.local.invoke('events', 'answerApproval', [
        { dispatchId, approvalId, effectDigest, decision: 'approve', ...more },
      ]) as Promise<any>
    const other = `sha256:${'0'.repeat(64)}`
    await expect(decide({ effectDigest: other })).rejects.toThrow('PI_APPROVAL_EFFECT_MISMATCH')
    expect(context.roam.said).toEqual([])
    const { issuedAt, ...data } = await decide({})
    const sent = {
      dispatchId,
      approvalId,
      decision: 'approve' as const,
      decisionId: data.decisionId,
    }
    expect(() => decodeLeadApprovalAnswerResult(data, sent, issuedAt)).not.toThrow()
    expect(context.roam.said).toEqual([
      { op: 'inbox.answer', input: { request: 'req-1', reply: { kind: 'access', hours: 1 } } },
    ])
    expect((await events(context, 'one')).at(-1)).toMatchObject({
      kind: 'approval.resolved',
      payload: { decision: 'approved' },
    })
  })

  describe("an approval that ADEA's own tools ask for", () => {
    const rule = {
      tool: 'octy-machines',
      action: 'dev.git.commit',
      scope: 'machine:box',
      label: 'Commit changes on this machine',
      short: 'commit changes here',
    }
    async function approve(signal = new AbortController().signal) {
      const { context } = await started()
      await until(async () => (await read(context, 'one')).state === 'running')
      const turn = context.turns().turnIn(context.roam.messages.get('one')!.session)!
      const answer = turn.approve(
        { prompt: 'Commit changes on a machine', effect: { a: 1 }, standingRule: rule },
        signal
      )
      await until(async () => (await read(context, 'one')).state === 'awaiting_input')
      const asked = (await events(context, 'one')).at(-1) as any
      const { requestId: approvalId, effectDigest } = asked.payload
      const { dispatchId } = turnOf(context, 'one')
      const decide = (more: object = {}) =>
        context.local.invoke('events', 'answerApproval', [
          { dispatchId, approvalId, effectDigest, decision: 'approve', ...more },
        ]) as Promise<any>
      return { context, turn, answer, asked, decide, approvalId, dispatchId }
    }

    test('waits in the turn, and only the decision on what was shown counts', async () => {
      const { context, turn, answer, asked, decide, approvalId, dispatchId } = await approve()
      expect(turn).toMatchObject({ id: 'one', profileId: expect.stringMatching(/^prf_/) })
      expect(asked).toMatchObject({
        kind: 'approval.requested',
        payload: { prompt: 'Commit changes on a machine', standingRule: rule },
      })
      expect(() => decodeRuntimeEvent(asked, { source: 'native' })).not.toThrow()
      const other = `sha256:${'0'.repeat(64)}`
      await expect(decide({ effectDigest: other })).rejects.toThrow('PI_APPROVAL_EFFECT_MISMATCH')
      const { issuedAt, ...data } = await decide()
      const sent = {
        dispatchId,
        approvalId,
        decision: 'approve' as const,
        decisionId: data.decisionId,
      }
      expect(() => decodeLeadApprovalAnswerResult(data, sent, issuedAt)).not.toThrow()
      expect(await answer).toBe('approve')
      expect((await events(context, 'one')).at(-1)).toMatchObject({
        kind: 'approval.resolved',
        payload: { requestId: approvalId, decision: 'approved' },
      })
      expect((await read(context, 'one')).state).toBe('running')
      await expect(decide({ decision: 'deny' })).rejects.toThrow('PI_APPROVAL_NOT_PENDING')
      // Roam hears nothing of it.
      expect(context.roam.said).toEqual([])
    })

    test('ends with the turn, with a stop, and when it is taken back', async () => {
      const gone = async ({ context, turn, answer }: Awaited<ReturnType<typeof approve>>) => {
        expect(await answer).toBe('gone')
        await until(async () =>
          (await events(context, 'one')).some(({ kind }: any) => kind === 'approval.expired')
        )
        return turn.live()
      }
      const over = await approve()
      over.context.roam.tell('one', { state: 'answered', text: 'ok', entry: 1, answer: 3 })
      expect(await gone(over)).toBe(false)
      const stopped = await approve()
      await step(stopped.context, 'cancel', 'one', turnOf(stopped.context, 'one'))
      expect(await gone(stopped)).toBe(false)
      const back = new AbortController()
      const taken = await approve(back.signal)
      back.abort()
      expect(await gone(taken)).toBe(true)
      expect((await read(taken.context, 'one')).state).toBe('running')
    })

    test('is told as over after a restart, which its call does not outlive', async () => {
      const { context, decide } = await approve()
      // What it told is written a moment later.
      await Bun.sleep(20)
      context.restart()
      context.roam.tell('one', { state: 'answered', text: 'ok', entry: 1, answer: 3 })
      await until(async () => (await read(context, 'one')).state === 'completed')
      expect((await events(context, 'one')).map(({ kind }: any) => kind)).toContain(
        'approval.expired'
      )
      await expect(decide()).rejects.toThrow('PI_APPROVAL_NOT_PENDING')
    })
  })

  test('a call that answers "waiting" and is made again is told as one call', async () => {
    const { context } = await started()
    const made = (id: string, durationMs: number) => ({
      call: id,
      parent: 'script',
      name: 'mcp__Adea_computers__run_on_machine',
      arguments: { machineId: 'box' },
      status: 'done' as const,
      output: '',
      durationMs,
    })
    const show = (tools: unknown[]) =>
      context.roam.show('one', { type: 'progress', live: { parts: [], tools } } as never)
    show([made('a', 20_001)])
    await Bun.sleep(20)
    show([made('a', 20_001), made('b', 20_002)])
    await Bun.sleep(20)
    show([made('a', 20_001), made('b', 20_002), made('c', 300)])
    const tools = async () =>
      (await events(context, 'one')).filter(({ kind }: any) => kind.startsWith('tool.')) as any[]
    await until(async () => (await tools()).length > 1)
    expect((await tools()).map(({ kind }) => kind)).toEqual(['tool.started', 'tool.completed'])
    expect(new Set((await tools()).map(({ payload }) => payload.callId)).size).toBe(1)
  })

  test('a call inside a script ends with it, when Roam told no end of its own', async () => {
    const { context } = await started()
    const part = { type: 'call', call: 'script', name: 'codemode', arguments: {} }
    const inner = { call: 'a', parent: 'script', name: 'inner', arguments: {}, status: 'running' }
    context.roam.show('one', {
      type: 'progress',
      entries: [{ id: 2, type: 'answer', parts: [part] }],
      live: { parts: [], tools: [inner] },
    } as never)
    await Bun.sleep(20)
    context.roam.show('one', {
      type: 'progress',
      entries: [{ id: 3, type: 'result', call: 'script', name: 'codemode', text: 'ok' }],
    } as never)
    const tools = async () =>
      (await events(context, 'one')).filter(({ kind }: any) => kind.startsWith('tool.')) as any[]
    await until(async () => (await tools()).length === 4)
    expect((await tools()).map(({ kind, payload }) => [kind, payload.name])).toEqual([
      ['tool.started', 'codemode'],
      ['tool.started', 'inner'],
      ['tool.completed', 'inner'],
      ['tool.completed', 'codemode'],
    ])
  })

  test('a request answered somewhere else is closed here with its answer', async () => {
    const { context } = await started()
    const detail = { kind: 'question' as const, question: 'Which day?', choices: [] }
    await ask(context, detail, { kind: 'resolved', at: 3, said: 'Monday' })
    context.roam.show('one', { type: 'requests', requests: [] })
    context.roam.tell('one', { state: 'working', entry: 1 })
    await until(async () => (await events(context, 'one')).at(-1).kind === 'question.resolved')
    expect((await events(context, 'one')).at(-1).payload.answers).toEqual([
      { questionId: 'answer', text: 'Monday' },
    ])
    expect((await read(context, 'one')).state).toBe('running')
  })

  test('takes a message into its run once, and never starts a run with one', async () => {
    const { context } = await started()
    const { dispatchId } = turnOf(context, 'one')
    const requestId = `pi-lead-message:${'a'.repeat(32)}`
    const steer = (id = requestId) =>
      context.local.invoke('events', 'messageLead', [
        { dispatchId, messageId: 'one', requestId: id, text: 'Shorter, please' },
      ]) as Promise<any>
    expect((await steer()).outcome).toBe('delivered')
    expect((await steer()).outcome).toBe('already_delivered')
    expect(context.roam.said.map(({ input }) => input.whenBusy)).toEqual(['steer'])
    context.roam.tell('one', { state: 'answered', text: 'ok', entry: 1, answer: 3 })
    await until(async () => (await read(context, 'one')).state === 'completed')
    await expect(steer(`pi-lead-message:${'b'.repeat(32)}`)).rejects.toThrow(
      'PI_SESSION_NOT_RUNNING'
    )
  })
})

describe('the subagents of a turn', () => {
  const said = (id: number, text: string, stop = 'stop'): RoamEntry => ({
    id,
    at: 1_000 + id,
    type: 'answer',
    parts: [{ type: 'text', text }],
    stop,
    model: 'm',
  })
  const row = (more: Partial<RoamAgentRow> = {}): RoamAgentRow => ({
    conversation: '7',
    name: 'Scout',
    model: null,
    location: null,
    run: 'busy',
    lastActivityAt: 10,
    forked: false,
    ...more,
  })
  const jobs = async (context: Context, id = 'one') => {
    const { childObservations } = await step(context, 'children', id, turnOf(context, id))
    expect(childObservations.availability).toBe('available')
    return childObservations.children as any[]
  }
  const tell = (context: Context, id: string, ...rows: RoamAgentRow[]) => {
    context.roam.agents = rows
    context.roam.show(id, { type: 'subagents', subagents: rows })
  }
  const turn = async (context: Context, channelId: string, id: string, extra = {}) => {
    await send(context, channelId, id, 'Hello', extra)
    await run(context, id)
    await until(async () => (await read(context, id)).state === 'running')
  }
  const over = async (context: Context, id: string) => {
    context.roam.tell(id, { state: 'answered', text: `end of ${id}`, entry: 1, answer: 3 })
    await until(async () => (await read(context, id)).state === 'completed')
  }
  const begun = async () => {
    const context = setup()
    const channel = await direct(context)
    await turn(context, channel.id, 'one')
    return { context, channel }
  }
  const board = (context: Context) =>
    context.store
      .listTasks(
        deriveLocalPiDevicePairing(Buffer.alloc(32, 7), derivePiDeviceIdentity(Buffer.alloc(32, 7)))
          .controlPlaneWorkspaceId
      )
      .filter(({ job }) => job)
  const observed = async (context: Context, id: string) => {
    const { dispatchId } = turnOf(context, id)
    const request = { dispatchId, messageId: id, afterSeq: 0, waitMs: 0 }
    const { events } = (await context.local.invoke('events', 'leadTurnEvents', [request])) as any
    for (const event of events)
      expect(() => decodeRuntimeEvent(event, { source: 'native' })).not.toThrow()
    return events.filter(
      ({ kind }: any) => kind === 'subagent.observed' || kind.startsWith('tool.')
    )
  }

  test('each is one job and one Task, which ends with its words, also after a restart', async () => {
    const { context, channel } = await begun()
    const spawn = {
      call: 'n1',
      parent: 'c1',
      name: 'pi__subagents__tools__spawn',
      status: 'done' as const,
      arguments: { name: 'Scout', task: 'Look for tea' },
      output: '',
    }
    context.roam.show('one', {
      type: 'progress',
      live: { working: true, parts: [], tools: [spawn], compactions: [] },
    })
    tell(context, 'one', row())
    await until(async () => (await jobs(context)).length === 1)
    const [first] = await jobs(context)
    expect(first).toMatchObject({ title: 'Scout', role: 'subagent', state: 'running' })
    context.restart()
    await read(context, 'one')
    await until(() => context.roam.asks === 2)
    context.roam.entries.set('7', [
      said(1, 'Looking', 'toolUse'),
      said(2, 'One'),
      said(3, 'Green tea'),
    ])
    tell(context, 'one', row({ run: 'idle', lastActivityAt: 20 }))
    await until(async () => (await jobs(context))[0].state === 'completed')
    await over(context, 'one')
    const [last, ...others] = await jobs(context)
    expect(others).toEqual([])
    expect(last).toMatchObject({
      delegationId: first.delegationId,
      childExecutionId: first.childExecutionId,
      acceptedAt: first.acceptedAt,
      outcome: { state: 'completed', publication: { status: 'published' } },
    })
    expect((await answered(context, channel.id)).toSorted()).toEqual(['Green tea', 'end of one'])
    expect(board(context)).toMatchObject([
      { title: 'Scout', lifecycleState: 'in_review', job: { delegationId: first.delegationId } },
    ])
    const events = await observed(context, 'one')
    const seen = events.filter(({ kind }: any) => kind === 'subagent.observed')
    expect(seen.map(({ payload }: any) => payload.phase)).toEqual(['started', 'completed'])
    const parent = events.find(
      ({ payload }: any) => payload.callId === seen[0].payload.parentCallId
    )
    expect(parent.payload.input.value.task).toBe('Look for tea')
    for (const name of readdirSync(context.turnsDir))
      expect(readFileSync(join(context.turnsDir, name), 'utf8')).not.toMatch(/Scout|Green tea/)
  })

  test('one that was put away at once is found when the turn ends', async () => {
    const { context } = await begun()
    context.roam.agents = [{ ...row({ run: 'idle' }), archived: true }]
    context.roam.entries.set('7', [said(1, 'Quick')])
    await over(context, 'one')
    expect(await jobs(context)).toMatchObject([{ state: 'completed' }])
  })

  test('one that works on stays its own turn’s, and more work is another job', async () => {
    const { context, channel } = await begun()
    tell(context, 'one', row())
    await until(async () => (await jobs(context)).length === 1)
    await over(context, 'one')
    expect(await jobs(context)).toMatchObject([{ state: 'running' }])
    await turn(context, channel.id, 'two')
    tell(context, 'two', row({ lastActivityAt: 15 }))
    context.roam.entries.set('7', [said(1, 'First')])
    context.roam.agents = [row({ run: 'idle', lastActivityAt: 20 })]
    // Nobody tells the ended turn, so it asks.
    await until(async () => (await jobs(context))[0].state === 'completed')
    expect(await jobs(context, 'two')).toEqual([])
    tell(context, 'two', row({ lastActivityAt: 30 }))
    await until(async () => (await jobs(context, 'two')).length === 1)
    context.roam.entries.set('7', [said(1, 'First'), said(4, 'Second')])
    context.roam.agents = [row({ run: 'idle', lastActivityAt: 40 })]
    await over(context, 'two')
    const [one, two] = [(await jobs(context))[0], (await jobs(context, 'two'))[0]]
    expect(two.delegationId).not.toBe(one.delegationId)
    expect(two.state).toBe('completed')
    // Each has its own part of the conversation, with the same events however often it is read.
    const words = async (job: any, messageId: string) => {
      const request = { runtimeSessionId: job.runtimeSessionId, messageId, afterSeq: 0, waitMs: 0 }
      const page = (await context.local.invoke('events', 'sessionEvents', [request])) as any
      expect(page.complete).toBe(true)
      return page.events
    }
    const before = [await words(one, 'one'), await words(two, 'two')]
    expect(before.map((all) => all.map(({ payload }: any) => payload.text))).toEqual([
      ['First', undefined],
      ['Second', undefined],
    ])
    context.restart()
    expect([await words(one, 'one'), await words(two, 'two')]).toEqual(before)
    await expect(words(one, 'two')).rejects.toThrow('PI_SESSION_NOT_FOUND')
  })

  test('is stopped alone, takes a reply while it works, and waits when it asks', async () => {
    const { context } = await begun()
    tell(context, 'one', row())
    await until(async () => (await jobs(context)).length === 1)
    const [{ delegationId, runtimeSessionId }] = await jobs(context)
    const { dispatchId } = turnOf(context, 'one')
    const reply = (letter: string) =>
      context.local.invoke('events', 'messageChild', [
        {
          dispatchId,
          delegationId,
          messageId: 'one',
          requestId: `pi-child-message:${letter.repeat(32)}`,
          text: 'And milk',
        },
      ]) as Promise<any>
    expect((await reply('a')).outcome).toBe('delivered')
    expect((await reply('a')).outcome).toBe('already_delivered')
    expect(context.roam.said).toMatchObject([
      { op: 'conversation.send', input: { conversation: '7', whenBusy: 'steer' } },
    ])
    const waiting = context.local.invoke('events', 'sessionEvents', [
      { runtimeSessionId, messageId: 'one', afterSeq: 0, waitMs: 5_000 },
    ]) as Promise<any>
    const author = { kind: 'person' as const, id: 'p', name: 'Dana' }
    context.roam.entries.set('7', [
      { id: 1, type: 'input', author, text: 'And milk', images: [], mentions: [] },
    ])
    expect((await waiting).events).toMatchObject([
      { kind: 'turn.user_input', payload: { text: 'And milk' } },
    ])
    const from = { session: 'chat-1', conversation: '7' }
    const request = { request: 'r', detail: { kind: 'question', question: 'Which?', choices: [] } }
    context.roam.show('one', {
      type: 'requests',
      requests: [{ ...request, from } as unknown as RoamRequest],
    })
    await until(async () => (await jobs(context))[0].state === 'awaiting_input')

    const cancel = () => step(context, 'childCancel', 'one', turnOf(context, 'one'), delegationId)
    expect((await cancel()).childCancel).toMatchObject({
      attributed: true,
      child: { stopRequested: true },
    })
    expect((await cancel()).childCancel.attributed).toBe(false)
    expect(context.roam.cancelled).toEqual(['7'])
    expect(context.roam.stops).toEqual([])
    tell(context, 'one', row({ run: 'stopped' }))
    await until(async () => (await jobs(context))[0].state === 'cancelled')
    await expect(reply('b')).rejects.toThrow('PI_CHILD_NOT_RUNNING')
    await over(context, 'one')
  })

  test('run on the model the workspace chose for them', async () => {
    const context = setup()
    const models = (method: string, ...args: unknown[]) =>
      context.local.invoke('models', method, ['wrk_personal', ...args]) as Promise<any>
    const { connections } = await models('listModelConnections')
    const child = {
      connectionRef: connections[1].connectionRef,
      providerModel: 'deep/r1',
      thinkingLevel: 'high',
    }
    const before = (await models('getWorkspaceModelDefaults')).defaults
    const { defaults } = await models('setWorkspaceModelDefaults', {
      expectedRevision: before.revision,
      lead: before.lead,
      child,
      idempotencyKey: 'one',
    })
    expect(defaults).toMatchObject({ lead: before.lead, child })
    expect(defaults.revision).not.toBe(before.revision)
    const channel = await direct(context)
    await turn(context, channel.id, 'one')
    const r1 = { provider: 'Own Server', model: 'deep/r1', thinking: 'high' }
    expect(context.roam.messages.get('one')!.text).toContain(JSON.stringify(r1))
    // One it forgot to give it is moved, and one that was given another keeps that.
    const other = { provider: 'p', model: 'x', thinking: 'off' } as never
    tell(context, 'one', row(), row({ conversation: '8', name: 'Other', model: other }))
    await until(() => context.roam.models.has('chat-1/7'))
    expect(context.roam.models.get('chat-1/7')).toEqual(r1)
    expect(context.roam.models.has('chat-1/8')).toBe(false)
    context.roam.agents = []
    await over(context, 'one')
    // Without a choice again, the agent is told to forget it.
    await models('setWorkspaceModelDefaults', {
      expectedRevision: defaults.revision,
      lead: before.lead,
      idempotencyKey: 'two',
    })
    await turn(context, channel.id, 'two')
    expect(context.roam.messages.get('two')!.text).toContain('without naming a model')
    await over(context, 'two')
    // One picked for a single message, and one that Roam does not offer.
    const { selection } = await models('resolveWorkspaceModelSelection', {
      role: 'child',
      override: child,
    })
    const { selectionRef, selectionRevision } = selection
    const pick = (ref: string) => ({
      requestedModelSelections: { child: { selectionRef: ref, selectionRevision } },
    })
    await turn(context, channel.id, 'three', pick(selectionRef))
    expect(context.roam.messages.get('three')!.text).toContain(JSON.stringify(r1))
    await over(context, 'three')
    const gone = `${selectionRef.slice(0, -4)}0000`
    await send(context, channel.id, 'four', 'Hello', pick(gone))
    expect((await step(context, 'prepare', 'four')).leadTurn.state).not.toBe('prepared')
    expect(context.roam.messages.has('four')).toBe(false)
  })
})
