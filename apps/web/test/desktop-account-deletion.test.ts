// The desktop's Delete account route: it opens the hosted page in the system browser and only learns
// the outcome. Every dependency is a disposable double; no account or cloud is involved.
import { describe, expect, test } from 'bun:test'
import { ApiClientError } from '@adea-ai/api-client'

import {
  createDesktopAccountDeletion,
  DESKTOP_ACCOUNT_SIGNED_OUT_NOTICE,
} from '../src/lib/desktop-account-deletion'

const PAGE = 'https://octy.test/auth/delete-account'
const accountA = { sessionId: 'session-a' }
const accountB = { sessionId: 'session-b' }
const unauthorized = () => new ApiClientError('Unauthorized', 401, 'unauthorized')

type Session = typeof accountA

function fixture(
  probe: (session: Session) => Promise<unknown>,
  options: { url?: () => string } = {}
) {
  const opened: string[] = []
  const probed: string[] = []
  const signedOut: string[] = []
  const state: { session: Session | undefined } = { session: accountA }
  const deletion = createDesktopAccountDeletion({
    url: options.url ?? (() => PAGE),
    openExternal: async (url) => {
      opened.push(url)
    },
    session: () => state.session,
    probe: (session) => {
      probed.push(session.sessionId)
      return probe(session)
    },
    signOutEnded: async (session) => {
      if (state.session?.sessionId !== session.sessionId) return false
      signedOut.push(session.sessionId)
      state.session = undefined
      return true
    },
  })
  return { deletion, opened, probed, signedOut, state }
}

describe('desktop account deletion', () => {
  test('opens the hosted page in the system browser and nothing else', async () => {
    const { deletion, opened, signedOut } = fixture(async () => [])
    await deletion.open()
    expect(opened).toEqual([PAGE])
    expect(signedOut).toEqual([])
  })

  test('reads the page URL only when opening it, never when Settings is built', async () => {
    // The auth-rotation fixture's runtime throws on any unexpected call; building the route
    // must not reach its cloud origin.
    let reads = 0
    const { deletion } = fixture(async () => [], {
      url: () => {
        reads += 1
        return PAGE
      },
    })
    expect(reads).toBe(0)
    await deletion.check()
    expect(reads).toBe(0)
    await deletion.open()
    expect(reads).toBe(1)
  })

  test('a session that still resolves keeps this app signed in', async () => {
    const { deletion, signedOut } = fixture(async () => [])
    expect(await deletion.check()).toBe('exists')
    expect(signedOut).toEqual([])
  })

  test('a session that no longer resolves signs this app out, without claiming deletion', async () => {
    const { deletion, probed, signedOut } = fixture(async () => {
      throw unauthorized()
    })
    expect(await deletion.check()).toBe('signed_out')
    expect(probed).toEqual(['session-a'])
    expect(signedOut).toEqual(['session-a'])
    // A 401 cannot tell a deleted account from a sign-in that ended another way.
    expect(DESKTOP_ACCOUNT_SIGNED_OUT_NOTICE).not.toMatch(/account (is|was) deleted/i)
    expect(DESKTOP_ACCOUNT_SIGNED_OUT_NOTICE).toContain('or its sign-in ended')
  })

  test('a delayed answer for account A never signs out account B', async () => {
    let answer!: (error: unknown) => void
    const { deletion, probed, signedOut, state } = fixture(
      () => new Promise((_resolve, reject) => (answer = reject))
    )
    const check = deletion.check()
    await Promise.resolve()
    state.session = accountB
    answer(unauthorized())
    expect(await check).toBe('stale')
    expect(probed).toEqual(['session-a'])
    expect(signedOut).toEqual([])
    expect(state.session).toBe(accountB)
  })

  test('a switch that lands after the identity check is still refused by the sign-out', async () => {
    const { deletion, signedOut, state } = fixture(async () => {
      throw unauthorized()
    })
    const original = state
    let reads = 0
    // The second read (the guard before sign-out) still sees A; B arrives just before sign-out.
    Object.defineProperty(original, 'session', {
      get: () => (++reads >= 3 ? accountB : accountA),
      set: () => {},
    })
    expect(await deletion.check()).toBe('stale')
    expect(signedOut).toEqual([])
  })

  test('no session, no connection, or any other failure changes nothing here', async () => {
    const signedOutApp = fixture(async () => [])
    signedOutApp.state.session = undefined
    expect(await signedOutApp.deletion.check()).toBe('stale')
    expect(signedOutApp.probed).toEqual([])
    for (const failure of [
      new TypeError('Failed to fetch'),
      new ApiClientError('Unavailable', 503),
      new ApiClientError('Forbidden', 403, 'forbidden'),
    ]) {
      const { deletion, signedOut } = fixture(async () => {
        throw failure
      })
      expect(await deletion.check()).toBe('offline')
      expect(signedOut).toEqual([])
    }
  })
})
