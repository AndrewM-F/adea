import { describe, expect, test } from 'bun:test'

import {
  createDesktopSessionManager,
  type DesktopSession,
  type DesktopSessionBroker,
  type DesktopSessionVault,
} from '../../src/desktop'

const first: DesktopSession = {
  credential: 'opaque-user-session-credential-0000001',
  expiresAt: '2030-01-01T00:00:00.000Z',
  sessionId: '018fc7c8-4a45-7e7c-9b92-3e5eafca4ed1',
}
const second: DesktopSession = {
  credential: 'opaque-user-session-credential-0000002',
  expiresAt: '2030-01-01T00:00:00.000Z',
  sessionId: '018fc7c8-4a45-7e7c-9b92-3e5eafca4ed2',
}

/** A cloud that takes the sign-out and never answers it (a dropped VPN, a captive portal). */
function signedIn(clear?: () => Promise<void>) {
  const state = { stored: first as DesktopSession | null }
  const asked = Promise.withResolvers<{ credential: string; storedThen: DesktopSession | null }>()
  const vault: DesktopSessionVault = {
    clear:
      clear ??
      (async () => {
        state.stored = null
      }),
    load: async () => state.stored,
    save: async (session) => {
      state.stored = session
    },
  }
  const broker: DesktopSessionBroker = {
    exchange: async () => second,
    logout: (session) => {
      asked.resolve({ credential: session.credential, storedThen: state.stored })
      return new Promise<void>(() => undefined)
    },
    refresh: async (session) => session,
    revoke: async () => {},
  }
  return { asked: asked.promise, broker, state, vault }
}

describe('signing out while the cloud does not answer', () => {
  test('forgets the account here before asking the cloud, so closing the app stays signed out', async () => {
    const { asked, broker, vault } = signedIn()
    void createDesktopSessionManager({ broker, logoutTimeoutMs: 5, vault }).signOut()
    expect(await asked).toEqual({ credential: first.credential, storedThen: null })
    // The next start reads the same vault.
    const relaunched = createDesktopSessionManager({ broker, vault })
    expect(await relaunched.restore()).toEqual({ status: 'unauthenticated' })
  })

  test('finishes, and lets the next account sign in', async () => {
    const { broker, state, vault } = signedIn()
    const manager = createDesktopSessionManager({ broker, logoutTimeoutMs: 5, vault })
    await manager.signOut()
    expect(
      await manager.completeSignIn({
        code: 'one-time-code',
        codeVerifier: 'verifier',
        nonce: 'nonce',
        redirectUri: 'adea://auth/callback',
      } as never)
    ).toEqual({ session: second, status: 'authenticated' })
    expect(state.stored).toEqual(second)
  })

  test('still ends the session with the cloud when this computer cannot forget it', async () => {
    const { asked, broker, vault } = signedIn(async () => {
      throw new Error('keyring locked')
    })
    const signOut = createDesktopSessionManager({ broker, logoutTimeoutMs: 5, vault }).signOut()
    await expect(signOut).rejects.toThrow('keyring locked')
    expect((await asked).credential).toBe(first.credential)
  })
})
