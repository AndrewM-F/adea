import { describe, expect, test } from 'bun:test'

import { registeredAppsSnapshot, resetAppRegistryForTests } from '@adea-ai/app-sdk/registry'

import { builtInApps, registerBuiltInApps } from '../../src/registry'

describe('built-in apps', () => {
  test('every app has a unique id, in the default App Library order', () => {
    expect(builtInApps.map((app) => app.id)).toEqual([
      'virtual',
      'agent',
      'dev',
      'kanban',
      'source-control',
      'usage',
      'home',
      'library',
      'settings',
    ])
  })

  test('Home, the App Library and Settings are part of the frame, never listed as apps', () => {
    expect(builtInApps.filter((app) => app.system).map((app) => app.id)).toEqual([
      'home',
      'library',
      'settings',
    ])
  })

  test('only Agent and Dev are on by default', () => {
    expect(builtInApps.filter((app) => app.defaultEnabled).map((app) => app.id)).toEqual([
      'agent',
      'dev',
    ])
  })

  test('Agent and Virtual stay mounted once shown; Kanban is the Agent app in its board mode', () => {
    expect(builtInApps.filter((app) => app.keepMounted).map((app) => app.id)).toEqual([
      'virtual',
      'agent',
    ])
    const kanban = builtInApps.find((app) => app.id === 'kanban')
    expect(kanban?.modeOf).toEqual({ app: 'agent', mode: 'board' })
    expect(kanban?.main).toBeUndefined()
  })

  test('Agent offers the search palette over every view', () => {
    expect(
      builtInApps.filter((app) => app.panels?.includes('search')).map((app) => app.id)
    ).toEqual(['agent'])
  })

  test('Agent and Virtual share one Threads region on the right', () => {
    const agent = builtInApps.find((app) => app.id === 'agent')
    const virtual = builtInApps.find((app) => app.id === 'virtual')
    expect(typeof agent?.utilities).toBe('function')
    expect(agent?.utilities).toBe(virtual?.utilities)
  })

  test('Dev draws its workspace and its utilities through the SDK', () => {
    const dev = builtInApps.find((app) => app.id === 'dev')
    expect(typeof dev?.main).toBe('function')
    expect(typeof dev?.utilities).toBe('function')
  })

  test('every app draws through the SDK: a lazy main region, or the region of the app it is a mode of', () => {
    for (const app of builtInApps) {
      if (app.modeOf) {
        expect(typeof builtInApps.find(({ id }) => id === app.modeOf?.app)?.main).toBe('function')
        continue
      }
      // Settings only contributes pages; the frame's Settings dialog draws them.
      if (app.id === 'settings') continue
      expect(typeof app.main).toBe('function')
    }
  })

  test('registers once', () => {
    resetAppRegistryForTests()
    registerBuiltInApps()
    registerBuiltInApps()
    expect(registeredAppsSnapshot()).toHaveLength(builtInApps.length)
    expect(registeredAppsSnapshot().every((app) => app.origin === 'built-in')).toBe(true)
  })
})
