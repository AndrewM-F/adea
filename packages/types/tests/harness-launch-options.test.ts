import { describe, expect, test } from 'bun:test'
import {
  defaultEffortLevel,
  HARNESS_EFFORT_LABELS,
  HARNESS_EFFORT_LEVELS,
  harnessEffortLevels,
  isHarnessEffort,
  offeredEffortLevels,
  takesTerminalModel,
} from '../src/harness-launch-options.ts'

const model = (...levels: string[]) => ({ capabilities: levels.map((l) => `effort:${l}`) })

describe('harness launch options', () => {
  test('names the families whose terminal takes a model', () => {
    for (const family of ['claude-code', 'codex', 'pi', 'opencode', 'gemini'])
      expect([family, takesTerminalModel(family)]).toEqual([family, true])
    for (const family of ['goose', 'kiro', 'hermes', 'antigravity', 'devin', 'qwen', undefined])
      expect([family, takesTerminalModel(family)]).toEqual([family, false])
    expect(takesTerminalModel('constructor')).toBe(false)
  })

  test('offers each family only the levels its CLI takes', () => {
    expect(harnessEffortLevels('claude-code')).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    expect(harnessEffortLevels('codex')).toEqual(['low', 'medium', 'high', 'xhigh', 'max', 'ultra'])
    expect(harnessEffortLevels('pi')).toEqual(['low', 'medium', 'high', 'xhigh'])
  })

  test('a family without a reasoning control, or no family, offers none', () => {
    expect(harnessEffortLevels('opencode')).toEqual([])
    expect(harnessEffortLevels(undefined)).toEqual([])
    // A name every object inherits is not a family.
    expect(harnessEffortLevels('constructor')).toEqual([])
    expect(isHarnessEffort('toString', 'low')).toBe(false)
    expect(offeredEffortLevels('hasOwnProperty')).toEqual([])
  })

  test('accepts only a level the family takes', () => {
    expect(isHarnessEffort('claude-code', 'max')).toBe(true)
    expect(isHarnessEffort('codex', 'ultra')).toBe(true)
    expect(isHarnessEffort('codex', 'extreme')).toBe(false)
    expect(isHarnessEffort('pi', 'max')).toBe(false)
    expect(isHarnessEffort('codex', 'high')).toBe(true)
    expect(isHarnessEffort('opencode', 'low')).toBe(false)
    expect(isHarnessEffort(undefined, 'low')).toBe(false)
    expect(isHarnessEffort('pi', 3)).toBe(false)
  })

  test('every offered level has a label', () => {
    for (const levels of Object.values(HARNESS_EFFORT_LEVELS))
      for (const level of levels) expect(HARNESS_EFFORT_LABELS[level]).toBeTruthy()
  })

  test('a Codex model offers the levels it advertises, in family order, and the common three otherwise', () => {
    expect(offeredEffortLevels('codex', model('ultra', 'low', 'high', 'max'))).toEqual([
      'low',
      'high',
      'max',
      'ultra',
    ])
    // A level the family does not know is not offered, and nothing advertised means the common three.
    expect(offeredEffortLevels('codex', model('low', 'bogus'))).toEqual(['low'])
    expect(offeredEffortLevels('codex', model('bogus'))).toEqual(['low', 'medium', 'high'])
    expect(offeredEffortLevels('codex', { capabilities: ['vision'] })).toEqual([
      'low',
      'medium',
      'high',
    ])
    expect(offeredEffortLevels('codex')).toEqual(['low', 'medium', 'high'])
  })

  test('other families ignore what a model advertises', () => {
    expect(offeredEffortLevels('pi', { capabilities: ['effort:ultra'] })).toEqual(
      harnessEffortLevels('pi')
    )
    expect(offeredEffortLevels('opencode', { capabilities: ['effort:low'] })).toEqual([])
    expect(offeredEffortLevels(undefined)).toEqual([])
  })

  test('a picker pre-selects the family default, else medium, else the middle level', () => {
    expect(defaultEffortLevel('claude-code', harnessEffortLevels('claude-code'))).toBe('high')
    expect(defaultEffortLevel('codex', harnessEffortLevels('codex'))).toBe('medium')
    expect(defaultEffortLevel('pi', ['off', 'minimal', 'low', 'medium', 'high'])).toBe('medium')
    expect(defaultEffortLevel('claude-code', ['low', 'medium'])).toBe('medium')
    expect(defaultEffortLevel(undefined, ['low', 'high', 'max'])).toBe('high')
    expect(defaultEffortLevel(undefined, ['low', 'high'])).toBe('low')
    expect(defaultEffortLevel('pi', [])).toBeUndefined()
  })
})
