import { afterEach, expect, test } from 'bun:test'
import * as shortcuts from '@adea-ai/dev-view/shortcuts'
import * as shortcutSettings from '@adea-ai/dev-view/shortcut-settings'

import { sidebarToggleChord } from '../src/components/app-chord'

afterEach(() => {
  shortcutSettings.resetShortcuts()
  shortcuts.setShortcutPlatform(undefined)
})

test("the sidebar toggle draws the framework's default chord until the registry loads", () => {
  expect(sidebarToggleChord(undefined, '⌘')).toEqual({ keys: ['⌘', 'B'], keyshortcuts: undefined })
  expect(sidebarToggleChord(undefined, 'Ctrl')).toEqual({
    keys: ['Ctrl', 'B'],
    keyshortcuts: undefined,
  })
})

test('the sidebar toggle draws the default sidebar chord from the registry', () => {
  shortcuts.setShortcutPlatform('mac')
  expect(sidebarToggleChord(shortcuts, '⌘')).toEqual({ keys: ['⌘', 'B'], keyshortcuts: 'Meta+B' })
  shortcuts.setShortcutPlatform('linux')
  expect(sidebarToggleChord(shortcuts, 'Ctrl')).toEqual({
    keys: ['Ctrl', 'B'],
    keyshortcuts: 'Control+B',
  })
})

test("the sidebar toggle follows the person's edited chord, and draws none once it is off", () => {
  shortcuts.setShortcutPlatform('mac')
  expect(
    shortcutSettings.setShortcutChord('app.sidebar', { key: 'e', meta: true, shift: true }).ok
  ).toBe(true)
  expect(sidebarToggleChord(shortcuts, '⌘')).toEqual({
    keys: ['⇧', '⌘', 'E'],
    keyshortcuts: 'Meta+Shift+E',
  })
  expect(shortcutSettings.setShortcutChord('app.sidebar', null).ok).toBe(true)
  expect(sidebarToggleChord(shortcuts, '⌘')).toEqual({ keys: [], keyshortcuts: undefined })
})
