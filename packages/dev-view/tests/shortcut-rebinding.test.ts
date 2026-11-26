// Moving a chord (or a group of chords): the rules that keep typing and other chords safe, what
// a move changes for the handlers and the page, and that a choice survives a reload.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import {
  effectiveShortcuts,
  isShortcutChanged,
  matchShortcut,
  resetShortcuts,
  setShortcutChord,
  shortcutRegistry,
  shortcutRows,
  shortcutsForView,
  subscribeShortcuts,
} from '../src/shortcuts'

const memory = new Map<string, string>()
const stub = {
  getItem: (key: string) => memory.get(key) ?? null,
  setItem: (key: string, value: string) => void memory.set(key, value),
  removeItem: (key: string) => void memory.delete(key),
}

beforeEach(() => {
  memory.clear()
  Object.defineProperty(globalThis, 'localStorage', { value: stub, configurable: true })
  resetShortcuts()
})
afterEach(() => {
  resetShortcuts()
  Reflect.deleteProperty(globalThis, 'localStorage')
})

describe('rebinding shortcuts', () => {
  test('every chord can be moved, the app-wide ones included', () => {
    expect(setShortcutChord('app.search', { mod: true, key: 'j' })).toEqual({ ok: true })
    expect(matchShortcut({ key: 'j', ctrlKey: true }, 'app.search')).toBe(true)
    expect(matchShortcut({ key: 'k', ctrlKey: true }, 'app.search')).toBe(false)
    expect(
      setShortcutChord('dev.pane-move-left', { mod: true, shift: true, key: 'arrowleft' })
    ).toEqual({ ok: true })
    expect(setShortcutChord('nope', { mod: true, key: 'j' })).toMatchObject({ ok: false })
  })

  test('a group row moves as one: its chords take the new modifiers and keep their keys', () => {
    expect(setShortcutChord('dev.tab-go', { mod: true, alt: true, key: 'x' })).toEqual({ ok: true })
    expect(isShortcutChanged('dev.tab-go')).toBe(true)
    expect(
      matchShortcut({ key: '3', code: 'Digit3', metaKey: true, altKey: true }, 'dev.tab-3')
    ).toBe(true)
    expect(matchShortcut({ key: '3', metaKey: true }, 'dev.tab-3')).toBe(false)
    const row = shortcutRows(shortcutsForView('dev'), '⌘').find((r) => r.id === 'dev.tab-go')
    expect(row?.keys).toEqual(['⌘', 'Alt', '1–9'])
    // Shift turns a digit into its symbol and a bracket into a brace; the chord still matches.
    expect(setShortcutChord('dev.tab-go', { mod: true, shift: true, key: '!' })).toEqual({
      ok: true,
    })
    expect(
      matchShortcut({ key: '!', code: 'Digit1', ctrlKey: true, shiftKey: true }, 'dev.tab-1')
    ).toBe(true)
    expect(setShortcutChord('dev.tab-focus', { mod: true, alt: true, key: 'q' })).toEqual({
      ok: true,
    })
    expect(matchShortcut({ key: '[', metaKey: true, altKey: true }, 'dev.tab-previous')).toBe(true)
    expect(
      matchShortcut({ key: '}', metaKey: true, altKey: true, shiftKey: true }, 'dev.tab-next')
    ).toBe(false)
    // The other groups move the same way.
    expect(setShortcutChord('dev.pane-focus', { mod: true, key: 'x' })).toEqual({ ok: true })
    expect(setShortcutChord('dev.pane-move', { mod: true, key: 'x' })).toEqual({ ok: true })
    expect(setShortcutChord('agent.channel-move', { mod: true, alt: true, key: 'x' })).toEqual({
      ok: true,
    })
    resetShortcuts('dev.tab-go')
    expect(isShortcutChanged('dev.tab-go')).toBe(false)
    expect(isShortcutChanged('dev.tab-1')).toBe(false)
  })

  test('a group refuses keys one of its chords would share with another chord', () => {
    // Cmd+Shift+[ / ] are the tab chords already.
    expect(setShortcutChord('dev.pane-focus', { mod: true, shift: true, key: 'x' })).toMatchObject({
      ok: false,
      reason: expect.stringContaining('Previous tab'),
    })
    expect(isShortcutChanged('dev.pane-focus')).toBe(false)
  })

  test('a moved chord is what the handlers match, and the old keys stop matching', () => {
    expect(setShortcutChord('agent.search-conversation', { mod: true, key: 'j' })).toEqual({
      ok: true,
    })
    expect(matchShortcut({ key: 'j', metaKey: true }, 'agent.search-conversation')).toBe(true)
    expect(matchShortcut({ key: 'f', metaKey: true }, 'agent.search-conversation')).toBe(false)
    expect(isShortcutChanged('agent.search-conversation')).toBe(true)
    const row = shortcutRows(shortcutsForView('agent'), '⌘').find(
      (candidate) => candidate.id === 'agent.search-conversation'
    )
    expect(row?.keys).toEqual(['⌘', 'J'])
  })

  test('refuses plain keys, editing keys and chords another shortcut already uses', () => {
    for (const chord of [
      { mod: false, key: 'j' },
      { mod: true, key: 'escape' },
      { mod: true, key: 'tab' },
      { mod: true, key: ' ' },
      { mod: true, key: 'shift' },
      { mod: true, key: '' },
    ])
      expect(setShortcutChord('dev.focus-mode', chord)).toMatchObject({ ok: false })
    // Cmd+K is the app-wide search; Cmd+Shift+M is the composer in the Agent view only.
    expect(setShortcutChord('agent.mark-unread', { mod: true, key: 'k' })).toMatchObject({
      ok: false,
      reason: expect.stringContaining('Search the workspace'),
    })
    expect(
      setShortcutChord('agent.mark-unread', { mod: true, shift: true, key: 'm' })
    ).toMatchObject({ ok: false, reason: expect.stringContaining('Focus the composer') })
    // The same keys in the Dev view do not clash with the Agent view.
    expect(setShortcutChord('dev.focus-mode', { mod: true, shift: true, key: 'm' })).toEqual({
      ok: true,
    })
    expect(isShortcutChanged('agent.mark-unread')).toBe(false)
  })

  test('moving a chord back to its default clears the change; reset restores one or all', () => {
    setShortcutChord('agent.mark-all-read', { mod: true, key: 'y' })
    setShortcutChord('dev.focus-mode', { mod: true, key: 'y' })
    expect(setShortcutChord('agent.mark-all-read', { mod: true, shift: true, key: 'a' })).toEqual({
      ok: true,
    })
    expect(isShortcutChanged('agent.mark-all-read')).toBe(false)
    resetShortcuts('dev.focus-mode')
    expect(isShortcutChanged('dev.focus-mode')).toBe(false)
    setShortcutChord('agent.mark-unread', { mod: true, key: 'y' })
    resetShortcuts()
    expect(effectiveShortcuts()).toEqual(shortcutRegistry)
    expect(memory.size).toBe(0)
  })

  test('a choice is saved on the device and survives a reload; bad saved values are dropped', async () => {
    setShortcutChord('dev.focus-mode', { mod: true, key: 'y' })
    expect(JSON.parse(memory.get('adea:shortcut-overrides:v1')!)).toEqual({
      'dev.focus-mode': { mod: true, key: 'y' },
    })
    memory.set(
      'adea:shortcut-overrides:v1',
      JSON.stringify({
        'dev.focus-mode': { mod: true, key: 'y' },
        'app.search': { mod: true, key: 'j' },
        'dev.pane-move-left': { mod: true, shift: true, key: 'arrowleft' },
        'agent.mark-unread': { mod: false, key: 'x' },
        'agent.focus-composer': 'junk',
        unknown: { mod: true, key: 'q' },
      })
    )
    // A reload starts with no shared state in memory, so the registry reads what was saved.
    Reflect.deleteProperty(globalThis, Symbol.for('adea.dev-view.shortcut-rebinding'))
    const fresh = await import('../src/shortcuts.ts?reload')
    expect(
      fresh
        .effectiveShortcuts()
        .filter((entry) => fresh.isShortcutChanged(entry.id))
        .map((entry) => entry.id)
    ).toEqual(['app.search', 'dev.focus-mode', 'dev.pane-move-left'])
    memory.set('adea:shortcut-overrides:v1', 'not json')
    Reflect.deleteProperty(globalThis, Symbol.for('adea.dev-view.shortcut-rebinding'))
    const broken = await import('../src/shortcuts.ts?broken')
    expect(broken.effectiveShortcuts()).toEqual(shortcutRegistry)
  })

  test('listeners hear every change and can stop listening', () => {
    let heard = 0
    const stop = subscribeShortcuts(() => void (heard += 1))
    setShortcutChord('dev.focus-mode', { mod: true, key: 'y' })
    resetShortcuts('dev.focus-mode')
    expect(heard).toBe(2)
    stop()
    setShortcutChord('dev.focus-mode', { mod: true, key: 'y' })
    expect(heard).toBe(2)
  })
})
