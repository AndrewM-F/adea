import { describe, expect, test } from 'bun:test'

import {
  agentSessionSurface,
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

  test('Chat UI shows only over an agent session, local or in a sandbox (Andrew, Dec 13)', () => {
    const base = {
      surface: 'chat' as const,
      movedToChat: false,
      agentId: undefined,
      harnessStarted: false,
      shellOnly: false,
      sandbox: false,
    }
    // A new local session opens as chat while its default harness starts.
    expect(agentSessionSurface(base)).toBe('chat')
    // A Sandbox session is a terminal while its sandbox is made and its guest shell starts…
    expect(agentSessionSurface({ ...base, sandbox: true })).toBe('terminal')
    // …and shows chat once its harness started, or an agent runs in it.
    expect(agentSessionSurface({ ...base, sandbox: true, harnessStarted: true })).toBe('chat')
    expect(agentSessionSurface({ ...base, sandbox: true, agentId: 'claude-code' })).toBe('chat')
    // A session that opened as a shell is a terminal, until an agent runs there.
    expect(agentSessionSurface({ ...base, shellOnly: true })).toBe('terminal')
    expect(agentSessionSurface({ ...base, shellOnly: true, agentId: 'pi' })).toBe('chat')
    // An agent Chat UI cannot follow opens in its TUI.
    expect(agentSessionSurface({ ...base, agentId: 'kiro' })).toBe('terminal')
    // Agent TUI, or a session moved to chat by hand, is what it says.
    expect(agentSessionSurface({ ...base, surface: 'terminal', agentId: 'pi' })).toBe('terminal')
    expect(agentSessionSurface({ ...base, sandbox: true, movedToChat: true })).toBe('chat')
  })
})
