import { describe, expect, test } from 'bun:test'

import {
  defaultSessionSurfacePreferences,
  parseSessionSurfacePreferences,
  sessionSurfaceFor,
  withDefaultSessionSurface,
  withSessionSurface,
} from '../src/session-surface'

describe('Dev session surface preference', () => {
  test('sessions show the Agent TUI until Agent view or a move says otherwise', () => {
    expect(sessionSurfaceFor(defaultSessionSurfacePreferences, 'session-a')).toBe('terminal')
    expect(sessionSurfaceFor(defaultSessionSurfacePreferences, undefined)).toBe('terminal')
    const chat = withDefaultSessionSurface(defaultSessionSurfacePreferences, 'chat')
    expect(sessionSurfaceFor(chat, 'session-a')).toBe('chat')
  })

  test('a flip is remembered per session and choosing the default forgets it', () => {
    const flipped = withSessionSurface(defaultSessionSurfacePreferences, 'session-a', 'chat')
    expect(sessionSurfaceFor(flipped, 'session-a')).toBe('chat')
    expect(sessionSurfaceFor(flipped, 'session-b')).toBe('terminal')
    const back = withSessionSurface(flipped, 'session-a', 'terminal')
    expect(back.sessions).toEqual({})
  })

  test('setting Agent view brings every moved session back to it', () => {
    const flipped = withSessionSurface(defaultSessionSurfacePreferences, 'session-a', 'chat')
    const chat = withDefaultSessionSurface(flipped, 'chat')
    expect(chat.sessions).toEqual({})
    expect(sessionSurfaceFor(chat, 'session-a')).toBe('chat')
    // Chat UI with one session moved to its TUI: choosing Agent TUI and then Chat UI again
    // leaves no session behind on the TUI.
    const moved = withSessionSurface(chat, 'session-b', 'terminal')
    const tui = withDefaultSessionSurface(moved, 'terminal')
    expect(tui.sessions).toEqual({})
    expect(sessionSurfaceFor(withDefaultSessionSurface(tui, 'chat'), 'session-b')).toBe('chat')
  })

  test('remembers at most 200 flips, dropping the oldest first', () => {
    let preferences = defaultSessionSurfacePreferences
    for (let index = 0; index < 205; index += 1)
      preferences = withSessionSurface(preferences, `session-${index}`, 'chat')
    expect(Object.keys(preferences.sessions)).toHaveLength(200)
    expect(preferences.sessions['session-0']).toBeUndefined()
    expect(preferences.sessions['session-204']).toBe('chat')
  })

  test('a malformed or foreign record reads as the defaults', () => {
    expect(parseSessionSurfacePreferences(null)).toBe(defaultSessionSurfacePreferences)
    expect(parseSessionSurfacePreferences('{')).toBe(defaultSessionSurfacePreferences)
    expect(parseSessionSurfacePreferences('{"version":2,"defaultSurface":"chat"}')).toBe(
      defaultSessionSurfacePreferences
    )
    expect(
      parseSessionSurfacePreferences(
        '{"version":1,"defaultSurface":"chat","sessions":{"a":"chat","b":"video"}}'
      )
    ).toEqual({ version: 1, defaultSurface: 'chat', sessions: { a: 'chat' } })
  })
})
