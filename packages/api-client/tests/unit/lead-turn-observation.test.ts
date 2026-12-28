import { expect, test } from 'bun:test'
import { leadPreparationShort, leadTurnFailureReason } from '../../src/lead-turn-observation'

const reason = (state: string, code: string) =>
  leadTurnFailureReason({ state, status: { state, error: { code } } })

test('a failed status says why, from the fixed codes only', () => {
  expect(
    [
      'PI_RUN_INTERRUPTED',
      'PI_PROVIDER_REQUEST_FAILED',
      'PI_PROVIDER_THROTTLED',
      'PI_LEAD_SPEND_CAP_REACHED',
      'PI_ANSWER_TOO_LONG',
      'PI_RUN_FAILED',
      'provider detail',
    ].map((code) => reason('failed', code))
  ).toEqual([
    'RUN_INTERRUPTED',
    'PROVIDER_UNREACHABLE',
    'PROVIDER_BUSY',
    'SPEND_CAP_REACHED',
    'ANSWER_TOO_LONG',
    undefined,
    undefined,
  ])
  expect(reason('timed_out', 'PI_RUN_INTERRUPTED')).toBeUndefined()
  expect(leadTurnFailureReason({ state: 'failed' })).toBeUndefined()
})

test('a preparation is short with under four minutes left, and one without an expiry never is', () => {
  const now = Date.parse('2026-12-25T06:00:00.000Z')
  const short = (left: number) =>
    leadPreparationShort({ preparationExpiresAt: new Date(now + left).toISOString() }, now)
  expect([short(240_000), short(239_999), short(-1)]).toEqual([false, true, true])
  expect(leadPreparationShort({}, now)).toBe(false)
})
