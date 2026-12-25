// ADEA's own turns on this computer's Pi Roam: the real store, service and turn driver over a
// stand-in Roam that takes each message once, as the bridge does.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { RoamAskState } from '../../../packages/types/src/roam/sessions'
import { decodeRuntimeEvent } from '../../../packages/types/src/dev-runtime-event'
import { createPeerDevRuntimeHost } from '../shell/src/dev-runtime/peer/peer-host'
import type { RoamSession } from '../shell/src/local-agent/roam-routes'
import { createRoamTurns } from '../shell/src/local-agent/roam-turns'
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

/** Roam as the bridge serves it. A message is known by its request id, and is taken once. */
function fakeRoam() {
  type Message = { session: string; text: string; state: RoamAskState; watchers: Set<() => void> }
  const roam = {
    up: true,
    usable: true,
    loseNextCreate: false,
    sessions: [] as { id: string; name: string }[],
    messages: new Map<string, Message>(),
    asks: 0,
    stops: [] as string[],
    ends: new Set<() => void>(),
    /** The bridge ends, as the desktop reports it. */
    breakOff() {
      for (const end of roam.ends) end()
    },
    tell(id: string, state: RoamAskState) {
      const message = roam.messages.get(id)!
      message.state = state
      for (const watcher of message.watchers) watcher()
    },
  }
  const down = { error: { code: 'unavailable' } }
  const session: RoamSession = {
    async call(op, input) {
      if (!roam.up) return down
      if (op !== 'sessions.create') return { error: { code: 'unknown_op' } }
      const id = `chat-${roam.sessions.length + 1}`
      roam.sessions.push({ id, name: (input as { name: string }).name })
      if (roam.loseNextCreate) {
        roam.loseNextCreate = false
        return down
      }
      return { ok: { session: id, conversation: 'main' } }
    },
    watch(op, input, { event, end }) {
      if (!roam.up) {
        queueMicrotask(() => end(down.error))
        return () => {}
      }
      if (op === 'sessions.list') {
        queueMicrotask(() => event({ sessions: roam.sessions }))
        return () => {}
      }
      if (op === 'setup.status') {
        const model = { provider: 'p', model: 'm', thinking: 'off', offered: roam.usable }
        queueMicrotask(() => event({ ready: false, model: null }))
        queueMicrotask(() => event({ ready: true, model }))
        return () => {}
      }
      roam.asks += 1
      const {
        session: to,
        text,
        requestId,
        onCancel,
      } = input as {
        session: { id: string }
        text: string
        requestId: string
        onCancel?: string
      }
      const message: Message = roam.messages.get(requestId) ?? {
        session: to.id,
        text,
        state: { state: 'working' },
        watchers: new Set(),
      }
      expect(message.text).toBe(text)
      roam.messages.set(requestId, message)
      const tell = () => event(message.state)
      message.watchers.add(tell)
      const broken = () => {
        roam.ends.delete(broken)
        message.watchers.delete(tell)
        end({ code: 'unavailable', reason: 'bridge_ended' })
      }
      roam.ends.add(broken)
      queueMicrotask(tell)
      return () => {
        message.watchers.delete(tell)
        if (message.state.state !== 'working' && message.state.state !== 'queued') return
        if (onCancel === 'leave') return
        roam.stops.push(requestId)
        roam.tell(requestId, { state: 'stopped' })
      }
    },
  }
  return { roam, session }
}

function setup(options: { on?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'roam-turns-'))
  dirs.push(dir)
  const seed = Buffer.alloc(32, 7)
  const identity = derivePiDeviceIdentity(seed)
  const pairing = deriveLocalPiDevicePairing(seed, identity)
  const store = openLocalAgentStore(join(dir, 'store.sqlite'))
  const { roam, session } = fakeRoam()
  const state = { on: options.on ?? true, workspace: 'home' as string | undefined }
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
  const start = () =>
    createLocalAgent({
      store,
      scope: () => ({ identity, pairing }),
      host: () => undefined,
      direct: {
        chosen: () => (machine.chosen ? { kind: 'direct', id: MACHINE } : { kind: 'local' }),
        machines: () => [{ id: MACHINE, name: 'Server', usable: machine.usable }],
        open: () => Promise.reject(new Error('its Pi host is not asked')),
      },
      roamTurns: {
        ...createRoamTurns({
          dir: turnsDir,
          session: (workspace) => (workspace === 'home' ? session : undefined),
          current: () => state.workspace,
          retryMs: 5,
        }),
        on: () => state.on,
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
    restart: () => {},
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
    context.roam.tell('one', { state: 'answered', text: 'Tea first.', entry: 3 })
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
    context.roam.tell('one', { state: 'answered', text: 'Hi.', entry: 3 })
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
      context.roam.tell(id, { state: 'answered', text: 'ok', entry: 3 })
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
    context.roam.tell('one', { state: 'answered', text: 'Still here.', entry: 3 })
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
    context.roam.tell('one', { state: 'answered', text: 'Back.', entry: 3 })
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
    context.roam.tell('two', { state: 'stopped' })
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

  test('a failure keeps its reason', async () => {
    const context = setup()
    const channel = await direct(context)
    await send(context, channel.id, 'one', 'Hello')
    await run(context, 'one')
    context.roam.tell('one', { state: 'failed', reason: 'spend_limit_reached' })
    await until(async () => (await read(context, 'one')).state === 'failed')
    expect(turnOf(context, 'one').reasonCode).toBe('SPEND_CAP_REACHED')
  })
})

describe('which engine a conversation uses', () => {
  test('the old one while the setting is off, and for a turn that names a model', async () => {
    const off = setup({ on: false })
    await send(off, (await direct(off)).id, 'one', 'Hello')
    expect(off.store.leadTurn('one')!.host).toBeNull()
    const on = setup()
    const requestedModelSelections = { schemaVersion: 'x', selections: [] }
    await send(on, (await direct(on)).id, 'one', 'Hello', { requestedModelSelections })
    expect(on.store.leadTurn('one')!.host).toBeNull()
  })

  test('the one it began on, whichever way the setting is changed', async () => {
    const context = setup()
    const channel = await direct(context)
    await send(context, channel.id, 'one', 'Hello')
    context.state.on = false
    await send(context, channel.id, 'two', 'Again')
    expect(context.store.leadTurn('two')!.host).toBe('pi-roam')

    const old = setup({ on: false })
    const other = await direct(old)
    await send(old, other.id, 'one', 'Hello')
    old.state.on = true
    await send(old, other.id, 'two', 'Again')
    expect(old.store.leadTurn('two')!.host).toBeNull()
  })

  test('the workspace it began in, also while another is open', async () => {
    const context = setup()
    const channel = await direct(context)
    await send(context, channel.id, 'one', 'Hello')
    await run(context, 'one')
    context.roam.tell('one', { state: 'answered', text: 'ok', entry: 3 })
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
    expect(new Set([...context.roam.messages.values()].map(({ session }) => session)).size).toBe(2)
  })
})

describe('a turn on a paired machine', () => {
  const HOST = `pi-roam:${MACHINE}`
  function onMachine(options: { on?: boolean } = {}) {
    const context = setup(options)
    context.machine.chosen = true
    return context
  }

  test('runs in its Pi Roam, and the answer joins the conversation here', async () => {
    const context = onMachine()
    const channel = await direct(context)
    await send(context, channel.id, 'one', 'Plan the day')
    expect(context.store.leadTurn('one')!.host).toBe(HOST)
    await run({ ...context, roam: context.there }, 'one')
    context.there.tell('one', { state: 'answered', text: 'Tea first.', entry: 3 })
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

  test('goes to its Pi host while the setting is off, or its Roam is off or has no model', async () => {
    const cases: ((context: Context) => void)[] = [
      ({ state }) => void (state.on = false),
      ({ machine }) => void (machine.on = false),
      ({ there }) => void (there.usable = false),
    ]
    for (const change of cases) {
      const context = onMachine()
      change(context)
      await send(context, (await direct(context)).id, 'one', 'Hello')
      expect(context.store.leadTurn('one')!.host).toBe(MACHINE)
      expect(context.there.messages.size).toBe(0)
    }
  })

  test('a conversation keeps its engine when its machine changes', async () => {
    const context = setup()
    const channel = await direct(context)
    await send(context, channel.id, 'one', 'Hello')
    context.machine.chosen = true
    context.state.on = false
    await send(context, channel.id, 'two', 'Again')
    expect(context.store.leadTurn('two')!.host).toBe(HOST)

    const old = onMachine({ on: false })
    const other = await direct(old)
    await send(old, other.id, 'one', 'Hello')
    old.state.on = true
    await send(old, other.id, 'two', 'Again')
    expect(old.store.leadTurn('two')!.host).toBe(MACHINE)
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
