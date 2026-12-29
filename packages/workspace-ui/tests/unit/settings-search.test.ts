import { describe, expect, test } from 'bun:test'
import { registerApps, unregisterApp } from '@adea-ai/app-sdk/registry'
import { flush } from 'solid-js'
import { readdirSync, readFileSync } from 'node:fs'
import { defineApp, fullWidth } from '@adea-ai/app-sdk/define'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { provideSettingsDeviceWorkspace, settingsSections } from '../../src/settings-section'
import {
  scoreSetting,
  searchSettings,
  searchSettingsStrict,
  settingForResultId,
  settingResultId,
  settingsSearchEntries,
} from '../../src/settings-search'

const source = (directory: string): string =>
  readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.[jt]sx?$/.test(entry.name))
    .map((entry) => readFileSync(join(entry.parentPath, entry.name), 'utf8'))
    .join('\n')

const titles = (query: string) => searchSettingsStrict(query).map((entry) => entry.title)

describe('the settings registry', () => {
  test('every id is unique and every section is one the app opens', () => {
    const ids = settingsSearchEntries.map((entry) => entry.id)
    expect(new Set(ids).size).toBe(ids.length)
    const known = new Set<string>([...settingsSections, 'appearance'])
    for (const entry of settingsSearchEntries) expect(known.has(entry.section)).toBe(true)
  })

  test('every label a flash looks for is written in a panel source', () => {
    const panels = [
      join(import.meta.dir, '../../src'),
      join(import.meta.dir, '../../../dev-view/src'),
      join(import.meta.dir, '../../../../apps/web/src/components'),
      // The Voice page is the framework's.
      dirname(fileURLToPath(import.meta.resolve('@adea-ai/app-framework/voice'))),
    ]
      .map(source)
      .join('\n')
    const missing = settingsSearchEntries
      .filter((entry) => entry.flash && entry.section !== 'keyboard')
      .filter(
        (entry) => !panels.includes(`"${entry.label}"`) && !panels.includes(`'${entry.label}'`)
      )
      .map((entry) => entry.id)
    expect(missing).toEqual([])
  })

  test('the keyboard chords are searchable settings', () => {
    expect(searchSettings('toggle focus')[0]?.section).toBe('keyboard')
  })
})

describe('searching settings', () => {
  test('a label ranks above a synonym, and a synonym finds a setting without the word', () => {
    expect(searchSettings('open at login')[0]?.id).toBe('account.open-at-login')
    expect(searchSettings('dark mode')[0]?.id).toBe('appearance.appearance')
    expect(searchSettings('vscode')[0]?.id).toBe('account.default-editor')
  })

  test('the display title is searched as well as the rendered label', () => {
    expect(searchSettings('workspace name')[0]?.id).toBe('workspace-general.name')
  })

  test('a section name counts only when it contains the query', () => {
    const entry = settingsSearchEntries.find(({ id }) => id === 'device-sync.storage')!
    expect(scoreSetting('sync', entry)).toBe(20)
    expect(scoreSetting('snyc', entry)).toBe(0)
  })

  test('nothing matches gibberish or an empty query', () => {
    expect(searchSettings('zzzqqq')).toEqual([])
    expect(searchSettings('   ')).toEqual([])
  })

  test('a result id names its entry again', () => {
    const entry = searchSettings('sound')[0]!
    expect(settingForResultId(settingResultId(entry))).toBe(entry)
    expect(settingForResultId('workspace-settings')).toBeUndefined()
  })

  test('rows of the Settings pages are found by the words they show', () => {
    for (const [section, words] of [
      ['machines', 'Client-only mode'],
      ['machines', 'Relay approval'],
      ['machine-execution', 'Sandbox agents'],
      ['machine-agents', 'Claude Code flags'],
      ['machine-providers', 'Usage limits'],
      ['machine-octy', 'Spend cap'],
      ['machine-connections', 'Figma'],
      ['machine-permissions', 'Automation (Apple Events)'],
      ['agents', 'Sleep idle agents'],
      ['input-notifications', 'Completion sound'],
      ['voice', 'Allow downloads'],
      ['source-control', 'Branch manager'],
      ['top-bar', 'Action buttons'],
      ['workspace-overrides', 'Overrides'],
      ['device-sync', 'Session history'],
    ] as const)
      expect([words, searchSettingsStrict(words).map((entry) => entry.section)]).toEqual([
        words,
        expect.arrayContaining([section]),
      ])
  })

  test('only the rows the shown workspace has are found', () => {
    provideSettingsDeviceWorkspace(true)
    flush()
    expect(titles('guest links')).toEqual([])
    expect(titles('Export Home')).toEqual(['Export Home'])
    expect(titles('adea connect')).toContain('Phones and other machines')
    for (const row of ['Relay approval', 'Storage', 'Runs on'])
      expect(titles(row)).not.toContain(row)
    provideSettingsDeviceWorkspace(false)
    flush()
    expect(titles('guest links')).toContain('Allow guest links')
    expect(titles('Export Home')).not.toContain('Export Home')
    for (const row of ['Relay approval', 'Storage', 'Runs on']) expect(titles(row)).toContain(row)
  })

  test("an app's own page and its settings are found until the app is removed", () => {
    registerApps(
      [
        {
          id: 'me.example.notes',
          name: 'Notes',
          description: 'Notes.',
          icon: () => null,
          surface: 'dev',
          layout: { sidebar: false, utilities: false },
          main: async () => () => null,
          settings: [{ key: 'limit', label: 'Notes per page', type: 'number', default: 5 }],
        },
      ],
      'installed'
    )
    const found = searchSettings('notes per page')[0]!
    expect(found.section).toBe('me-example-notes-settings')
    expect(settingForResultId(settingResultId(found))?.label).toBe('Notes per page')
    expect(searchSettings('Notes')[0]?.section).toBe('me-example-notes-settings')
    unregisterApp('me.example.notes')
    expect(searchSettings('notes per page')).toEqual([])
  })
})

test("an installed app's page and its fields are found while it is installed", () => {
  const id = 'dev.example.stripe'
  registerApps(
    [
      defineApp({
        id,
        name: 'Stripe',
        description: 'Payments.',
        icon: () => null,
        surface: 'dev',
        layout: fullWidth,
        main: async () => () => null,
        settings: [{ key: 'token', type: 'secret', label: 'Restricted key' }],
      }),
    ],
    'installed'
  )
  try {
    expect(searchSettingsStrict('restricted').map((entry) => entry.section as string)).toEqual([
      'dev-example-stripe-settings',
    ])
    const found = searchSettingsStrict('stripe')
    expect(found.map((entry) => entry.title)).toEqual(['Stripe', 'Restricted key'])
    expect(settingForResultId(settingResultId(found[1]!))?.label).toBe('Restricted key')
  } finally {
    unregisterApp(id)
  }
  expect(searchSettingsStrict('stripe')).toEqual([])
})
