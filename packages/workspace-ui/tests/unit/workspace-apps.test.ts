import { expect, test } from 'bun:test'

import '../fixtures/built-in-apps'
import {
  defaultRailPreferences,
  readRailPreferences,
  writeRailPreferences,
} from '../../src/rail-preferences'
import {
  allWorkspaceApps,
  enabledWorkspaceApps,
  orderedWorkspaceApps,
  reorderWorkspaceAppsRelativeTo,
  replacesOpenApp,
  resolveWorkspaceApp,
  setWorkspaceAppEnabled,
  workspaceFrameLayout,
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

test('a rail that turns off the open app would put Agent in its place', () => {
  const withoutDev = setWorkspaceAppEnabled(defaultRailPreferences, 'dev', false)
  expect(replacesOpenApp(defaultRailPreferences, withoutDev, 'dev')).toBe(true)
  expect(replacesOpenApp(defaultRailPreferences, withoutDev, 'agent')).toBe(false)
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

const layoutOf = (id: string) => allWorkspaceApps().find((app) => app.id === id)?.layout

test('each view composes its frame, and full-width pages have no sidebar to toggle', () => {
  expect(layoutOf('agent')).toEqual({ sidebar: true, utilities: true })
  expect(layoutOf('dev')).toEqual({ sidebar: true, utilities: true })
  expect(layoutOf('virtual')).toEqual({ sidebar: true, utilities: true })
  expect(layoutOf('source-control')).toEqual({ sidebar: true, utilities: false })
  expect(layoutOf('kanban')).toEqual({ sidebar: false, utilities: false })
  expect(layoutOf('usage')).toEqual({ sidebar: false, utilities: false })

  const agent = allWorkspaceApps().find((app) => app.id === 'agent')
  const none = { sidebar: false, utilities: false }
  // The App Library is a page of its own, whatever app was open before it.
  expect(workspaceFrameLayout({ app: agent, libraryOpen: true })).toEqual(none)
  expect(workspaceFrameLayout({ app: undefined, libraryOpen: false })).toEqual(none)
  expect(workspaceFrameLayout({ app: agent, libraryOpen: false, designerActive: true })).toEqual(
    none
  )
  // Home lays over the Agent route but is a full-width page.
  expect(workspaceFrameLayout({ app: agent, libraryOpen: false, homeOpen: true })).toEqual(none)
  expect(workspaceFrameLayout({ app: agent, libraryOpen: false })).toEqual({
    sidebar: true,
    utilities: true,
  })
  // A region that is not mounted yet offers no toggle.
  expect(
    workspaceFrameLayout({
      app: agent,
      libraryOpen: false,
      sidebarUnavailable: true,
      utilitiesUnavailable: true,
    })
  ).toEqual(none)
})

test('duplicate and unknown placements preserve first position and registry identity', () => {
  const preferences = Object.freeze({
    version: 1 as const,
    order: Object.freeze(['missing', 'kanban', 'virtual', 'kanban', 'agent', 'missing']),
    hidden: Object.freeze(['virtual', 'missing']),
  })
  const before = allWorkspaceApps()
  const ordered = orderedWorkspaceApps(preferences)
  expect(ordered.map((app) => app.id)).toEqual([
    'kanban',
    'virtual',
    'agent',
    'dev',
    'source-control',
    'usage',
  ])
  for (const app of ordered) expect(app).toBe(before.find((entry) => entry.id === app.id))
  const enabled = enabledWorkspaceApps(preferences)
  expect(enabled.map((app) => app.id)).toEqual(['kanban', 'agent', 'dev'])
  expect(enabled[0]).toBe(ordered[0])
  expect(enabled[2]).toBe(ordered[3])
  expect(orderedWorkspaceApps(preferences)).toEqual(ordered)
})

test('a missing default stays hidden when omitted optional apps are listed', () => {
  const preferences = { version: 1 as const, order: ['usage'], hidden: ['agent'] }
  expect(enabledWorkspaceApps(preferences).map((app) => app.id)).toEqual(['usage', 'dev'])
  expect(orderedWorkspaceApps(preferences)).toEqual([
    ...allWorkspaceApps().filter((app) => app.id === 'usage'),
    ...allWorkspaceApps().filter((app) => app.id !== 'usage'),
  ])
})
