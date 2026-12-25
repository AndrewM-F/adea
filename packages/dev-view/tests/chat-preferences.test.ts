// A conversation's device preferences: whether each of your messages shows the time sent, and how
// much of an agent's work each view shows.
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
  outputDetail,
  parseChatPreferences,
  setChatPreferences,
  subscribeChatPreferences,
} = await import('../src/chat/chat-preferences')

afterEach(() => {
  setChatPreferences(DEFAULT_CHAT_PREFERENCES)
})

describe('chat preferences', () => {
  test('default to no times, and keep nothing in storage', () => {
    expect(chatPreferences()).toEqual({
      showTimes: false,
      agentDetail: 'minimal',
      chatDetail: 'detailed',
    })
    expect(localStorage.getItem(CHAT_PREFERENCES_KEY)).toBeNull()
  })

  test('each view has its own output detail: the Agent view the least, Dev chat the most', () => {
    expect(outputDetail('agent')).toBe('minimal')
    expect(outputDetail('chat')).toBe('detailed')
    setChatPreferences({ agentDetail: 'standard' })
    expect(outputDetail('agent')).toBe('standard')
    expect(outputDetail('chat')).toBe('detailed')
    // Only what differs from the default is kept.
    expect(JSON.parse(localStorage.getItem(CHAT_PREFERENCES_KEY)!)).toEqual({
      agentDetail: 'standard',
    })
    setChatPreferences({ agentDetail: 'minimal' })
    expect(localStorage.getItem(CHAT_PREFERENCES_KEY)).toBeNull()
  })

  test('a choice is kept on the device, announced, and forgotten when back at the default', () => {
    let calls = 0
    const stop = subscribeChatPreferences(() => (calls += 1))
    setChatPreferences({ showTimes: true })
    expect(chatPreferences()).toEqual({ ...DEFAULT_CHAT_PREFERENCES, showTimes: true })
    expect(JSON.parse(localStorage.getItem(CHAT_PREFERENCES_KEY)!)).toEqual({ showTimes: true })
    setChatPreferences({ showTimes: false })
    expect(localStorage.getItem(CHAT_PREFERENCES_KEY)).toBeNull()
    expect(calls).toBe(2)
    stop()
    setChatPreferences({ showTimes: true })
    expect(calls).toBe(2)
  })

  test('a saved value is read back keeping only what is valid', () => {
    expect(parseChatPreferences('{"showTimes":true}')).toEqual({
      ...DEFAULT_CHAT_PREFERENCES,
      showTimes: true,
    })
    expect(parseChatPreferences('{"showTimes":"yes"}')).toEqual(DEFAULT_CHAT_PREFERENCES)
    expect(parseChatPreferences('{"agentDetail":"detailed","chatDetail":"standard"}')).toEqual({
      showTimes: false,
      agentDetail: 'detailed',
      chatDetail: 'standard',
    })
    expect(parseChatPreferences('{"agentDetail":"loud","chatDetail":3}')).toEqual(
      DEFAULT_CHAT_PREFERENCES
    )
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

  test('a time label follows the device to another time zone', async () => {
    const stamp = '2026-09-27T14:32:10Z'
    messageTimeLabel(stamp)
    messageDateTimeLabel(stamp)
    const original = Intl.DateTimeFormat.prototype.resolvedOptions
    Intl.DateTimeFormat.prototype.resolvedOptions = function resolvedOptions() {
      return { ...original.call(this), timeZone: 'Pacific/Auckland' }
    }
    try {
      await Promise.resolve()
      const timeZone = 'Pacific/Auckland'
      expect(messageTimeLabel(stamp)).toBe(
        new Date(stamp).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', timeZone })
      )
      expect(messageDateTimeLabel(stamp)).toBe(
        new Date(stamp).toLocaleString([], { dateStyle: 'medium', timeStyle: 'medium', timeZone })
      )
    } finally {
      Intl.DateTimeFormat.prototype.resolvedOptions = original
      await Promise.resolve()
    }
  })
})
