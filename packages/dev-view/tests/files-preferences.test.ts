// The Files pane's device preference: whether dotfiles and Git-ignored files are listed.
import { afterEach, describe, expect, test } from 'bun:test'

// A small in-memory `localStorage`, installed before the module under test reads it.
const store = new Map<string, string>()
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
  },
})

const {
  DEFAULT_FILES_PREFERENCES,
  FILES_PREFERENCES_KEY,
  filesPreferences,
  parseFilesPreferences,
  setFilesPreferences,
  subscribeFilesPreferences,
} = await import('../src/files/files-preferences')

afterEach(() => {
  setFilesPreferences(DEFAULT_FILES_PREFERENCES)
})

describe('files preferences', () => {
  test('default to listing everything, and keep nothing in storage', () => {
    expect(filesPreferences()).toEqual({ showHidden: true })
    expect(localStorage.getItem(FILES_PREFERENCES_KEY)).toBeNull()
  })

  test('hiding is kept on the device, announced, and forgotten when back at the default', () => {
    let calls = 0
    const stop = subscribeFilesPreferences(() => (calls += 1))
    setFilesPreferences({ showHidden: false })
    expect(filesPreferences()).toEqual({ showHidden: false })
    expect(JSON.parse(localStorage.getItem(FILES_PREFERENCES_KEY)!)).toEqual({ showHidden: false })
    setFilesPreferences({ showHidden: true })
    expect(localStorage.getItem(FILES_PREFERENCES_KEY)).toBeNull()
    expect(calls).toBe(2)
    stop()
    setFilesPreferences({ showHidden: false })
    expect(calls).toBe(2)
  })

  test('a saved value is read back, and only an explicit false hides', () => {
    expect(parseFilesPreferences('{"showHidden":false}')).toEqual({ showHidden: false })
    expect(parseFilesPreferences('{"showHidden":true}')).toEqual({ showHidden: true })
    expect(parseFilesPreferences('{"showHidden":0}')).toEqual({ showHidden: true })
    expect(parseFilesPreferences('{}')).toEqual({ showHidden: true })
    expect(parseFilesPreferences('not json')).toEqual(DEFAULT_FILES_PREFERENCES)
    expect(parseFilesPreferences(null)).toEqual(DEFAULT_FILES_PREFERENCES)
  })
})
