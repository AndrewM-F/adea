// The Dev conversation's device preference: whether each of your messages shows the time sent.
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
  CHAT_PREFERENCES_KEY,
  DEFAULT_CHAT_PREFERENCES,
  chatPreferences,
  messageDateTimeLabel,
  messageTimeLabel,
  parseChatPreferences,
  setChatPreferences,
  subscribeChatPreferences,
} = await import('../src/chat/chat-preferences')

afterEach(() => {
  setChatPreferences(DEFAULT_CHAT_PREFERENCES)
})

describe('chat preferences', () => {
  test('default to no times, and keep nothing in storage', () => {
    expect(chatPreferences()).toEqual({ showTimes: false })
    expect(localStorage.getItem(CHAT_PREFERENCES_KEY)).toBeNull()
  })

  test('a choice is kept on the device, announced, and forgotten when back at the default', () => {
    let calls = 0
    const stop = subscribeChatPreferences(() => (calls += 1))
    setChatPreferences({ showTimes: true })
    expect(chatPreferences()).toEqual({ showTimes: true })
    expect(JSON.parse(localStorage.getItem(CHAT_PREFERENCES_KEY)!)).toEqual({ showTimes: true })
    setChatPreferences({ showTimes: false })
    expect(localStorage.getItem(CHAT_PREFERENCES_KEY)).toBeNull()
    expect(calls).toBe(2)
    stop()
    setChatPreferences({ showTimes: true })
    expect(calls).toBe(2)
  })

  test('a saved value is read back keeping only what is valid', () => {
    expect(parseChatPreferences('{"showTimes":true}')).toEqual({ showTimes: true })
    expect(parseChatPreferences('{"showTimes":"yes"}')).toEqual({ showTimes: false })
    expect(parseChatPreferences('not json')).toEqual(DEFAULT_CHAT_PREFERENCES)
    expect(parseChatPreferences(null)).toEqual(DEFAULT_CHAT_PREFERENCES)
    expect(parseChatPreferences('')).toEqual(DEFAULT_CHAT_PREFERENCES)
  })

  test('a time label is the sent moment in the viewer zone, and empty for a missing or bad stamp', () => {
    const stamp = '2026-09-27T14:32:10Z'
    expect(messageTimeLabel(stamp)).toBe(
      new Date(stamp).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    )
    expect(messageDateTimeLabel(stamp)).toContain('2026')
    for (const bad of [undefined, '', 'yesterday']) {
      expect(messageTimeLabel(bad)).toBe('')
      expect(messageDateTimeLabel(bad)).toBe('')
    }
  })
})
