// Moving or turning off a shortcut (or a group of them): the rules that keep typing and other
// shortcuts safe, what a move changes for the handlers and the page, and that a choice is kept on
// this device only, for the platform it was made on.
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'

import {
  ariaKeyshortcuts,
  chordOfEvent,
  defaultShortcuts,
  effectiveShortcuts,
  isShortcutChanged,
  isShortcutOff,
  matchShortcut,
  resetShortcuts,
  setShortcutChord,
  setShortcutPlatform,
  shortcutRows,
  shortcutSystemConflict,
  shortcutsForView,
  subscribeShortcuts,
} from '../src/shortcuts'

const KEY = 'adea:shortcut-overrides:v2'
const LEGACY_KEY = 'adea:shortcut-overrides:v1'
const STATE = Symbol.for('adea.dev-view.shortcut-rebinding')

const memory = new Map<string, string>()
const stub = {
  getItem: (key: string) => memory.get(key) ?? null,
  setItem: (key: string, value: string) => void memory.set(key, value),
  removeItem: (key: string) => void memory.delete(key),
}

beforeEach(() => {
  memory.clear()
  Object.defineProperty(globalThis, 'localStorage', { value: stub, configurable: true })
  setShortcutPlatform('mac')
  resetShortcuts()
})
afterEach(() => {
  resetShortcuts()
  Reflect.deleteProperty(globalThis, 'localStorage')
})
afterAll(() => setShortcutPlatform(undefined))

/** A fresh copy of the module, as after a reload: nothing shared in memory, only what was saved. */
async function reload(tag: string, platform: 'mac' | 'linux' | 'windows') {
  Reflect.deleteProperty(globalThis, STATE)
  const fresh = (await import(`../src/shortcuts.ts?${tag}`)) as typeof import('../src/shortcuts')
  fresh.setShortcutPlatform(platform)
  return fresh
}

describe('rebinding shortcuts', () => {
  test('every shortcut can be moved, the app-wide ones included', () => {
    expect(setShortcutChord('app.search', { meta: true, key: 'u' })).toEqual({ ok: true })
    expect(matchShortcut({ key: 'u', metaKey: true }, 'app.search')).toBe(true)
    expect(matchShortcut({ key: 'k', metaKey: true }, 'app.search')).toBe(false)
    expect(
      setShortcutChord('dev.pane-move-left', { meta: true, shift: true, key: 'arrowleft' })
    ).toEqual({ ok: true })
    expect(setShortcutChord('nope', { meta: true, key: 'u' })).toMatchObject({ ok: false })
    for (const entry of effectiveShortcuts())
      expect([entry.id, setShortcutChord(entry.id, null)]).toEqual([entry.id, { ok: true }])
  })

  test('`mod` means ⌘ on a Mac and Ctrl elsewhere; Ctrl and ⌘ are told apart', () => {
    expect(setShortcutChord('dev.focus-mode', { mod: true, key: 'y' })).toEqual({ ok: true })
    expect(matchShortcut({ key: 'y', metaKey: true }, 'dev.focus-mode')).toBe(true)
    expect(setShortcutChord('dev.focus-mode', { ctrl: true, alt: true, key: 'y' })).toEqual({
      ok: true,
    })
    expect(
      matchShortcut({ key: 'y', code: 'KeyY', ctrlKey: true, altKey: true }, 'dev.focus-mode')
    ).toBe(true)
    expect(
      matchShortcut({ key: 'y', code: 'KeyY', metaKey: true, altKey: true }, 'dev.focus-mode')
    ).toBe(false)
  })

  test('a group row moves as one: its shortcuts take the new modifiers and keep their keys', () => {
    expect(setShortcutChord('dev.tab-go', { meta: true, alt: true, key: 'x' })).toEqual({
      ok: true,
    })
    expect(isShortcutChanged('dev.tab-go')).toBe(true)
    expect(
      matchShortcut({ key: '3', code: 'Digit3', metaKey: true, altKey: true }, 'dev.tab-3')
    ).toBe(true)
    expect(matchShortcut({ key: '3', metaKey: true }, 'dev.tab-3')).toBe(false)
    const row = shortcutRows(shortcutsForView('dev'), '⌘').find((r) => r.id === 'dev.tab-go')
    expect(row?.keys).toEqual(['⌘', '⌥', '1–9'])
    // Shift turns a digit into its symbol and a bracket into a brace; the chord still matches.
    expect(setShortcutChord('dev.tab-go', { meta: true, shift: true, key: '!' })).toEqual({
      ok: true,
    })
    expect(
      matchShortcut({ key: '!', code: 'Digit1', metaKey: true, shiftKey: true }, 'dev.tab-1')
    ).toBe(true)
    expect(setShortcutChord('dev.tab-focus', { meta: true, alt: true, key: 'q' })).toEqual({
      ok: true,
    })
    expect(matchShortcut({ key: '[', metaKey: true, altKey: true }, 'dev.tab-previous')).toBe(true)
    resetShortcuts('dev.tab-go')
    expect(isShortcutChanged('dev.tab-go')).toBe(false)
    expect(isShortcutChanged('dev.tab-1')).toBe(false)
  })

  test('a group refuses keys one of its shortcuts would share with another', () => {
    // ⌘⇧[ / ] are the tab chords already.
    expect(setShortcutChord('dev.pane-focus', { meta: true, shift: true, key: 'x' })).toMatchObject(
      {
        ok: false,
        reason: expect.stringContaining('Previous tab'),
      }
    )
    expect(isShortcutChanged('dev.pane-focus')).toBe(false)
  })

  test('refuses plain keys outside lists, unusable keys, and keys another shortcut uses', () => {
    for (const chord of [
      { key: 'j' },
      { meta: true, key: 'escape' },
      { meta: true, key: 'shift' },
      { meta: true, key: '' },
    ])
      expect(setShortcutChord('dev.focus-mode', chord)).toMatchObject({ ok: false })
    // A list's own keys may be plain letters.
    expect(setShortcutChord('focus.diff-hunk-next', { key: 'l' })).toEqual({ ok: true })
    expect(setShortcutChord('focus.diff-hunk-next', { key: 'enter' })).toMatchObject({ ok: false })
    // F-keys work alone anywhere.
    expect(setShortcutChord('dev.focus-mode', { key: 'f11' })).toEqual({ ok: true })
    // ⌘K is the app-wide search; ⌘⇧M is the composer in the Agent view only.
    expect(setShortcutChord('agent.mark-unread', { meta: true, key: 'k' })).toMatchObject({
      ok: false,
      reason: expect.stringContaining('Search the workspace'),
    })
    expect(
      setShortcutChord('agent.mark-unread', { meta: true, shift: true, key: 'm' })
    ).toMatchObject({ ok: false, reason: expect.stringContaining('Focus the composer') })
    // The same keys in the Dev view do not clash with the Agent view.
    expect(setShortcutChord('dev.focus-mode', { meta: true, shift: true, key: 'm' })).toEqual({
      ok: true,
    })
    // Lists on different surfaces never clash: N is next file in a diff and a note in annotation.
    expect(setShortcutChord('focus.annotate-note', { key: 'j' })).toEqual({ ok: true })
  })

  test('a shortcut can be turned off, which frees its keys for another', () => {
    expect(setShortcutChord('dev.close-pane', null)).toEqual({ ok: true })
    expect(isShortcutOff('dev.close-pane')).toBe(true)
    expect(isShortcutChanged('dev.close-pane')).toBe(true)
    expect(matchShortcut({ key: 'w', metaKey: true }, 'dev.close-pane')).toBe(false)
    const row = shortcutRows(shortcutsForView('dev'), '⌘').find((r) => r.id === 'dev.close-pane')
    expect(row?.keys).toEqual([])
    expect(setShortcutChord('dev.focus-mode', { meta: true, key: 'w' })).toEqual({ ok: true })
    expect(setShortcutChord('dev.pane-move', null)).toEqual({ ok: true })
    expect(isShortcutOff('dev.pane-move')).toBe(true)
    expect(
      shortcutRows(shortcutsForView('dev'), '⌘').find((r) => r.id === 'dev.pane-move')?.keys
    ).toEqual([])
    resetShortcuts('dev.close-pane')
    expect(isShortcutOff('dev.close-pane')).toBe(false)
  })

  test('keys the system takes are allowed but named', () => {
    setShortcutPlatform('linux')
    expect(setShortcutChord('dev.new-terminal', { meta: true, key: 'return' })).toEqual({
      ok: true,
    })
    expect(shortcutSystemConflict('dev.new-terminal')).toContain('Omarchy')
    expect(setShortcutChord('dev.pane-move', { ctrl: true, alt: true, key: 'x' })).toEqual({
      ok: true,
    })
    expect(shortcutSystemConflict('dev.pane-move')).toContain('switch workspaces')
    expect(shortcutSystemConflict('dev.split-right')).toBeUndefined()
  })

  test('moving a shortcut back to its default clears the change; reset restores one or all', () => {
    setShortcutChord('agent.mark-all-read', { meta: true, key: 'y' })
    setShortcutChord('dev.focus-mode', { meta: true, key: 'y' })
    expect(setShortcutChord('agent.mark-all-read', { meta: true, shift: true, key: 'a' })).toEqual({
      ok: true,
    })
    expect(isShortcutChanged('agent.mark-all-read')).toBe(false)
    resetShortcuts('dev.focus-mode')
    expect(isShortcutChanged('dev.focus-mode')).toBe(false)
    setShortcutChord('agent.mark-unread', { meta: true, key: 'y' })
    resetShortcuts()
    expect(effectiveShortcuts()).toEqual(defaultShortcuts('mac'))
    expect(memory.size).toBe(0)
  })

  test('choices are saved on this device with their platform and survive a reload', async () => {
    setShortcutChord('dev.focus-mode', { meta: true, key: 'y' })
    setShortcutChord('dev.close-pane', null)
    expect(JSON.parse(memory.get(KEY)!)).toEqual({
      version: 2,
      platform: 'mac',
      bindings: { 'dev.focus-mode': 'cmd+y', 'dev.close-pane': null },
    })
    const fresh = await reload('mac', 'mac')
    expect(fresh.isShortcutChanged('dev.focus-mode')).toBe(true)
    expect(fresh.isShortcutOff('dev.close-pane')).toBe(true)
    expect(fresh.matchShortcut({ key: 'y', metaKey: true }, 'dev.focus-mode')).toBe(true)
  })

  test('a shortcut moved to the plus key survives a reload', async () => {
    const plus = { key: '+', code: 'Equal', metaKey: true, shiftKey: true }
    expect(setShortcutChord('dev.focus-mode', chordOfEvent(plus))).toEqual({ ok: true })
    expect(ariaKeyshortcuts('dev.focus-mode')).toBe('Meta+Shift+Plus')
    const fresh = await reload('plus', 'mac')
    expect(fresh.matchShortcut(plus, 'dev.focus-mode')).toBe(true)
    expect(() => fresh.parseChord('mod+')).toThrow()
  })

  test('keys saved on another platform are not applied, and bad saved values are dropped', async () => {
    memory.set(
      KEY,
      JSON.stringify({ version: 2, platform: 'mac', bindings: { 'dev.focus-mode': 'cmd+y' } })
    )
    const linux = await reload('linux', 'linux')
    expect(linux.isShortcutChanged('dev.focus-mode')).toBe(false)
    memory.set(
      KEY,
      JSON.stringify({
        version: 2,
        platform: 'linux',
        bindings: {
          'dev.focus-mode': 'ctrl+alt+y',
          'agent.mark-unread': 'x',
          'agent.focus-composer': 'hyper+q',
          'app.search': 7,
          unknown: 'ctrl+q',
        },
      })
    )
    const mixed = await reload('mixed', 'linux')
    expect(
      mixed
        .effectiveShortcuts()
        .filter((entry) => mixed.isShortcutChanged(entry.id))
        .map((entry) => entry.id)
    ).toEqual(['dev.focus-mode'])
    memory.set(KEY, 'not json')
    const broken = await reload('broken', 'linux')
    expect(broken.effectiveShortcuts()).toEqual(broken.defaultShortcuts('linux'))
    // Choices that do not read are kept beside the ones that replace them.
    expect(broken.setShortcutChord('app.search', null)).toEqual({ ok: true })
    expect(memory.get(`${KEY}:quarantine:v1`)).toBe('not json')
  })

  test('a change keeps what a newer version saved', async () => {
    const newer = { 'dev.focus-mode': 'ctrl+alt+y', 'dev.later': 'ctrl+alt+j' }
    const record = (version: number) =>
      JSON.stringify({ version, platform: 'linux', bindings: newer })
    memory.set(KEY, record(2))
    const same = await reload('newer-id', 'linux')
    expect(same.setShortcutChord('app.search', null)).toEqual({ ok: true })
    expect(JSON.parse(memory.get(KEY)!).bindings).toEqual({ ...newer, 'app.search': null })
    same.resetShortcuts()
    expect(memory.has(KEY)).toBe(false)
    // Another format is kept beside the choices that replace it.
    memory.set(KEY, record(3))
    const later = await reload('newer-format', 'linux')
    expect(later.setShortcutChord('app.search', null)).toEqual({ ok: true })
    expect(memory.get(`${KEY}:quarantine:v1`)).toBe(record(3))
  })

  test('a change keeps the shortcuts another window moved since', () => {
    expect(setShortcutChord('dev.focus-mode', { meta: true, key: 'y' })).toEqual({ ok: true })
    const saved = JSON.parse(memory.get(KEY)!)
    memory.set(
      KEY,
      JSON.stringify({ ...saved, bindings: { ...saved.bindings, 'agent.mark-unread': null } })
    )
    expect(setShortcutChord('app.search', { meta: true, key: 'u' })).toEqual({ ok: true })
    expect(Object.keys(JSON.parse(memory.get(KEY)!).bindings).toSorted()).toEqual([
      'agent.mark-unread',
      'app.search',
      'dev.focus-mode',
    ])
  })

  test('the first saved format is read once, for this platform, and replaced', async () => {
    memory.set(
      LEGACY_KEY,
      JSON.stringify({
        'dev.focus-mode': { mod: true, key: 'y' },
        'dev.tab-previous': { mod: true, alt: true, key: '{' },
        'agent.mark-unread': { mod: false, key: 'x' },
      })
    )
    const fresh = await reload('legacy', 'linux')
    expect(fresh.matchShortcut({ key: 'y', ctrlKey: true }, 'dev.focus-mode')).toBe(true)
    expect(
      fresh.matchShortcut(
        { key: '[', code: 'BracketLeft', ctrlKey: true, altKey: true },
        'dev.tab-previous'
      )
    ).toBe(true)
    expect(fresh.isShortcutChanged('agent.mark-unread')).toBe(false)
    expect(memory.has(LEGACY_KEY)).toBe(false)
    expect(JSON.parse(memory.get(KEY)!)).toMatchObject({ version: 2, platform: 'linux' })
  })

  test('listeners hear every change and can stop listening', () => {
    let heard = 0
    const stop = subscribeShortcuts(() => void (heard += 1))
    setShortcutChord('dev.focus-mode', { meta: true, key: 'y' })
    resetShortcuts('dev.focus-mode')
    expect(heard).toBe(2)
    stop()
    setShortcutChord('dev.focus-mode', { meta: true, key: 'y' })
    expect(heard).toBe(2)
  })
})

test('Shift alone is refused for an app-wide shortcut on a key that writes text', () => {
  const reason = 'Hold Ctrl, Alt or ⌘ with this key, so typing is not affected.'
  for (const id of ['app.search', 'agent.focus-composer'])
    for (const key of ['enter', 'tab', ' ', 'backspace', 'arrowleft', 'home'])
      expect(setShortcutChord(id, { shift: true, key })).toEqual({ ok: false, reason })
  expect(setShortcutChord('app.search', { shift: true, key: 'f4' })).toEqual({ ok: true })
  expect(setShortcutChord('app.search', { ctrl: true, shift: true, key: 'enter' })).toEqual({
    ok: true,
  })
  // A Dev shortcut never acts in a text field.
  expect(setShortcutChord('dev.focus-mode', { shift: true, key: 'enter' })).toEqual({ ok: true })
})
