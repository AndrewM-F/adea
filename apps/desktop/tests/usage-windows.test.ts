import { describe, expect, test } from 'bun:test'

import type { UsageLimitWindow } from '../shell/src/usage-limits'
import { elapsedShare, exhaustedWindow, paceOf } from '../shell/src/usage-windows'

const NOW = Date.parse('2026-12-18T12:00:00.000Z')
const HOUR = 3_600_000

function window(overrides: Partial<UsageLimitWindow>): UsageLimitWindow {
  return { id: '5h', label: '5-hour', usedPercent: 100, ...overrides }
}

describe('the window that stops a model (#420, adapted from T3 Code usageLimits.test.ts)', () => {
  test('a used-up window stops every model until it resets', () => {
    const session = window({ resetsAt: new Date(NOW + HOUR).toISOString() })
    expect(exhaustedWindow([session], NOW)).toBe(session)
    expect(exhaustedWindow([session], NOW, 'claude-sonnet-4-5')).toBe(session)
    expect(exhaustedWindow([session], NOW + 2 * HOUR)).toBeUndefined()
    expect(exhaustedWindow([{ ...session, usedPercent: 99 }], NOW)).toBeUndefined()
  })

  test('an unknown reset counts as exhausted', () => {
    const unknown = window({})
    expect(exhaustedWindow([unknown], NOW)).toBe(unknown)
    const unparseable = window({ resetsAt: 'soon' })
    expect(exhaustedWindow([unparseable], NOW)).toBe(unparseable)
  })

  test("a model family's window stops that family only", () => {
    const opus = window({
      id: 'week-opus',
      label: 'Opus week',
      modelFamily: 'opus',
      resetsAt: new Date(NOW + 48 * HOUR).toISOString(),
    })
    expect(exhaustedWindow([opus], NOW, 'claude-opus-4-1')).toBe(opus)
    expect(exhaustedWindow([opus], NOW, 'claude-sonnet-4-5')).toBeUndefined()
    // Asked without a model, any used-up window counts.
    expect(exhaustedWindow([opus], NOW)).toBe(opus)
  })
})

describe('pace', () => {
  const week = 7 * 24 * HOUR
  const halfway = window({
    id: 'week',
    label: 'Week',
    windowSeconds: week / 1_000,
    resetsAt: new Date(NOW + week / 2).toISOString(),
  })

  test('the share of the window that has passed', () => {
    expect(elapsedShare(halfway, NOW)).toBe(0.5)
    expect(elapsedShare(halfway, NOW + week)).toBe(1)
    expect(elapsedShare({ ...halfway, windowSeconds: undefined }, NOW)).toBeNull()
    expect(elapsedShare({ ...halfway, resetsAt: undefined }, NOW)).toBeNull()
  })

  test('ahead, on or under pace, five points either way counting as on', () => {
    expect(paceOf({ ...halfway, usedPercent: 56 }, NOW)).toBe('ahead')
    expect(paceOf({ ...halfway, usedPercent: 55 }, NOW)).toBe('on')
    expect(paceOf({ ...halfway, usedPercent: 45 }, NOW)).toBe('on')
    expect(paceOf({ ...halfway, usedPercent: 44 }, NOW)).toBe('under')
    expect(paceOf({ ...halfway, windowSeconds: undefined }, NOW)).toBeNull()
  })
})
