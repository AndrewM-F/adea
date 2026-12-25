import { describe, expect, test } from 'bun:test'

import type { DesktopAuthStore } from '../shell/src/desktop-auth-store'
import {
  observeUserSessionWrites,
  userSessionClearReason,
  userSessionWriteLine,
} from '../shell/src/desktop-session-writes'

function store(options: { flushed?: () => Promise<void>; refuse?: boolean } = {}) {
  let saved: unknown = null
  const inner: DesktopAuthStore = {
    ...(options.flushed ? { flushed: options.flushed } : {}),
    clearAuthorizationAttempt: () => undefined,
    clearTemporaryWorkspaceCredential: () => undefined,
    clearUserSession: () => {
      saved = null
    },
    loadAuthorizationAttempt: () => null,
    loadTemporaryWorkspaceCredential: () => null,
    loadUserSession: () => saved as never,
    saveAuthorizationAttempt: () => undefined,
    saveTemporaryWorkspaceCredential: () => undefined,
    saveUserSession: (value) => {
      if (options.refuse) throw new Error('malformed session')
      saved = value
    },
  }
  return inner
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('sign-in writes reach the Pi device manager', () => {
  test('a refreshed, new or cleared sign-in is announced once it is stored', async () => {
    // A refresh rotates the credential and Adea refuses the old one at once: the relay rounds of
    // this machine must take the new one, so every save and clear is announced.
    const changes: string[] = []
    const observed = observeUserSessionWrites(store(), (write) => changes.push(write.change))
    observed.saveUserSession({ credential: 'rotated' })
    observed.clearUserSession()
    await tick()
    expect(changes).toEqual(['saved', 'cleared'])
    expect(observed.loadUserSession()).toBeNull()
  })

  test('waits for a store that writes in the background', async () => {
    let flush!: () => void
    const flushed = new Promise<void>((resolve) => {
      flush = resolve
    })
    const changes: string[] = []
    const observed = observeUserSessionWrites(store({ flushed: () => flushed }), (write) =>
      changes.push(write.change)
    )
    observed.saveUserSession({ credential: 'rotated' })
    await tick()
    expect(changes).toEqual([])
    flush()
    await tick()
    expect(changes).toEqual(['saved'])
  })

  test('a refused write throws as before and announces nothing', async () => {
    const changes: string[] = []
    const observed = observeUserSessionWrites(store({ refuse: true }), (write) =>
      changes.push(write.change)
    )
    expect(() => observed.saveUserSession({})).toThrow('malformed session')
    await tick()
    expect(changes).toEqual([])
  })

  test('a clear the store refused still throws, and is announced once the sign-in reads as gone', async () => {
    const changes: string[] = []
    const refusing = store()
    const observed = observeUserSessionWrites(
      {
        ...refusing,
        clearUserSession: () => {
          refusing.clearUserSession()
          throw new Error('locked')
        },
      },
      (write) => changes.push(write.change)
    )
    observed.saveUserSession({ credential: 'kept' })
    expect(() => observed.clearUserSession()).toThrow('locked')
    await tick()
    expect(changes).toEqual(['saved', 'cleared'])
  })

  test('a clear carries its reason; an unknown one is unspecified', async () => {
    const writes: unknown[] = []
    const observed = observeUserSessionWrites(store(), (write) => writes.push(write))
    observed.clearUserSession('revoked')
    observed.clearUserSession()
    await tick()
    expect(writes).toEqual([
      { change: 'cleared', reason: 'revoked' },
      { change: 'cleared', reason: 'unspecified' },
    ])
    expect(userSessionClearReason('superseded')).toBe('superseded')
    expect(userSessionClearReason('rm -rf')).toBe('unspecified')
    expect(userSessionClearReason(undefined)).toBe('unspecified')
  })
})

describe('the shell-log line for a sign-in write', () => {
  test('every clear names its reason', () => {
    expect(
      userSessionWriteLine({ change: 'cleared', reason: 'revoked' }, 'abc', null, 'user')
    ).toBe('desktop shell: the sign-in was cleared (revoked)')
    expect(
      userSessionWriteLine({ change: 'cleared', reason: 'signed_out' }, null, null, 'user')
    ).toBe('desktop shell: the sign-in was cleared again (signed_out)')
  })

  test('a store that could not be read is not logged as a lost sign-in', () => {
    expect(userSessionWriteLine({ change: 'saved' }, 'abc', undefined, 'user')).toBe(
      'desktop shell: a sign-in was saved, but the credential store could not be read back'
    )
  })

  test('a save that reads back nothing is not logged as a clear', () => {
    expect(userSessionWriteLine({ change: 'saved' }, 'abc', null, 'user')).toBe(
      'desktop shell: a sign-in was saved, but reading it back found none'
    )
    expect(userSessionWriteLine({ change: 'saved' }, 'abc', 'abc', 'user')).toBeUndefined()
    expect(userSessionWriteLine({ change: 'saved' }, 'abc', 'def', 'device')).toBe(
      "desktop shell: a new sign-in was saved (the shell's identity is the device one)"
    )
  })
})
