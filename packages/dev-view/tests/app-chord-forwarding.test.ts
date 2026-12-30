// The framework handles Search and the sidebar at their default keys. A person's own keys
// for one are passed on to it as the default chord, and the default keys stop reaching it.
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const {
  forwardMovedAppChords,
  matchShortcut,
  shortcutBindings,
  shortcutTaken,
  subscribeShortcuts,
} = await import('../src/shortcuts')
const { isShortcutOff, resetShortcuts, setShortcutChord } = await import('../src/shortcut-settings')

let stop: (() => void) | undefined
const seen: Array<{ key: string; mod: boolean; prevented: boolean }> = []
// Stands in for the framework: a bubbling window listener that skips handled events.
const framework = (event: KeyboardEvent) => {
  seen.push({
    key: event.key,
    mod: event.metaKey || event.ctrlKey,
    prevented: event.defaultPrevented,
  })
}

beforeEach(() => {
  resetShortcuts()
  seen.length = 0
  window.addEventListener('keydown', framework)
  stop = forwardMovedAppChords(window)
})
afterEach(() => {
  stop?.()
  window.removeEventListener('keydown', framework)
  resetShortcuts()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const press = (init: KeyboardEventInit) =>
  document.body.dispatchEvent(
    new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
  )

describe('moved app chords', () => {
  test('default chords pass through untouched while nothing moved', () => {
    press({ key: 'k', ctrlKey: true })
    expect(seen).toEqual([{ key: 'k', mod: true, prevented: false }])
  })

  test('the new keys reach the framework as the default chord; the old keys are marked handled', () => {
    expect(setShortcutChord('app.search', { mod: true, shift: true, key: 'y' })).toEqual({
      ok: true,
    })
    press({ key: 'y', ctrlKey: true, shiftKey: true })
    // The original is handled; the replay the framework acts on is Ctrl+K.
    expect(seen).toEqual([
      { key: 'k', mod: true, prevented: false },
      { key: 'y', mod: true, prevented: true },
    ])
    seen.length = 0
    press({ key: 'k', ctrlKey: true })
    expect(seen).toEqual([{ key: 'k', mod: true, prevented: true }])
  })

  test('Help and the rail views keep their moved keys: Adea handles those itself', () => {
    const run: string[] = []
    const own = (event: KeyboardEvent) => {
      if (shortcutTaken(event)) return
      for (const id of ['app.help', 'app.rail-2']) if (matchShortcut(event, id)) run.push(id)
    }
    window.addEventListener('keydown', own)
    setShortcutChord('app.help', { ctrl: true, alt: true, key: 'h' })
    setShortcutChord('app.rail-go', { ctrl: true, alt: true, key: '1' })
    press({ key: 'h', ctrlKey: true, altKey: true })
    press({ key: '2', ctrlKey: true, altKey: true })
    // Search's old keys are free for Help once Search moved.
    setShortcutChord('app.search', { ctrl: true, alt: true, key: 'q' })
    expect(setShortcutChord('app.help', { mod: true, key: 'k' })).toEqual({ ok: true })
    press({ key: 'k', ctrlKey: true })
    window.removeEventListener('keydown', own)
    expect(run).toEqual(['app.help', 'app.rail-2', 'app.help'])
  })

  test('a chord moved to the old keys of another reaches the framework', () => {
    setShortcutChord('app.search', { ctrl: true, alt: true, key: 'q' })
    expect(setShortcutChord('app.sidebar', { mod: true, key: 'k' })).toEqual({ ok: true })
    press({ key: 'k', ctrlKey: true })
    expect(seen).toEqual([
      { key: 'b', mod: true, prevented: false },
      { key: 'k', mod: true, prevented: true },
    ])
  })

  test('a layout that is not Latin reaches Search by the position of K', () => {
    press({ key: 'л', code: 'KeyK', ctrlKey: true })
    expect(seen).toEqual([
      { key: 'k', mod: true, prevented: false },
      { key: 'л', mod: true, prevented: true },
    ])
  })

  test('stopping removes the listener', () => {
    setShortcutChord('app.sidebar', { mod: true, alt: true, key: 'p' })
    stop?.()
    stop = undefined
    press({ key: 'b', metaKey: true })
    expect(seen).toEqual([{ key: 'b', mod: true, prevented: false }])
  })
})

test('a change made in another window applies here, and a later change here keeps it', () => {
  setShortcutChord('app.help', { ctrl: true, alt: true, key: 'h' })
  const key = 'adea:shortcut-overrides:v2'
  const saved = JSON.parse(localStorage.getItem(key)!)
  saved.bindings['dev.close-pane'] = null
  let heard = 0
  const stopListening = subscribeShortcuts(() => void (heard += 1))
  localStorage.setItem(key, JSON.stringify(saved))
  window.dispatchEvent(new StorageEvent('storage', { key }))
  stopListening()
  expect(heard).toBe(1)
  expect(isShortcutOff('dev.close-pane')).toBe(true)
  setShortcutChord('dev.focus-mode', { ctrl: true, alt: true, key: 'y' })
  expect(shortcutBindings()).toEqual({
    'app.help': 'ctrl+alt+h',
    'dev.close-pane': null,
    'dev.focus-mode': 'ctrl+alt+y',
  })
})
