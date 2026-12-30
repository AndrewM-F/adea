// The registry itself: one definition per action, a default for every platform that the operating
// system leaves free and a terminal does not need, exact matching, and the rows the Help Center and
// Settings draw.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'

import { terminalYieldsChord } from '../src/keyboard'
import {
  ariaKeyshortcuts,
  chordCaps,
  chordKeyOf,
  defaultShortcuts,
  matchShortcut,
  matchingShortcut,
  parseChord,
  setShortcutPlatform,
  shortcutRegistry,
  shortcutsForView,
  toastRegionHotkey,
  type ShortcutPlatform,
} from '../src/shortcuts'
import { resetShortcuts, setShortcutChord, shortcutConflicts } from '../src/shortcut-settings'
import { shortcutRows } from '../src/shortcuts'
import { systemShortcutOwner } from '../src/system-shortcuts'

const PLATFORMS: readonly ShortcutPlatform[] = ['mac', 'windows', 'linux']

setShortcutPlatform('mac')
afterEach(() => setShortcutPlatform('mac'))
afterAll(() => setShortcutPlatform(undefined))

describe('shortcut registry', () => {
  test('every shortcut has a unique id and a default on every platform', () => {
    const ids = shortcutRegistry.map((entry) => entry.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const platform of PLATFORMS)
      for (const entry of defaultShortcuts(platform)) expect(entry.chord).not.toBeNull()
  })

  test('no two shortcuts that can be active together share keys, on any platform', () => {
    for (const platform of PLATFORMS)
      expect([platform, [...shortcutConflicts(defaultShortcuts(platform))]]).toEqual([platform, []])
  })

  test('no default is a chord the OS or a common desktop (GNOME, KDE, Omarchy, IBus) takes', () => {
    for (const platform of PLATFORMS) {
      const taken = defaultShortcuts(platform)
        .filter((entry) => entry.chord && systemShortcutOwner(entry.chord, platform))
        .map((entry) => `${entry.id}: ${systemShortcutOwner(entry.chord!, platform)}`)
      expect([platform, taken]).toEqual([platform, []])
    }
  })

  test('off a Mac, no Dev default is a key a program in the terminal reads', () => {
    // A Dev chord that works from a terminal must not be Ctrl+W, Alt+B and the like. The pane's
    // own keys (copy, search) count too: they are taken from the program as well.
    for (const platform of ['windows', 'linux'] as const) {
      const unsafe = defaultShortcuts(platform)
        .filter((entry) => entry.scope === 'dev' && entry.terminal !== 'never' && entry.chord)
        .filter((entry) => {
          const chord = entry.chord!
          return !terminalYieldsChord(
            {
              key: chord.key,
              code: /^\d$/.test(chord.key) ? `Digit${chord.key}` : undefined,
              ctrlKey: chord.ctrl === true,
              metaKey: chord.meta === true,
              altKey: chord.alt === true,
              shiftKey: chord.shift === true,
            },
            false
          )
        })
        .map((entry) => entry.id)
      expect([platform, unsafe]).toEqual([platform, []])
    }
  })

  test('Windows defaults never hold Ctrl+Alt with a character key (that is AltGr there)', () => {
    const altGr = defaultShortcuts('windows').filter(
      (entry) => entry.chord?.ctrl && entry.chord.alt && entry.chord.key.length === 1
    )
    expect(altGr.map((entry) => entry.id)).toEqual([])
  })

  test('a Mac uses ⌘; Windows and Linux use the terminal conventions', () => {
    expect(matchShortcut({ key: 't', metaKey: true }, 'dev.new-terminal')).toBe(true)
    expect(matchShortcut({ key: 't', ctrlKey: true }, 'dev.new-terminal')).toBe(false)
    setShortcutPlatform('linux')
    expect(matchShortcut({ key: 'T', ctrlKey: true, shiftKey: true }, 'dev.new-terminal')).toBe(
      true
    )
    expect(matchShortcut({ key: 't', ctrlKey: true }, 'dev.new-terminal')).toBe(false)
    expect(matchShortcut({ key: 'W', ctrlKey: true, shiftKey: true }, 'dev.close-pane')).toBe(true)
    expect(matchShortcut({ key: 'PageDown', ctrlKey: true }, 'dev.tab-next')).toBe(true)
    expect(matchShortcut({ key: '3', code: 'Digit3', altKey: true }, 'dev.tab-3')).toBe(true)
    // IBus takes Ctrl+Shift+U on Linux; Windows keeps it.
    expect(matchShortcut({ key: 'U', altKey: true, shiftKey: true }, 'agent.mark-unread')).toBe(
      true
    )
    setShortcutPlatform('windows')
    expect(matchShortcut({ key: 'U', ctrlKey: true, shiftKey: true }, 'agent.mark-unread')).toBe(
      true
    )
    // The app-wide chords keep Ctrl+K, Ctrl+, and Ctrl+B everywhere but a Mac.
    expect(matchShortcut({ key: 'k', ctrlKey: true }, 'app.search')).toBe(true)
  })

  test('a chord matches only its exact modifiers', () => {
    expect(matchShortcut({ key: 'K', metaKey: true }, 'app.search')).toBe(true)
    expect(matchShortcut({ key: 'k', metaKey: true, shiftKey: true }, 'app.search')).toBe(false)
    expect(matchShortcut({ key: 'k', metaKey: true, ctrlKey: true }, 'app.search')).toBe(false)
    expect(matchShortcut({ key: 'k' }, 'app.search')).toBe(false)
    expect(matchShortcut({ key: 'ArrowUp', altKey: true }, 'agent.channel-previous')).toBe(true)
    expect(
      matchShortcut({ key: 'ArrowUp', altKey: true, metaKey: true }, 'agent.channel-previous')
    ).toBe(false)
    expect(matchingShortcut({ key: 'ArrowUp', altKey: true, metaKey: true }, 'dev')?.id).toBe(
      'dev.pane-focus-up'
    )
  })

  test('with Alt held, a letter is read from the physical key (macOS types a symbol)', () => {
    const optionT = { key: '†', code: 'KeyT', altKey: true, metaKey: true }
    expect(matchShortcut(optionT, 'dev.new-agent-terminal')).toBe(true)
    expect(matchShortcut(optionT, 'dev.new-terminal')).toBe(false)
    expect(matchShortcut({ key: 'k', code: 'KeyT', metaKey: true }, 'dev.new-terminal')).toBe(false)
  })

  test('on another layout a letter is the one its key types, and a non-Latin one goes by position', () => {
    setShortcutPlatform('linux')
    // French: A sits where a US keyboard has Q.
    const frenchA = { key: 'A', code: 'KeyQ', altKey: true, shiftKey: true }
    expect(matchShortcut(frenchA, 'dev.browser-annotate')).toBe(true)
    expect(matchShortcut({ ...frenchA, key: 'Q', code: 'KeyA' }, 'dev.browser-annotate')).toBe(
      false
    )
    // Its digit row types & with no Shift held.
    expect(matchShortcut({ key: '&', code: 'Digit1', altKey: true }, 'dev.tab-1')).toBe(true)
    // Russian and Greek report their own letters.
    expect(
      matchShortcut({ key: 'Е', code: 'KeyT', ctrlKey: true, shiftKey: true }, 'dev.new-terminal')
    ).toBe(true)
    expect(
      matchShortcut({ key: 'τ', code: 'KeyT', ctrlKey: true, shiftKey: true }, 'dev.new-terminal')
    ).toBe(true)
    // A Swedish Å is a letter of its own, wherever the layout puts it.
    expect(chordKeyOf({ key: 'å', code: 'KeyQ', ctrlKey: true })).toBe('å')
  })

  test('with Shift held, a bracket is matched as the bracket, not its brace', () => {
    const left = { key: '{', code: 'BracketLeft', metaKey: true, shiftKey: true }
    expect(matchShortcut(left, 'dev.tab-previous')).toBe(true)
    expect(matchShortcut({ key: '}', metaKey: true, shiftKey: true }, 'dev.tab-next')).toBe(true)
  })

  test('a view lists its own shortcuts, and the app-wide ones only when asked', () => {
    expect(shortcutsForView('dev').every((entry) => entry.scope === 'dev')).toBe(true)
    expect(shortcutsForView('agent', true).some((entry) => entry.id === 'app.settings')).toBe(true)
    expect(shortcutsForView('agent').some((entry) => entry.id === 'app.settings')).toBe(false)
  })

  test('the rows: a Mac draws ⌘ and arrow groups collapse to one row', () => {
    const rows = shortcutRows(shortcutsForView('dev'), '⌘')
    const row = (id: string) => rows.find((candidate) => candidate.id === id)?.keys
    expect(row('dev.new-terminal')).toEqual(['⌘', 'T'])
    // ⌘T opens a tab, as in a terminal app; ⌘D is the split.
    expect(rows.find((candidate) => candidate.id === 'dev.new-terminal')?.label).toBe('New tab')
    expect(row('dev.new-agent-terminal')).toEqual(['⌘', '⌥', 'T'])
    expect(row('dev.split-down')).toEqual(['⌘', '⇧', 'D'])
    expect(row('dev.pane-focus')).toEqual(['⌘', '[/]'])
    expect(row('dev.tab-focus')).toEqual(['⌘', '⇧', '[/]'])
    expect(row('dev.tab-go')).toEqual(['⌘', '1–9'])
    // Their modifiers differ, so each has its own row: one row drew ⌃⇧Tab/Tab.
    expect(row('dev.editor-tab-previous')).toEqual(['⌃', '⇧', 'Tab'])
    expect(row('dev.editor-tab-next')).toEqual(['⌃', 'Tab'])
    expect(row('dev.pane-move')).toEqual(['⌘', '⇧', '⌥', '←/→/↑/↓'])
    expect(row('dev.pane-focus-direction')).toEqual(['⌘', '⌥', '←/→/↑/↓'])
    expect(row('dev.pane-resize')).toEqual(['⌃', '⌘', '←/→/↑/↓'])
    expect(row('dev.pane-toggle-split')).toEqual(['⌘', 'J'])
    expect(row('dev.pane-swap-split')).toEqual(['⌘', '⌥', 'J'])
    expect(row('dev.pane-last')).toEqual(['⌘', '⌥', 'P'])
    expect(row('dev.tab-last')).toEqual(['⌘', '⌥', 'B'])
    const agent = shortcutRows(shortcutsForView('agent'), '⌘')
    expect(agent.at(-1)).toMatchObject({ label: 'Move between channels', keys: ['⌥', '↑/↓'] })
  })

  test('the rows on Linux spell the keys out', () => {
    setShortcutPlatform('linux')
    const rows = shortcutRows(shortcutsForView('dev'), 'Ctrl')
    const row = (id: string) => rows.find((candidate) => candidate.id === id)?.keys
    expect(row('dev.new-terminal')).toEqual(['Ctrl', '⇧', 'T'])
    expect(row('dev.tab-focus')).toEqual(['Ctrl', 'PgUp/PgDn'])
    expect(row('dev.tab-go')).toEqual(['Alt', '1–9'])
    expect(row('dev.pane-move')).toEqual(['⇧', 'Alt', '←/→/↑/↓'])
  })

  test('chords read as text', () => {
    expect(parseChord('mod+shift+t', 'mac')).toEqual({ key: 't', meta: true, shift: true })
    expect(parseChord('mod+shift+t', 'linux')).toEqual({ key: 't', ctrl: true, shift: true })
    expect(parseChord('super+up', 'linux')).toEqual({ key: 'arrowup', meta: true })
    expect(() => parseChord('hyper+t', 'linux')).toThrow()
  })
})

/**
 * The toast library's own test (ui-sdk's `matchesShortcut`): the key matches by its code when the
 * typed character is not a plain letter, and each modifier is down exactly when the chord names it.
 */
const toastHotkeyFires = (event: {
  key: string
  code: string
  metaKey: boolean
  altKey: boolean
  shiftKey: boolean
  ctrlKey?: boolean
}) => {
  const keys = toastRegionHotkey().split('+')
  const key = keys.at(-1)!.toUpperCase()
  const typed = event.key.toLowerCase()
  const keyMatches =
    typed === key.toLowerCase() || (!/^[a-z0-9]$/.test(typed) && event.code === `Key${key}`)
  return (
    keyMatches &&
    event.metaKey === keys.includes('meta') &&
    (event.ctrlKey ?? false) === keys.includes('ctrl') &&
    event.altKey === keys.includes('alt') &&
    event.shiftKey === keys.includes('shift')
  )
}

describe('toast region hotkey', () => {
  test('New tab with default agent does not also focus the toast stack', () => {
    const chord = { key: '†', code: 'KeyT', metaKey: true, altKey: true, shiftKey: false }
    expect(matchShortcut(chord, 'dev.new-agent-terminal')).toBe(true)
    expect(toastHotkeyFires(chord)).toBe(false)
    expect(toastHotkeyFires({ ...chord, metaKey: false, shiftKey: true })).toBe(true)
  })

  test('the space bar is named, since a space separates two hotkeys', () => {
    expect(setShortcutChord('app.toast-focus', { ctrl: true, shift: true, key: ' ' }).ok).toBe(true)
    const hotkey = toastRegionHotkey()
    resetShortcuts('app.toast-focus')
    expect(hotkey).toBe('ctrl+shift+space')
  })
})

test('a pane action tooltip draws its chord in the platform order', () => {
  expect(chordCaps('dev.split-down', '⌘')).toEqual(['⇧', '⌘', 'D'])
  expect(chordCaps('dev.float-pane', '⌘')).toEqual(['⌥', '⌘', '↩'])
  expect(chordCaps('dev.zoom-pane', '⌘')).toEqual(['⇧', '⌘', '↩'])
  expect(ariaKeyshortcuts('dev.zoom-pane')).toBe('Meta+Shift+Enter')
  setShortcutPlatform('linux')
  expect(chordCaps('dev.close-pane', 'Ctrl')).toEqual(['Ctrl', '⇧', 'W'])
  expect(ariaKeyshortcuts('dev.close-pane')).toBe('Control+Shift+W')
})

test('the OS and desktops are named when they own a chord', () => {
  expect(systemShortcutOwner({ key: 'arrowleft', ctrl: true, alt: true }, 'linux')).toContain(
    'GNOME'
  )
  expect(systemShortcutOwner({ key: 'w', meta: true }, 'linux')).toContain('Omarchy')
  expect(systemShortcutOwner({ key: 'e', ctrl: true, alt: true }, 'windows')).toContain('AltGr')
  expect(systemShortcutOwner({ key: ' ', meta: true }, 'mac')).toContain('Spotlight')
  expect(systemShortcutOwner({ key: 't', ctrl: true, shift: true }, 'linux')).toBeUndefined()
})
