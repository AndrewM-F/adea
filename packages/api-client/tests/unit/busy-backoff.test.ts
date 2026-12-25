import { afterEach, expect, jest, test } from 'bun:test'
import { DEVICE_LEAD_PROFILE_PIN } from '@adea-ai/types'
import {
  BUSY_MAX_WAIT_MS,
  createBusyBackoff,
  waitUnlessAborted,
} from '../../src/client/busy-backoff'
import { AgentHqApiClient } from '../../src/index'
import { createRelayDeviceCall } from '../../src/relay-device-fetch'
import { createRelayLeadClient } from '../../src/relay-lead'
import { createRelayLeadTurn } from '../../src/relay-lead-turn'

const overloaded = () => new Response(null, { status: 503 })
const lostDatabase = () =>
  Response.json({ code: 'session_unavailable' }, { status: 503, headers: { 'retry-after': '5' } })

afterEach(() => {
  jest.useRealTimers()
})

test('reads wait after an overloaded answer, longer each time up to ten seconds, with jitter', () => {
  let at = 1_000
  let random = 1
  const busy = createBusyBackoff({ now: () => at, random: () => random })
  expect(busy.delay()).toBe(0)
  const waits: number[] = []
  for (let attempt = 0; attempt < 6; attempt += 1) {
    busy.answered(at, overloaded())
    waits.push(busy.delay())
    random = 0
    expect(busy.delay()).toBe(waits.at(-1)! / 2)
    random = 1
    at += waits.at(-1)!
    expect(busy.delay()).toBe(0)
  }
  expect(waits).toEqual([1_000, 2_000, 4_000, 8_000, BUSY_MAX_WAIT_MS, BUSY_MAX_WAIT_MS])
  busy.answered(at, Response.json({}))
  busy.answered(at, overloaded())
  expect(busy.delay()).toBe(1_000)
})

test('answers to requests already on their way neither lengthen nor end the wait', () => {
  let at = 1_000
  const busy = createBusyBackoff({ now: () => at, random: () => 1 })
  busy.answered(900, overloaded())
  at = 1_100
  busy.answered(950, overloaded())
  busy.answered(950, Response.json({}))
  expect(busy.delay()).toBe(900)
})

test('a 503 that Adea explains is not an overload', () => {
  const busy = createBusyBackoff()
  busy.answered(Date.now(), Response.json({ code: 'RELAY_UNAVAILABLE' }, { status: 503 }))
  expect(busy.delay()).toBe(0)
})

test('a 503 that says when to ask again is one, though it is JSON: Adea lost its database', () => {
  let at = 1_000
  const busy = createBusyBackoff({ now: () => at, random: () => 1 })
  busy.answered(at, lostDatabase())
  expect(busy.delay()).toBe(1_000)
  at += 1_000
  busy.answered(at, lostDatabase())
  expect(busy.delay()).toBe(2_000)
})

test('an aborted read stops waiting at once', async () => {
  const abort = new AbortController()
  const waited = waitUnlessAborted(60_000, abort.signal)
  abort.abort()
  await waited
  await waitUnlessAborted(60_000, abort.signal)
})

test('the client holds its reads back after an overloaded answer, and never a write', async () => {
  jest.useFakeTimers()
  const sent: Array<{ method: string; at: number }> = []
  let answer: () => Response = overloaded
  const client = new AgentHqApiClient({
    baseUrl: 'https://adea.test/api',
    fetchImpl: async (_input, init) => {
      sent.push({ method: init?.method ?? 'GET', at: Date.now() })
      return answer()
    },
  })
  await expect(client.listWorkspaces()).rejects.toMatchObject({ status: 503 })
  answer = () => Response.json([])
  const read = client.listWorkspaces()
  await client.bootstrapWorkspace()
  // The wait is one second with jitter: at least half of it, and never more than all of it.
  await jest.advanceTimersByTimeAsync(499)
  expect(sent.map((request) => request.method)).toEqual(['GET', 'POST'])
  await jest.advanceTimersByTimeAsync(501)
  await read
  expect(sent.map((request) => request.method)).toEqual(['GET', 'POST', 'GET'])
  await client.listWorkspaces()
  expect(sent).toHaveLength(4)
})

test('what a person did never waits: its reads go out at once while background reads are held', async () => {
  // Nothing moves this clock while an action runs, so an action that waited would never finish.
  jest.useFakeTimers()
  const intentId = '0f8e7d6c-5b4a-4c3d-8e2f-1a0b9c8d7e6f'
  const sent: string[] = []
  let answer: () => Response = overloaded
  const client = new AgentHqApiClient({
    baseUrl: 'https://adea.test/api',
    fetchImpl: async (input, init) => {
      sent.push(`${init?.method ?? 'GET'} ${new URL(String(input)).pathname.split('/').pop()}`)
      return answer()
    },
  })
  const request = <T>(path: string, init: RequestInit) => client.relayJson<T>(path, init)
  const call = createRelayDeviceCall({
    session: { sealCommand: async () => ({ envelope: {} }) } as never,
    keyring: (urgent) =>
      request('/v1/keyring', { method: 'GET', ...(urgent ? { priority: 'high' } : {}) }),
    post: (path, envelope) => client.relayEnvelope(path, envelope),
    workspaceId: 'one',
    runtimeNodeId: 'node',
    deviceId: 'device',
  })
  const lead = createRelayLeadClient({ call, workspaceId: 'wsp' })
  client.useMachineLeadEvents('one', lead)
  client.useMachineLeadTurns('one', createRelayLeadTurn({ request, workspaceId: 'one', lead }))
  await expect(client.listWorkspaces()).rejects.toMatchObject({ status: 503 })
  const dispatchId = `dispatch_${'0'.repeat(32)}`
  answer = () =>
    Response.json({
      leadTurn: {
        intentId,
        state: 'prepared',
        dispatchId,
        executionId: 'e',
        attemptId: 'a',
        selectionRef: 's',
        selectionRevision: 1,
        preparationRef: 'p',
      },
      intent: { ...DEVICE_LEAD_PROFILE_PIN, intentId },
      admittedAt: new Date().toISOString(),
    })
  const actions: [string, () => Promise<unknown>, string[]][] = [
    ['cancel', () => client.cancelLeadTurn('one', intentId), [intentId, 'keyring']],
    [
      'child cancel',
      () => client.cancelLeadTurnChild('one', intentId, `dlg_${'0'.repeat(26)}`),
      [intentId, 'keyring'],
    ],
    [
      'dispatch',
      () => client.dispatchLeadTurn('one', intentId),
      [intentId, 'relay-intent', 'keyring'],
    ],
    [
      'approval answer',
      () =>
        client.answerLeadApproval('one', {
          dispatchId,
          approvalId: `int_${'0'.repeat(26)}`,
          effectDigest: `sha256:${'a'.repeat(64)}`,
          decision: 'approve',
        }),
      ['keyring'],
    ],
  ]
  // Each action starts inside a new wait of at least half a second, and is done well before it ends.
  const actual = answer
  for (const [name, act, reads] of actions) {
    answer = overloaded
    await client.bootstrapWorkspace().catch(() => undefined)
    answer = actual
    const held = client.listWorkspaces()
    sent.length = 0
    const startedAt = Date.now()
    // The machine's answer is not a real one, so the action itself fails after its post.
    await act().catch(() => undefined)
    expect([name, Date.now() - startedAt < 400]).toEqual([name, true])
    expect(sent.slice(0, reads.length + 1)).toEqual([
      ...reads.map((read) => `GET ${read}`),
      'POST relay',
    ])
    expect(sent).not.toContain('GET workspaces')
    await jest.advanceTimersByTimeAsync(BUSY_MAX_WAIT_MS)
    await held
  }
})
