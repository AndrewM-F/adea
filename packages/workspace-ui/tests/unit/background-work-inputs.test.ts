import { expect, test } from 'bun:test'

import { backgroundWorkNext, backgroundWorkSources } from '../../src/background-work-inputs'
import type { Automation } from '../../src/platform'

const automation = (overrides: Partial<Automation> & { name?: string } = {}): Automation => {
  const { name = 'Weekly commitments', ...rest } = overrides
  return {
    automationId: `uwf_${name}`,
    version: 1,
    specDigest: 'sha256:x',
    updatedAt: '2026-12-15T10:00:00Z',
    spec: { name, inputs: [], steps: [], maxConcurrentRuns: 1 },
    ...rest,
  }
}

test('sources: yours that are on, webhooks, built-ins and follow-ups', () => {
  const list = [
    automation({
      name: 'Morning brief',
      builtIn: true,
      builtInKind: 'morning-brief',
      nextRunAt: '2026-12-20T12:00:00Z',
    }),
    automation({ name: 'On', nextRunAt: '2026-12-20T13:00:00Z' }),
    automation({ name: 'Off' }),
    automation({ name: 'Hook', webhook: { configuredAt: '2026-12-15T10:00:00Z' } }),
  ]
  expect(backgroundWorkSources(list, { followUps: true })).toEqual({
    automationsOn: 1,
    eventStarts: 1,
    builtIns: true,
    followUps: true,
  })
  expect(backgroundWorkSources([])).toEqual({ automationsOn: 0, eventStarts: 0 })
})

const at = (day: number, hour: number) => new Date(2026, 11, day, hour, 0).toISOString()

test('next: the soonest start, today, tomorrow or by date', () => {
  const now = new Date(2026, 11, 19, 9, 0)
  const today = [
    automation({ name: 'Morning brief', nextRunAt: at(20, 8) }),
    automation({ name: 'Check-ins', nextRunAt: at(19, 12) }),
    automation({ name: 'Off' }),
  ]
  expect(backgroundWorkNext(today, now, 'en-US')).toBe('Check-ins at 12:00 PM')
  expect(backgroundWorkNext(today.slice(0, 1), now, 'en-US')).toBe(
    'Morning brief tomorrow at 8:00 AM'
  )
  expect(
    backgroundWorkNext([automation({ name: 'Digest', nextRunAt: at(22, 9) })], now, 'en-US')
  ).toBe('Digest Dec 22 at 9:00 AM')
  expect(backgroundWorkNext([automation()], now)).toBeUndefined()
})
