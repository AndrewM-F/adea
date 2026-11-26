// The framework handles Search, Settings and the sidebar at their default keys. A person's own keys
// for one are passed on to it as the default chord, and the default keys stop reaching it.
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { forwardMovedAppChords, resetShortcuts, setShortcutChord } = await import('../src/shortcuts')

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
    expect(setShortcutChord('app.search', { mod: true, shift: true, key: 'j' })).toEqual({
      ok: true,
    })
    press({ key: 'j', ctrlKey: true, shiftKey: true })
    // The original is handled; the replay the framework acts on is Ctrl+K.
    expect(seen).toEqual([
      { key: 'k', mod: true, prevented: false },
      { key: 'j', mod: true, prevented: true },
    ])
    seen.length = 0
    press({ key: 'k', ctrlKey: true })
    expect(seen).toEqual([{ key: 'k', mod: true, prevented: true }])
  })

  test('stopping removes the listener', () => {
    setShortcutChord('app.settings', { mod: true, alt: true, key: 'p' })
    stop?.()
    stop = undefined
    press({ key: ',', metaKey: true })
    expect(seen).toEqual([{ key: ',', mod: true, prevented: false }])
  })
})
