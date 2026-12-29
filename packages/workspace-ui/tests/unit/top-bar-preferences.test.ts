import { describe, expect, test } from 'bun:test'

import {
  DEFAULT_TOP_BAR_ACTIONS,
  defaultTopBarPreferences,
  hiddenTopBarActions,
  isDefaultTopBarPreferences,
  normalizeTopBarPreferences,
  placeTopBarAction,
  readTopBarPreferences,
  resetTopBarPreferences,
  setTopBarNavigationVisible,
  stepTopBarAction,
  TOP_BAR_ACTIONS,
  TOP_BAR_PREFERENCES_STORAGE_KEY,
  writeTopBarPreferences,
} from '../../src/top-bar-preferences'

describe('top-bar preferences', () => {
  test('defaults show runtime resources, appearance, notifications, and navigation arrows', () => {
    expect(defaultTopBarPreferences).toEqual({
      version: 1,
      actions: DEFAULT_TOP_BAR_ACTIONS,
      showNavigation: true,
    })
    expect(isDefaultTopBarPreferences(defaultTopBarPreferences)).toBe(true)
    expect(hiddenTopBarActions(defaultTopBarPreferences)).toEqual(['search', 'settings', 'help'])
  })

  test('normalizes valid records, drops duplicates and unknown ids, and falls back on bad data', () => {
    expect(
      normalizeTopBarPreferences({
        version: 1,
        actions: ['notifications', 'unknown', 'resources', 'notifications'],
        showNavigation: false,
      })
    ).toEqual({
      version: 1,
      actions: ['notifications', 'resources'],
      showNavigation: false,
    })
    expect(normalizeTopBarPreferences(null)).toEqual(defaultTopBarPreferences)
    expect(normalizeTopBarPreferences({ version: 2, actions: [] })).toEqual(
      defaultTopBarPreferences
    )
    expect(normalizeTopBarPreferences({ version: 1, actions: 'bad' })).toEqual(
      defaultTopBarPreferences
    )
  })

  test('reads and writes storage safely', () => {
    const store = new Map<string, string>()
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value)
      },
    }
    expect(readTopBarPreferences(storage)).toEqual(defaultTopBarPreferences)
    const custom = placeTopBarAction(
      placeTopBarAction(defaultTopBarPreferences, 'settings', true, 0),
      'resources',
      false
    )
    writeTopBarPreferences(custom, storage)
    expect(readTopBarPreferences(storage)).toEqual({
      version: 1,
      actions: ['settings', 'appearance', 'notifications'],
      showNavigation: true,
    })
    store.set(TOP_BAR_PREFERENCES_STORAGE_KEY, '{broken json')
    expect(readTopBarPreferences(storage)).toEqual(defaultTopBarPreferences)
  })

  test('adds, removes, reorders, and steps actions predictably', () => {
    // Reorder within visible actions
    const moved = placeTopBarAction(defaultTopBarPreferences, 'notifications', true, 0)
    expect(moved.actions).toEqual(['notifications', 'resources', 'appearance'])
    expect(isDefaultTopBarPreferences(moved)).toBe(false)

    // Remove an action
    const removed = placeTopBarAction(moved, 'appearance', false)
    expect(removed.actions).toEqual(['notifications', 'resources'])
    expect(hiddenTopBarActions(removed)).toContain('appearance')

    // Add a hidden action at a specific slot
    const added = placeTopBarAction(removed, 'search', true, 1)
    expect(added.actions).toEqual(['notifications', 'search', 'resources'])

    // Step left/right through the visible row and into hidden
    const steppedLeft = stepTopBarAction(added, 'search', -1)
    expect(steppedLeft.actions).toEqual(['search', 'notifications', 'resources'])
    expect(stepTopBarAction(steppedLeft, 'search', -1)).toBe(steppedLeft)

    const steppedOffEnd = stepTopBarAction(steppedLeft, 'resources', 1)
    expect(steppedOffEnd.actions).toEqual(['search', 'notifications'])

    // Step left on a hidden item appends it to visible actions
    const restoredByStep = stepTopBarAction(steppedOffEnd, 'resources', -1)
    expect(restoredByStep.actions).toEqual(['search', 'notifications', 'resources'])
    // Step right on a hidden item is a no-op
    expect(stepTopBarAction(steppedOffEnd, 'help', 1)).toBe(steppedOffEnd)
  })

  test('toggles navigation visibility and resets to defaults', () => {
    const noNav = setTopBarNavigationVisible(defaultTopBarPreferences, false)
    expect(noNav.showNavigation).toBe(false)
    expect(isDefaultTopBarPreferences(noNav)).toBe(false)
    expect(setTopBarNavigationVisible(noNav, false)).toBe(noNav)
    expect(resetTopBarPreferences()).toEqual(defaultTopBarPreferences)
    expect(TOP_BAR_ACTIONS.length).toBe(6)
  })
})
