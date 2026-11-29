// adea#292: a hot desktop route reads its data in the same statement as the desktop session. The
// companion hands that data back only for the principal the resolver returned from that very read,
// for this one request; every other case leaves the route to read its data separately.
import { describe, expect, test } from 'bun:test'

import type { AgentHqDatabase, StoredDesktopSession } from '@adea-ai/db'

import { desktopSessionCompanion } from '../src/server/desktop-session-companion'

const DATABASE = {} as AgentHqDatabase
const LOOKUP = { credentialDigest: 'digest', now: 0, sessionId: 'session' }
const session = (userId: string) =>
  ({ sessionId: 'session', userId }) as unknown as StoredDesktopSession

describe('desktopSessionCompanion', () => {
  test('gives the data to the principal whose session the read found', async () => {
    const companion = desktopSessionCompanion(async () => ({
      data: 'roster',
      session: session('user-a'),
    }))
    expect(await companion.desktopSessionRead(DATABASE, LOOKUP)).toEqual(session('user-a'))
    expect(companion.for({ kind: 'user', userId: 'user-a' })).toBe('roster')
  })

  test('gives nothing to any other principal', async () => {
    const companion = desktopSessionCompanion(async () => ({
      data: 'roster',
      session: session('user-a'),
    }))
    await companion.desktopSessionRead(DATABASE, LOOKUP)
    expect(companion.for({ kind: 'user', userId: 'user-b' })).toBeUndefined()
  })

  test('gives nothing when the read refused the session', async () => {
    const companion = desktopSessionCompanion(async () => ({ data: 'empty', session: null }))
    expect(await companion.desktopSessionRead(DATABASE, LOOKUP)).toBeNull()
    expect(companion.for({ kind: 'user', userId: 'user-a' })).toBeUndefined()
  })

  test('gives nothing when the resolver never called the read', () => {
    const companion = desktopSessionCompanion(async () => ({
      data: 'roster',
      session: session('user-a'),
    }))
    expect(companion.for({ kind: 'user', userId: 'user-a' })).toBeUndefined()
  })

  test('a later read that refuses drops what an earlier read held', async () => {
    let next: StoredDesktopSession | null = session('user-a')
    const companion = desktopSessionCompanion(async () => ({ data: 'roster', session: next }))
    await companion.desktopSessionRead(DATABASE, LOOKUP)
    next = null
    await companion.desktopSessionRead(DATABASE, LOOKUP)
    expect(companion.for({ kind: 'user', userId: 'user-a' })).toBeUndefined()
  })

  test('each companion holds only its own read', async () => {
    const first = desktopSessionCompanion(async () => ({
      data: 'first',
      session: session('user-a'),
    }))
    const second = desktopSessionCompanion(async () => ({
      data: 'second',
      session: session('user-a'),
    }))
    await first.desktopSessionRead(DATABASE, LOOKUP)
    expect(second.for({ kind: 'user', userId: 'user-a' })).toBeUndefined()
  })
})
