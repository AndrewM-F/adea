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
    ])
  })

  test('only Agent and Dev are on by default', () => {
    expect(builtInApps.filter((app) => app.defaultEnabled).map((app) => app.id)).toEqual([
      'agent',
      'dev',
    ])
  })

  test('only Virtual, Agent and Kanban are still drawn by the shell', () => {
    expect(builtInApps.filter((app) => app.shellDrawn).map((app) => app.id)).toEqual([
      'virtual',
      'agent',
      'kanban',
    ])
  })

  test('Dev draws its workspace and its utilities through the SDK', () => {
    const dev = builtInApps.find((app) => app.id === 'dev')
    expect(typeof dev?.main).toBe('function')
    expect(typeof dev?.utilities).toBe('function')
  })

  test('apps the shell does not draw load their view lazily', () => {
    for (const app of builtInApps) {
      if (app.shellDrawn) continue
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
