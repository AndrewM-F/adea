// #388: a withdrawn group turn kept running on the machine and posted its answer below the newer
// question. The person's own window stops the run, once.
import { expect, test } from 'bun:test'
import type { ApiAddressedTurn, ApiLeadTurnStatus } from '@adea-ai/api-client'

import { createWithdrawnTurnStopper } from '../../src/withdrawn-turns'

const NOW = Date.parse('2026-12-25T06:00:00.000Z')
const turn = (
  id: string,
  state: ApiAddressedTurn['state'],
  extra: Partial<ApiAddressedTurn> = {}
) =>
  ({
    id,
    state,
    addresserUserId: 'me',
    createdAt: '2026-12-25T05:59:00.000Z',
    leadTurnIntentId: `intent-${id}`,
    ...extra,
  }) as ApiAddressedTurn

const run = (state: ApiLeadTurnStatus['state'], extra: Partial<ApiLeadTurnStatus> = {}) =>
  ({ state, observedAt: new Date(NOW).toISOString(), ...extra }) as ApiLeadTurnStatus

function stopper(failures = 0, reads: ApiLeadTurnStatus[] = [], afterStop = run('cancelling')) {
  const read: string[] = []
  let answers = 0
  const stopped: string[] = []
  const waits: number[] = []
  let left = failures
  const observe = createWithdrawnTurnStopper({
    now: () => NOW,
    wait: async (ms) => void waits.push(ms),
    read: async (intentId) => {
      read.push(intentId)
      return reads.shift() ?? run('running')
    },
    answered: () => void (answers += 1),
    stop: async (intentId) => {
      stopped.push(intentId)
      if (left-- > 0) throw new Error('RELAY_LEAD_NOT_DISPATCHED')
      return afterStop
    },
  })
  return { observe, stopped, waits, read, answers: () => answers }
}

test('a turn a newer message or a cancel withdrew is stopped once', async () => {
  const s = stopper()
  s.observe([turn('a', 'dispatching'), turn('b', 'dispatching')], 'me')
  await Bun.sleep(1)
  expect(s.stopped).toEqual([])
  for (let read = 0; read < 2; read += 1)
    s.observe([turn('a', 'superseded'), turn('b', 'cancelled')], 'me')
  await Bun.sleep(1)
  expect(s.stopped).toEqual(['intent-b', 'intent-a'])
})

test("other people's turns, answered turns and turns with no run are left alone", async () => {
  const s = stopper()
  s.observe(
    [
      turn('a', 'superseded', { addresserUserId: 'coworker', leadTurnIntentId: null }),
      turn('b', 'responded'),
      turn('c', 'superseded', { leadTurnIntentId: null }),
    ],
    'me'
  )
  s.observe([turn('d', 'superseded')], undefined)
  await Bun.sleep(1)
  expect(s.stopped).toEqual([])
})

test('an old withdrawn turn read back from history costs nothing, unless it ran in this view', async () => {
  const old = { createdAt: '2026-12-24T05:00:00.000Z' }
  const s = stopper()
  s.observe([turn('a', 'superseded', old), turn('b', 'dispatching', old)], 'me')
  s.observe([turn('a', 'superseded', old), turn('b', 'superseded', old)], 'me')
  await Bun.sleep(1)
  expect(s.stopped).toEqual(['intent-b'])
})

test('a run another live request still waits for goes on', async () => {
  const s = stopper()
  const shared = { leadTurnIntentId: 'shared' }
  s.observe([turn('a', 'cancelled', shared), turn('b', 'dispatching', shared)], 'me')
  await Bun.sleep(1)
  expect(s.stopped).toEqual([])
  s.observe([turn('a', 'cancelled', shared), turn('b', 'superseded', shared)], 'me')
  await Bun.sleep(1)
  expect(s.stopped).toEqual(['shared'])
})

test('a turn withdrawn while it was starting is tried again, a few times', async () => {
  const s = stopper(9)
  s.observe([turn('a', 'superseded')], 'me')
  await Bun.sleep(5)
  expect(s.stopped).toHaveLength(3)
  expect(s.waits).toEqual([5_000, 20_000])
})

const withdraw = async (s: ReturnType<typeof stopper>, state: ApiAddressedTurn['state']) => {
  s.observe([turn('a', state)], 'me')
  await Bun.sleep(5)
}

test('a finished run a newer message superseded posts its answer instead of being stopped', async () => {
  const s = stopper(0, [run('completed', { publishedMessageId: 'm' })])
  await withdraw(s, 'superseded')
  expect(s.stopped).toEqual([])
  expect(s.answers()).toBe(1)
})

test('an answer that could not be saved yet is asked for again', async () => {
  const s = stopper(0, [run('completed'), run('completed', { publishedMessageId: 'm' })])
  await withdraw(s, 'superseded')
  expect(s.read).toHaveLength(2)
  expect(s.stopped).toEqual([])
  expect(s.answers()).toBe(1)
})

test('a run that finishes just before the stop reaches it still posts its answer', async () => {
  const s = stopper(
    0,
    [run('running'), run('completed', { publishedMessageId: 'm' })],
    run('completed')
  )
  await withdraw(s, 'superseded')
  expect(s.stopped).toEqual(['intent-a'])
  expect(s.answers()).toBe(1)
})

test('a cancelled turn is stopped and never read for an answer', async () => {
  const s = stopper(0, [run('completed', { publishedMessageId: 'm' })])
  await withdraw(s, 'cancelled')
  expect(s.stopped).toEqual(['intent-a'])
  expect(s.read).toEqual([])
  expect(s.answers()).toBe(0)
})
