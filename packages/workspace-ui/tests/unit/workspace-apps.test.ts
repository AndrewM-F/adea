import { expect, test } from 'bun:test'
import {
  defaultRailPreferences,
  readRailPreferences,
  writeRailPreferences,
} from '../../src/rail-preferences'
import {
  enabledWorkspaceApps,
  orderedWorkspaceApps,
  reorderWorkspaceAppsRelativeTo,
  resolveWorkspaceApp,
  setWorkspaceAppEnabled,
} from '../../src/workspace-apps'

test('Agent/Dev start enabled and extra destinations require explicit enablement', () => {
  expect(enabledWorkspaceApps(defaultRailPreferences).map((app) => app.id)).toEqual([
    'agent',
    'dev',
  ])
  expect(resolveWorkspaceApp(defaultRailPreferences, 'kanban')?.id).toBe('agent')
  const withoutKanban = setWorkspaceAppEnabled(defaultRailPreferences, 'kanban', false)
  expect(enabledWorkspaceApps(withoutKanban).map((app) => app.id)).toEqual(['agent', 'dev'])
  const next = setWorkspaceAppEnabled(defaultRailPreferences, 'source-control', true)
  expect(enabledWorkspaceApps(next).map((app) => app.id)).toEqual([
    'agent',
    'dev',
    'source-control',
  ])
  expect(defaultRailPreferences.order).toEqual(['agent', 'dev'])
})

test('App Library order shares rail placements and retains filtered, hidden, and unknown ids', () => {
  const source = {
    version: 1 as const,
    order: ['virtual', 'app:future', 'agent', 'dev'],
    hidden: ['agent', 'app:future'],
  }

  expect(orderedWorkspaceApps(source).map((app) => app.id)).toEqual([
    'virtual',
    'agent',
    'dev',
    'kanban',
    'source-control',
    'usage',
  ])

  const moved = reorderWorkspaceAppsRelativeTo(source, 'source-control', 'dev', 'before')
  expect(moved.order).toEqual([
    'virtual',
    'app:future',
    'agent',
    'source-control',
    'dev',
    'kanban',
    'usage',
  ])
  expect(moved.hidden).toEqual(['agent', 'app:future', 'kanban', 'source-control', 'usage'])
  expect(enabledWorkspaceApps(moved).map((app) => app.id)).toEqual(['virtual', 'dev'])

  const enabled = setWorkspaceAppEnabled(moved, 'source-control', true)
  expect(enabledWorkspaceApps(enabled).map((app) => app.id)).toEqual([
    'virtual',
    'source-control',
    'dev',
  ])
})

test('App Library no-op moves leave the canonical record unchanged', () => {
  expect(reorderWorkspaceAppsRelativeTo(defaultRailPreferences, 'agent', 'dev', 'before')).toBe(
    defaultRailPreferences
  )
})

test('disabling an active app selects an enabled destination, or Library when all are off', () => {
  let next = setWorkspaceAppEnabled(defaultRailPreferences, 'agent', false)
  expect(resolveWorkspaceApp(next, 'agent')?.id).toBe('dev')
  next = setWorkspaceAppEnabled(next, 'kanban', false)
  next = setWorkspaceAppEnabled(setWorkspaceAppEnabled(next, 'dev', false), 'virtual', false)
  expect(resolveWorkspaceApp(next, 'dev')).toBeUndefined()
  expect(enabledWorkspaceApps(next)).toEqual([])
  next = setWorkspaceAppEnabled(next, 'agent', true)
  expect(resolveWorkspaceApp(next, 'agent')?.id).toBe('agent')
})

test('unknown external contribution IDs cannot register destinations and survive persistence', () => {
  const source = {
    version: 1 as const,
    order: ['app:untrusted', 'dev', 'agent', 'virtual'],
    hidden: ['app:future'],
  }
  expect(setWorkspaceAppEnabled(source, 'app:untrusted', true)).toBe(source)
  const values = new Map<string, string>()
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value)
    },
  }
  const next = setWorkspaceAppEnabled(source, 'source-control', true)
  writeRailPreferences(storage, next)
  const restored = readRailPreferences(storage)
  expect(restored.order[0]).toBe('app:untrusted')
  expect(restored.hidden).toContain('app:future')
  expect(resolveWorkspaceApp(restored, 'source-control')?.view).toBe('dev')
  expect(enabledWorkspaceApps(restored).some((app) => (app.id as string) === 'app:untrusted')).toBe(
    false
  )
})
