// The Help Center lists each shortcut with the keys the person has now, once, and only while it is on.
import { setShortcutPlatform } from '@adea-ai/dev-view/shortcuts'
import { resetShortcuts, setShortcutChord } from '@adea-ai/dev-view/shortcut-settings'
import { afterAll, beforeEach, expect, test } from 'bun:test'

import {
  frameworkListsSearch,
  movedSettingsKeys,
  workspaceHelpLinks,
  workspaceHelpShortcuts,
} from '../src/components/workspace-help'

beforeEach(() => {
  setShortcutPlatform('linux')
  resetShortcuts()
})
afterAll(() => {
  resetShortcuts()
  setShortcutPlatform(undefined)
})

const keysOf = (label: string) =>
  workspaceHelpShortcuts('dev')
    .filter((row) => row.label === label)
    .map((row) => row.keys.join(' '))

test('Search is listed by the framework at its default keys, and here with moved ones', () => {
  expect(frameworkListsSearch()).toBe(true)
  expect(keysOf('Search the workspace')).toEqual([])
  setShortcutChord('app.search', { ctrl: true, alt: true, key: 'q' })
  expect(frameworkListsSearch()).toBe(false)
  expect(keysOf('Search the workspace')).toEqual(['Ctrl Alt Q'])
  setShortcutChord('app.search', null)
  expect(frameworkListsSearch()).toBe(false)
  expect(keysOf('Search the workspace')).toEqual([])
})

test('the framework binds and lists moved Settings keys, and none while they are off', () => {
  expect(movedSettingsKeys()).toBeUndefined()
  setShortcutChord('app.settings', { ctrl: true, alt: true, key: 'q' })
  expect(movedSettingsKeys()).toBe('Control+Alt+Q')
  setShortcutChord('app.settings', null)
  expect(movedSettingsKeys()).toBe('')
})

test('a shortcut that is off is left out', () => {
  expect(keysOf('Toggle focus mode')).toEqual(['Ctrl ⇧ Z'])
  setShortcutChord('dev.focus-mode', null)
  expect(keysOf('Toggle focus mode')).toEqual([])
})

test('Help opens the public release notes on GitHub', () => {
  expect(workspaceHelpLinks.find((link) => link.label === 'Release notes')?.url).toBe(
    'https://github.com/AndrewM-F/adea/releases'
  )
})
