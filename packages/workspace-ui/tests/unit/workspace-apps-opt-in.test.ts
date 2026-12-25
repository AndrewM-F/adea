import { expect, test } from 'bun:test'

import '../fixtures/built-in-apps'
import {
  defaultRailPreferences,
  readRailPreferences,
  writeRailPreferences,
  normalizeRailPreferences,
} from '../../src/rail-preferences'
import { defineApp, fullWidth } from '@adea-ai/app-sdk/define'
import { registerApps, unregisterApp } from '@adea-ai/app-sdk/registry'
import {
  allWorkspaceApps,
  appsTurnedOffByReset,
  enabledWorkspaceApps,
  enableInstalledApp,
  railWorkspaceApps,
  resolveWorkspaceApp,
  setWorkspaceAppEnabled,
  reorderWorkspaceAppsRelativeTo,
} from '../../src/workspace-apps'

const ids = (preferences = defaultRailPreferences) =>
  enabledWorkspaceApps(preferences).map((app) => app.id)

function blockedStorage() {
  throw new Error('Storage access denied')
}

test('a fresh or unreadable store enables only Agent and Dev; every extra registry entry is opt-in', () => {
  expect(ids(readRailPreferences(undefined))).toEqual(['agent', 'dev'])
  expect(ids(readRailPreferences({ getItem: () => null, setItem() {} }))).toEqual(['agent', 'dev'])
  expect(ids(normalizeRailPreferences({ version: 99 }).value)).toEqual(['agent', 'dev'])
  for (const app of allWorkspaceApps())
    if (app.id !== 'agent' && app.id !== 'dev') expect(ids()).not.toContain(app.id)
})

test('enabling an extra view persists across reload; disabling an active extra falls back to a core view', () => {
  const values = new Map<string, string>()
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value)
    },
  }
  let preferences = setWorkspaceAppEnabled(defaultRailPreferences, 'virtual', true)
  preferences = setWorkspaceAppEnabled(preferences, 'kanban', true)
  preferences = setWorkspaceAppEnabled(preferences, 'source-control', true)
  writeRailPreferences(storage, preferences)
  expect(ids(readRailPreferences(storage))).toEqual([
    'agent',
    'dev',
    'virtual',
    'kanban',
    'source-control',
  ])
  preferences = setWorkspaceAppEnabled(readRailPreferences(storage), 'virtual', false)
  expect(resolveWorkspaceApp(preferences, 'virtual')?.id).toBe('agent')
  preferences = setWorkspaceAppEnabled(preferences, 'agent', false)
  expect(resolveWorkspaceApp(preferences, 'virtual')?.id).toBe('dev')
  writeRailPreferences(storage, preferences)
  expect(ids(readRailPreferences(storage))).toEqual(['dev', 'kanban', 'source-control'])
})

test('valid legacy records preserve explicit extra views, hidden choices, order and unknown IDs', () => {
  const legacy = {
    version: 1,
    order: ['app:future', 'virtual', 'dev', 'kanban', 'source-control', 'agent'],
    hidden: ['source-control', 'agent', 'app:hidden'],
  }
  const restored = normalizeRailPreferences(legacy).value
  expect(restored).toEqual(legacy)
  expect(ids(restored)).toEqual(['virtual', 'dev', 'kanban'])
  expect(resolveWorkspaceApp(restored, 'virtual')?.id).toBe('virtual')
  expect(resolveWorkspaceApp(restored, 'source-control')?.id).toBe('dev')
})

test('missing legacy IDs and browsing/reordering extras cannot implicitly enable optional views', () => {
  expect(ids(normalizeRailPreferences({ version: 1, order: ['dev'], hidden: [] }).value)).toEqual([
    'dev',
    'agent',
  ])
  const moved = reorderWorkspaceAppsRelativeTo(defaultRailPreferences, 'virtual', 'agent')
  expect(ids(moved)).toEqual(['agent', 'dev'])
  expect(moved.hidden).toContain('virtual')
  expect(moved.hidden).toContain('kanban')
  expect(moved.hidden).toContain('source-control')
})

test('a disabled or unknown route never falls back into another optional app', () => {
  let preferences = setWorkspaceAppEnabled(defaultRailPreferences, 'virtual', true)
  preferences = setWorkspaceAppEnabled(preferences, 'agent', false)
  preferences = setWorkspaceAppEnabled(preferences, 'dev', false)
  expect(resolveWorkspaceApp(preferences, 'virtual')?.id).toBe('virtual')
  expect(resolveWorkspaceApp(preferences, 'kanban')).toBeUndefined()
  expect(resolveWorkspaceApp(preferences, 'unknown')).toBeUndefined()
})

test('blocked browser storage access retains core-only defaults and does not break in-memory choices', () => {
  expect(ids(readRailPreferences(blockedStorage))).toEqual(['agent', 'dev'])
  const enabled = setWorkspaceAppEnabled(readRailPreferences(blockedStorage), 'virtual', true)
  expect(ids(enabled)).toContain('virtual')
  expect(() => writeRailPreferences(blockedStorage, enabled)).not.toThrow()
})

test('an app installed while it cannot load (safe mode) is in the rail once it does', () => {
  const id = 'dev.example.notes'
  const enabled = enableInstalledApp(defaultRailPreferences, id)
  expect(enabled.order).toEqual(['agent', 'dev', id])
  // Installed again after it was turned off: on, in the place it had.
  const again = enableInstalledApp({ version: 1, order: ['agent', id, 'dev'], hidden: [id] }, id)
  expect(again).toEqual({ version: 1, order: ['agent', id, 'dev'], hidden: [] })
})

test('Reset Navigation names every app it turns off, and only those', () => {
  let preferences = setWorkspaceAppEnabled(defaultRailPreferences, 'kanban', true)
  preferences = setWorkspaceAppEnabled(preferences, 'agent', false)
  expect(appsTurnedOffByReset(preferences)).toEqual(['kanban'])
  expect(appsTurnedOffByReset(defaultRailPreferences)).toEqual([])
})

test('an app with only Home cards is on or off but never a view: no rail button, no blank page', () => {
  const id = 'dev.example.card'
  registerApps(
    [
      defineApp({
        id,
        name: 'Card',
        description: 'Only a Home card.',
        icon: () => null,
        surface: 'dev',
        layout: fullWidth,
        widgets: [{ id: 'today', title: 'Today', icon: () => null, body: async () => () => null }],
      }),
    ],
    'installed'
  )
  try {
    const on = setWorkspaceAppEnabled(defaultRailPreferences, id, true)
    expect(ids(on)).toEqual(['agent', 'dev', id])
    expect(railWorkspaceApps(on).map((app) => app.id)).toEqual(['agent', 'dev'])
    expect(resolveWorkspaceApp(on, id)?.id).toBe('agent')
  } finally {
    unregisterApp(id)
  }
})
