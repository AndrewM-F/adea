// #388: a withdrawn group turn kept running on the machine and posted its answer below the newer
// question. The person's own window stops the run, once.
import { expect, test } from 'bun:test'
import type { ApiAddressedTurn } from '@adea-ai/api-client'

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

function stopper(failures = 0) {
  const stopped: string[] = []
  const waits: number[] = []
  let left = failures
  const observe = createWithdrawnTurnStopper({
    now: () => NOW,
    wait: async (ms) => void waits.push(ms),
    stop: async (intentId) => {
      stopped.push(intentId)
      if (left-- > 0) throw new Error('RELAY_LEAD_NOT_DISPATCHED')
    },
  })
  return { observe, stopped, waits }
}

test('a turn a newer message or a cancel withdrew is stopped once', () => {
  const s = stopper()
  s.observe([turn('a', 'dispatching'), turn('b', 'dispatching')], 'me')
  expect(s.stopped).toEqual([])
  for (let read = 0; read < 2; read += 1)
    s.observe([turn('a', 'superseded'), turn('b', 'cancelled')], 'me')
  expect(s.stopped).toEqual(['intent-a', 'intent-b'])
})

test("other people's turns, answered turns and turns with no run are left alone", () => {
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
  expect(s.stopped).toEqual([])
})

test('an old withdrawn turn read back from history costs nothing, unless it ran in this view', () => {
  const old = { createdAt: '2026-12-24T05:00:00.000Z' }
  const s = stopper()
  s.observe([turn('a', 'superseded', old), turn('b', 'dispatching', old)], 'me')
  s.observe([turn('a', 'superseded', old), turn('b', 'superseded', old)], 'me')
  expect(s.stopped).toEqual(['intent-b'])
})

test('a run another live request still waits for goes on', () => {
  const s = stopper()
  const shared = { leadTurnIntentId: 'shared' }
  s.observe([turn('a', 'cancelled', shared), turn('b', 'dispatching', shared)], 'me')
  expect(s.stopped).toEqual([])
  s.observe([turn('a', 'cancelled', shared), turn('b', 'superseded', shared)], 'me')
  expect(s.stopped).toEqual(['shared'])
})

test('a turn withdrawn while it was starting is tried again, a few times', async () => {
  const s = stopper(9)
  s.observe([turn('a', 'superseded')], 'me')
  await Bun.sleep(1)
  expect(s.stopped).toHaveLength(3)
  expect(s.waits).toEqual([5_000, 20_000])
})
