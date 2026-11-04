import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { settingsSections } from '../../src/settings-section'
import {
  scoreSetting,
  searchSettings,
  settingForResultId,
  settingResultId,
  settingsSearchEntries,
} from '../../src/settings-search'

const source = (directory: string): string =>
  readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name))
    .map((entry) => readFileSync(join(entry.parentPath, entry.name), 'utf8'))
    .join('\n')

describe('the settings registry', () => {
  test('every id is unique and every section is one the app opens', () => {
    const ids = settingsSearchEntries.map((entry) => entry.id)
    expect(new Set(ids).size).toBe(ids.length)
    const known = new Set<string>([...settingsSections, 'appearance'])
    for (const entry of settingsSearchEntries) expect(known.has(entry.section)).toBe(true)
  })

  test('every label a flash looks for is written in a panel source', () => {
    const panels = source(join(import.meta.dir, '../../src'))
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
    expect(scoreSetting('device sync', entry)).toBe(20)
    expect(scoreSetting('dvsync', entry)).toBe(0)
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
})
