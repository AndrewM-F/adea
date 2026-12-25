import { describe, expect, test } from 'bun:test'

import type { RelaySessionApprovalPrompt } from '../shell/src/pi-device/relay-keyring'
import {
  createSelfRelaySessions,
  SELF_RELAY_SESSION_TTL_MS,
} from '../shell/src/pi-device/self-relay-sessions'

const prompt = (
  overrides: Partial<RelaySessionApprovalPrompt> = {}
): RelaySessionApprovalPrompt => ({
  requestId: 'req-1',
  kind: 'session',
  memberName: 'You',
  isSelf: true,
  access: 'commands',
  label: 'This desktop app',
  sessionFingerprint: 'SESS-FPRT-0000-0001',
  deviceFingerprint: 'MAIN-FPRT-0000-0001',
  requestedAt: '2026-11-10T18:00:00.000Z',
  ...overrides,
})

describe('the desktop window approves its own relay session', () => {
  test('approves only the window session it registered, then answers this machine fingerprint', async () => {
    const sessions = createSelfRelaySessions()
    // Unregistered: the person decides, as for any browser.
    expect(sessions.accepts(prompt())).toBe(false)
    expect(await sessions.register('SESS-FPRT-0000-0001')).toEqual({ primaryFingerprint: null })
    expect(sessions.accepts(prompt())).toBe(true)
    expect(await sessions.register('SESS-FPRT-0000-0001')).toEqual({
      primaryFingerprint: 'MAIN-FPRT-0000-0001',
    })
  })

  test('says a registered window is waiting until its session is approved', async () => {
    const sessions = createSelfRelaySessions()
    expect(sessions.waiting()).toBe(false)
    await sessions.register('SESS-FPRT-0000-0001')
    expect(sessions.waiting()).toBe(true)
    sessions.accepts(prompt())
    expect(sessions.waiting()).toBe(false)
  })

  test('never approves another member, a machine, read-only access or another key', async () => {
    const sessions = createSelfRelaySessions()
    await sessions.register('SESS-FPRT-0000-0001')
    expect(sessions.accepts(prompt({ isSelf: false }))).toBe(false)
    expect(sessions.accepts(prompt({ kind: 'device' }))).toBe(false)
    expect(sessions.accepts(prompt({ access: 'content' }))).toBe(false)
    expect(sessions.accepts(prompt({ sessionFingerprint: 'SESS-FPRT-0000-0002' }))).toBe(false)
    await expect(sessions.register('x')).rejects.toThrow('relay_self_session_invalid')
  })

  test('knows the keys its window named until the app closes, and no others', async () => {
    let now = 0
    const sessions = createSelfRelaySessions({ now: () => now })
    expect(sessions.isOwnWindow('SESS-FPRT-0000-0001')).toBe(false)
    await sessions.register('SESS-FPRT-0000-0001')
    // The window may first drive this machine long after it opened.
    now = SELF_RELAY_SESSION_TTL_MS * 10
    expect(sessions.isOwnWindow('SESS-FPRT-0000-0001')).toBe(true)
    expect(sessions.isOwnWindow('SESS-FPRT-0000-0002')).toBe(false)
    // A control prompt is never answered here: the gate decides on the signed command.
    expect(sessions.accepts(prompt({ kind: 'control' }))).toBe(false)
    // An app that opened many workspaces forgets the oldest key.
    for (let index = 100; index < 164; index += 1)
      await sessions.register(`SESS-FPRT-0000-0${index}`)
    expect(sessions.isOwnWindow('SESS-FPRT-0000-0001')).toBe(false)
    expect(sessions.isOwnWindow('SESS-FPRT-0000-0163')).toBe(true)
  })

  test('a registration expires, so a stale window key is not approved later', async () => {
    let now = 0
    const sessions = createSelfRelaySessions({ now: () => now })
    await sessions.register('SESS-FPRT-0000-0001')
    now = SELF_RELAY_SESSION_TTL_MS + 1
    expect(sessions.accepts(prompt())).toBe(false)
  })

  test('expired registrations are swept, even ones never looked up again', async () => {
    let now = 0
    const sessions = createSelfRelaySessions({ now: () => now })
    for (let index = 0; index < 50; index += 1)
      await sessions.register(`SESS-FPRT-0000-${String(index).padStart(4, '0')}`)
    expect(sessions.registrations()).toBe(50)
    now = SELF_RELAY_SESSION_TTL_MS + 1
    await sessions.register('SESS-FPRT-NEW0-0001')
    expect(sessions.registrations()).toBe(1)
  })

  test('after a restart or expiry, an already-approved session is recognised from the keyring', async () => {
    // The keyring approved this session before the shell exited; the in-memory map is gone and the
    // keyring loop never asks about a known key again, so only the durable keyring can answer.
    const asked: string[] = []
    let now = 0
    const sessions = createSelfRelaySessions({
      now: () => now,
      approvedOwnSession: async (fingerprint) => {
        asked.push(fingerprint)
        return fingerprint === 'SESS-FPRT-0000-0001' ? 'MAIN-FPRT-0000-0001' : null
      },
    })
    expect(await sessions.register('SESS-FPRT-0000-0001')).toEqual({
      primaryFingerprint: 'MAIN-FPRT-0000-0001',
    })
    // A session the keyring does not hold stays unanswered.
    expect(await sessions.register('SESS-FPRT-0000-0002')).toEqual({ primaryFingerprint: null })
    // Expiry before pinning does not strand the window either.
    now = SELF_RELAY_SESSION_TTL_MS + 1
    expect(await sessions.register('SESS-FPRT-0000-0001')).toEqual({
      primaryFingerprint: 'MAIN-FPRT-0000-0001',
    })
    expect(asked).toEqual(['SESS-FPRT-0000-0001', 'SESS-FPRT-0000-0002', 'SESS-FPRT-0000-0001'])
  })
})
