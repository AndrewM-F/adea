import { describe, expect, test } from 'bun:test'

import { AppDefinitionError, defineApp, fullWidth, type AppDefinition } from '../../src/define'
import { createAppHost } from '../../src/host'
import {
  findApp,
  registerApps,
  registeredAppsSnapshot,
  resetAppRegistryForTests,
  unregisterApp,
} from '../../src/registry'
import {
  coerceSetting,
  resolveSettings,
  settingDefaults,
  type AppSettingField,
} from '../../src/settings'
import {
  APP_SDK_MAJOR,
  AppModuleError,
  loadAppModule,
  SHARED_MODULE_SPECIFIERS,
} from '../../src/shared-modules'

const Icon = () => null
const importing = (module: unknown) => async () => module
const main = async () => () => null

function app(overrides: Partial<AppDefinition> = {}): AppDefinition {
  return defineApp({
    id: 'notes',
    name: 'Notes',
    description: 'Quick notes.',
    icon: Icon,
    surface: 'dev',
    layout: fullWidth,
    main,
    ...overrides,
  })
}

describe('defineApp', () => {
  test('accepts short built-in ids and reverse-DNS installed ids', () => {
    expect(app().id).toBe('notes')
    expect(app({ id: 'dev.example.notes' }).id).toBe('dev.example.notes')
  })

  test('refuses definitions the shell could not draw', () => {
    expect(() => app({ id: 'Bad Id' })).toThrow(AppDefinitionError)
    expect(() => app({ main: undefined })).toThrow('needs main')
    expect(() => app({ sidebar: main })).toThrow('layout.sidebar is off')
    expect(() =>
      app({
        settings: [
          { key: 'a', label: 'A', type: 'switch', default: true },
          { key: 'a', label: 'A again', type: 'switch', default: false },
        ],
      })
    ).toThrow('duplicate setting a')
  })

  test('shell-drawn apps need no main region', () => {
    expect(app({ main: undefined, shellDrawn: true }).shellDrawn).toBe(true)
  })

  test('freezes the definition and its layout', () => {
    const defined = app()
    expect(Object.isFrozen(defined)).toBe(true)
    expect(Object.isFrozen(defined.layout)).toBe(true)
  })
})

describe('registry', () => {
  test('keeps built-in apps first and never lets an installed app take a built-in id', () => {
    resetAppRegistryForTests()
    registerApps([app({ id: 'dev.example.notes' })], 'installed')
    registerApps([app()], 'built-in')
    expect(registeredAppsSnapshot().map((entry) => [entry.id, entry.origin])).toEqual([
      ['notes', 'built-in'],
      ['dev.example.notes', 'installed'],
    ])
    expect(() => registerApps([app()], 'installed')).toThrow('already registered')
  })

  test('an installed app update replaces it; built-in apps cannot be unregistered', () => {
    resetAppRegistryForTests()
    registerApps([app()], 'built-in')
    registerApps([app({ id: 'dev.example.notes', name: 'Old' })], 'installed')
    registerApps([app({ id: 'dev.example.notes', name: 'New' })], 'installed')
    expect(findApp('dev.example.notes')?.name).toBe('New')
    unregisterApp('notes')
    unregisterApp('dev.example.notes')
    expect(registeredAppsSnapshot().map((entry) => entry.id)).toEqual(['notes'])
  })
})

describe('settings', () => {
  const fields: AppSettingField[] = [
    { key: 'wrap', label: 'Wrap', type: 'switch', default: true },
    {
      key: 'view',
      label: 'View',
      type: 'choice',
      default: 'list',
      options: [
        { value: 'list', label: 'List' },
        { value: 'grid', label: 'Grid' },
      ],
    },
    { key: 'limit', label: 'Limit', type: 'number', default: 10, min: 1, max: 50 },
  ]

  test('defaults, then stored values that are still valid', () => {
    expect(settingDefaults(fields)).toEqual({ wrap: true, view: 'list', limit: 10 })
    expect(resolveSettings(fields, { wrap: false, view: 'table', limit: 99, gone: 1 })).toEqual({
      wrap: false,
      view: 'list',
      limit: 10,
    })
    expect(coerceSetting(fields[1]!, 'grid')).toBe('grid')
  })
})

describe('host', () => {
  test('a host built from nothing is complete and keeps settings in memory', () => {
    const host = createAppHost({ app: { id: 'notes', name: 'Notes' } })
    expect(host.openExternal).toBeUndefined()
    expect(host.granted('project-files')).toBe(true)
    expect(host.sidecar()()).toEqual({ status: 'unavailable' })
    host.setSetting('wrap', false)
    expect(host.settings()).toEqual({ wrap: false })
  })
})

describe('shared modules', () => {
  test('installed apps share Solid and the SDK with the host', () => {
    expect(APP_SDK_MAJOR).toBe(1)
    expect(SHARED_MODULE_SPECIFIERS).toContain('solid-js')
    expect(SHARED_MODULE_SPECIFIERS).toContain('@adea-ai/app-sdk/host')
  })

  test('loadAppModule checks the SDK major, the default export and the id', async () => {
    const installed = app({ id: 'dev.example.notes' })
    const expected = { id: 'dev.example.notes', sdk: APP_SDK_MAJOR }
    expect((await loadAppModule('/__apps/x', expected, importing({ default: installed }))).id).toBe(
      'dev.example.notes'
    )
    await expect(
      loadAppModule('/__apps/x', { ...expected, sdk: 99 }, importing({ default: installed }))
    ).rejects.toBeInstanceOf(AppModuleError)
    await expect(loadAppModule('/__apps/x', expected, importing({}))).rejects.toBeInstanceOf(
      AppModuleError
    )
    await expect(
      loadAppModule(
        '/__apps/x',
        { ...expected, id: 'dev.example.other' },
        importing({ default: installed })
      )
    ).rejects.toBeInstanceOf(AppModuleError)
  })
})
