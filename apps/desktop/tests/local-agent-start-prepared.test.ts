// A turn no person confirms is started as soon as it is prepared. One left for minutes is prepared
// again first, so its run gets the host's whole window; it is never started twice.
import { expect, test } from 'bun:test'

import type { ApiLeadTurnResponse, ApiLeadTurnStatus } from '@adea-ai/api-client'

import { startPreparedTurn } from '../shell/src/local-agent/start-prepared'

const now = Date.parse('2026-12-25T06:00:00.000Z')
const prepared = (attemptId: string, leftMs: number): ApiLeadTurnStatus => ({
  schemaVersion: 'adea-lead-turn/v1',
  intentId: 'intent',
  messageId: 'message',
  state: 'prepared',
  availability: 'available',
  attemptId,
  preparationExpiresAt: new Date(now + leftMs).toISOString(),
})

function driver(
  answers: Readonly<{ prepare?: ApiLeadTurnResponse; start?: readonly ApiLeadTurnResponse[] }>
) {
  const calls: string[] = []
  const starts = [...(answers.start ?? [])]
  return {
    calls,
    prepare: async () => {
      calls.push('prepare')
      return answers.prepare!
    },
    start: async (_intentId: string, turn: ApiLeadTurnStatus) => {
      calls.push(`start:${turn.attemptId}`)
      return (
        starts.shift() ?? {
          leadTurn: { ...turn, state: 'running' as const, dispatchId: 'dispatch' },
        }
      )
    },
  }
}
const start = (turn: ReturnType<typeof driver>, first: ApiLeadTurnStatus) =>
  startPreparedTurn(turn, 'intent', first, () => now)

test('a fresh preparation starts as it is', async () => {
  const turn = driver({})
  expect((await start(turn, prepared('one', 299_000))).leadTurn.state).toBe('running')
  expect(turn.calls).toEqual(['start:one'])
})

test('one that runs out soon, or did, is prepared again and starts under its new ids', async () => {
  for (const left of [60_000, -60_000]) {
    const turn = driver({ prepare: { leadTurn: prepared('two', 300_000) } })
    expect((await start(turn, prepared('one', left))).leadTurn.state).toBe('running')
    expect(turn.calls).toEqual(['prepare', 'start:two'])
  }
})

test('one its host no longer takes is prepared again once', async () => {
  const stale = {
    leadTurn: prepared('one', 299_000),
    machineRefusal: 'PI_LEAD_FUNDING_CONFIRMATION_STALE',
  }
  const turn = driver({ prepare: { leadTurn: prepared('two', 300_000) }, start: [stale, stale] })
  expect((await start(turn, prepared('one', 299_000))).machineRefusal).toBe(stale.machineRefusal)
  expect(turn.calls).toEqual(['start:one', 'prepare', 'start:two'])
})

test('a turn that turns out to have started, or that is refused, is not started again', async () => {
  const running = { ...prepared('one', 0), state: 'running' as const, dispatchId: 'dispatch' }
  for (const answer of [
    { leadTurn: running },
    { leadTurn: prepared('one', -60_000), machineRefusal: 'PI_LEAD_UNAVAILABLE' },
    { leadTurn: prepared('one', -60_000) },
  ]) {
    const turn = driver({ prepare: answer })
    expect(await start(turn, prepared('one', -60_000))).toEqual(answer)
    expect(turn.calls).toEqual(['prepare'])
  }
})
