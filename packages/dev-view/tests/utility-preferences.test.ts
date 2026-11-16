import { describe, expect, test } from 'bun:test'

import {
  defaultLeftUtilitySize,
  defaultRightUtilitySize,
  defaultUtilityPreferences,
  rightUtilityMinimum,
  snapUtilitySize,
  utilitySizeSteps,
} from '../src/utility-preferences'

describe('utility size steps and defaults', () => {
  test('the right ladder tops at 600 and both defaults sit on their ladders', () => {
    expect(utilitySizeSteps.left).toEqual([240, 288, 336, 384])
    expect(utilitySizeSteps.right).toEqual([240, 288, 336, 384, 448, 480, 512, 600])
    expect(defaultLeftUtilitySize).toBe(240)
    expect(defaultRightUtilitySize).toBe(480)
    expect(utilitySizeSteps.left).toContain(defaultLeftUtilitySize)
    expect(utilitySizeSteps.right).toContain(defaultRightUtilitySize)
  })

  test('default preferences seed six collapsed panes with the per-side defaults', () => {
    const preferences = defaultUtilityPreferences()
    expect(preferences.map((item) => item.pane)).toEqual([
      'files',
      'source_control',
      'browser',
      'devices',
      'agents',
      'history',
    ])
    // First run opens on the center panes: every utility slot starts
    // collapsed and the toolbar toggle opens one on demand.
    expect(preferences.map((item) => item.visible)).toEqual([
      false,
      false,
      false,
      false,
      false,
      false,
    ])
    for (const item of preferences) {
      const expected = item.side === 'left' ? defaultLeftUtilitySize : defaultRightUtilitySize
      expect(item.size).toBe(expected)
      expect(item.lastNonzeroSize).toBe(expected)
    }
  })

  test('the left pane snaps to its steps; the right pane resizes freely from its minimum', () => {
    expect(snapUtilitySize(300, 'left')).toBe(288)
    expect(snapUtilitySize(1000, 'left')).toBe(384)
    // Right: any whole width, no widest one.
    expect(snapUtilitySize(557.4, 'right')).toBe(557)
    expect(snapUtilitySize(1400, 'right')).toBe(1400)
    expect(snapUtilitySize(100, 'right')).toBe(rightUtilityMinimum)
    expect(snapUtilitySize(Number.NaN, 'right')).toBe(defaultRightUtilitySize)
    expect(snapUtilitySize(Number.NaN, 'left')).toBe(defaultLeftUtilitySize)
    expect(snapUtilitySize(Number.POSITIVE_INFINITY, 'left')).toBe(defaultLeftUtilitySize)
  })
})
