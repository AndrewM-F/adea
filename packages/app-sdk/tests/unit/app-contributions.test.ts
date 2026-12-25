import { describe, expect, test } from 'bun:test'

import { defineApp, fullWidth, type AppDefinition } from '../../src/define'
import {
  APP_SETTINGS_GROUP,
  appSettingsPageKey,
  contributionKey,
  registerApps,
  registeredApps,
  registeredAppsSnapshot,
  resetAppRegistryForTests,
  settingsPageContributions,
  widgetContributions,
} from '../../src/registry'

const Icon = () => null
const body = async () => () => null

function app(overrides: Partial<AppDefinition> = {}): AppDefinition {
  return defineApp({
    id: 'notes',
    name: 'Notes',
    description: 'Quick notes.',
    icon: Icon,
    surface: 'dev',
    layout: fullWidth,
    main: body,
    ...overrides,
  })
}

describe('contributions in defineApp', () => {
  test('an app may contribute without a main view of its own', () => {
    const defined = app({
      main: undefined,
      widgets: [{ id: 'today', title: 'Today', icon: Icon, body }],
    })
    expect(defined.widgets?.map((widget) => widget.id)).toEqual(['today'])
    expect(Object.isFrozen(defined.widgets)).toBe(true)
    expect(Object.isFrozen(defined.widgets?.[0])).toBe(true)
    expect(() => app({ main: undefined })).toThrow('needs main')
  })

  test('contribution ids are words, unique within the app', () => {
    expect(() =>
      app({
        widgets: [
          { id: 'today', title: 'Today', icon: Icon, body },
          { id: 'today', title: 'Again', icon: Icon, body },
        ],
      })
    ).toThrow('duplicate widget today')
    expect(() =>
      app({ settingsPages: [{ id: 'Bad Page', label: 'Bad', group: 'Apps', icon: Icon, body }] })
    ).toThrow('invalid settings page id')
  })

  test('only a built-in app is part of the frame', () => {
    expect(() => app({ id: 'dev.example.home', system: true })).toThrow('only a built-in app')
    expect(app({ system: true }).system).toBe(true)
  })
})

describe('contribution registry', () => {
  test('an installed app’s contributions are keyed under its id, so none shadows a built-in one', () => {
    resetAppRegistryForTests()
    registerApps(
      [
        app({
          id: 'dev.example.notes',
          widgets: [{ id: 'today', title: 'Theirs', icon: Icon, body }],
        }),
      ],
      'installed'
    )
    registerApps([app({ widgets: [{ id: 'today', title: 'Ours', icon: Icon, body }] })], 'built-in')
    const widgets = widgetContributions(registeredAppsSnapshot())
    expect(widgets.map((widget) => [widget.key, widget.title, widget.app.id])).toEqual([
      ['today', 'Ours', 'notes'],
      ['dev-example-notes-today', 'Theirs', 'dev.example.notes'],
    ])
    expect(contributionKey({ id: 'dev.example.notes', origin: 'installed' }, 'x')).toBe(
      'dev-example-notes-x'
    )
  })

  test('an app’s settings fields get a page of their own after its own pages', () => {
    resetAppRegistryForTests()
    registerApps(
      [
        app({
          settingsPages: [
            { id: 'notes-sync', label: 'Sync', group: 'Workflows', icon: Icon, body },
          ],
          settings: [{ key: 'wrap', label: 'Wrap', type: 'switch', default: true }],
        }),
      ],
      'built-in'
    )
    registerApps(
      [
        app({
          id: 'dev.example.notes',
          settings: [{ key: 'token', label: 'Token', type: 'secret' }],
        }),
      ],
      'installed'
    )
    const pages = settingsPageContributions(registeredAppsSnapshot())
    expect(pages.map((page) => [page.key, page.group, page.body ? 'body' : 'fields'])).toEqual([
      ['notes-sync', 'Workflows', 'body'],
      ['notes', APP_SETTINGS_GROUP, 'fields'],
      ['dev-example-notes-settings', APP_SETTINGS_GROUP, 'fields'],
    ])
    expect(pages[2]?.fields?.[0]?.key).toBe('token')
  })
})

test('a registration reads back at once, before Solid flushes', () => {
  resetAppRegistryForTests()
  registerApps([app()], 'built-in')
  expect(registeredApps().map(({ id }) => id)).toEqual(['notes'])
  resetAppRegistryForTests()
})

describe("an app's own settings page", () => {
  test('is the page for its fields, else the first page it gives, else none', () => {
    const page = { id: 'extra', label: 'Extra', group: 'Apps', icon: Icon, body }
    const field = { key: 'token', type: 'secret', label: 'Token' } as const
    resetAppRegistryForTests()
    registerApps(
      [
        app({ id: 'dev.example.both', settings: [field], settingsPages: [page] }),
        app({ id: 'dev.example.page', settingsPages: [page] }),
        app({ id: 'dev.example.none' }),
      ],
      'installed'
    )
    expect(appSettingsPageKey('dev.example.both')).toBe('dev-example-both-settings')
    expect(appSettingsPageKey('dev.example.page')).toBe('dev-example-page-extra')
    expect(appSettingsPageKey('dev.example.none')).toBeUndefined()
    resetAppRegistryForTests()
  })
})
