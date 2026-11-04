import { describe, expect, test } from 'bun:test'
import {
  HARNESS_EFFORT_LABELS,
  HARNESS_EFFORT_LEVELS,
  harnessEffortLevels,
  isHarnessEffort,
} from '../src/harness-launch-options.ts'

describe('harness launch options', () => {
  test('offers each family only the levels its CLI takes', () => {
    expect(harnessEffortLevels('claude-code')).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    expect(harnessEffortLevels('codex')).toEqual(['low', 'medium', 'high'])
    expect(harnessEffortLevels('pi')).toEqual(['low', 'medium', 'high', 'xhigh'])
  })

  test('a family without a reasoning control, or no family, offers none', () => {
    expect(harnessEffortLevels('opencode')).toEqual([])
    expect(harnessEffortLevels(undefined)).toEqual([])
  })

  test('accepts only a level the family takes', () => {
    expect(isHarnessEffort('claude-code', 'max')).toBe(true)
    expect(isHarnessEffort('codex', 'max')).toBe(false)
    expect(isHarnessEffort('codex', 'high')).toBe(true)
    expect(isHarnessEffort('opencode', 'low')).toBe(false)
    expect(isHarnessEffort(undefined, 'low')).toBe(false)
    expect(isHarnessEffort('pi', 3)).toBe(false)
  })

  test('every offered level has a label', () => {
    for (const levels of Object.values(HARNESS_EFFORT_LEVELS))
      for (const level of levels) expect(HARNESS_EFFORT_LABELS[level]).toBeTruthy()
  })
})
