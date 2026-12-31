import { describe, expect, test } from 'bun:test'

import {
  createDesktopHttpSessionBroker,
  createDesktopSessionManager,
  DesktopSessionRefusalError,
  DesktopSessionUnavailableError,
  type DesktopSession,
  type DesktopSessionBroker,
  type DesktopSessionVault,
} from '../../src/desktop'

const session = (sequence: number): DesktopSession => ({
  credential: `opaque-user-session-credential-000000${sequence}`,
  expiresAt: '2030-01-01T00:00:00.000Z',
  sessionId: `018fc7c8-4a45-7e7c-9b92-3e5eafca4ed${sequence}`,
})
const refused = session(1)

/** A computer whose saved sign-in is `stored`, and a cloud that answers a refresh with `refresh`. */
function computer({
  load,
  refresh = async (current) => current,
  revoke = async () => {},
  stored,
}: {
  load?: DesktopSessionVault['load']
  refresh?: DesktopSessionBroker['refresh']
  revoke?: DesktopSessionBroker['revoke']
  stored: DesktopSession | null
}) {
  const state = { cleared: [] as string[], refreshes: 0, stored }
  const vault: DesktopSessionVault = {
    clear: async (reason) => {
      state.cleared.push(String(reason))
      state.stored = null
    },
    load: load ?? (async () => state.stored),
    save: async (saved) => {
      state.stored = saved
    },
  }
  const broker: DesktopSessionBroker = {
    exchange: async () => session(9),
    logout: async () => {},
    refresh: async (current, wasRefused) => {
      state.refreshes += 1
      return refresh(current, wasRefused)
    },
    revoke,
  }
  return { manager: createDesktopSessionManager({ broker, vault, vaultLoadTimeoutMs: 20 }), state }
}

describe('checking a sign-in after Adea refused one of its requests', () => {
  test('a sign-in another window already replaced is used as it is, never refreshed or forgotten', async () => {
    const { manager, state } = computer({ stored: session(2) })
    expect(await manager.recheck(refused)).toEqual({
      session: session(2),
      status: 'authenticated',
    })
    expect(state).toMatchObject({ cleared: [], refreshes: 0, stored: session(2) })
  })

  test('the refused sign-in is refreshed as a refused one, and the new one is kept', async () => {
    const asked: unknown[] = []
    const { manager, state } = computer({
      refresh: async (current, wasRefused) => {
        asked.push([current.sessionId, wasRefused])
        return session(3)
      },
      stored: refused,
    })
    expect(await manager.recheck(refused)).toEqual({
      session: session(3),
      status: 'authenticated',
    })
    expect(asked).toEqual([[refused.sessionId, true]])
    expect(state).toMatchObject({ cleared: [], stored: session(3) })
  })

  test('it is forgotten only when Adea refuses it for good', async () => {
    const final = computer({
      refresh: async () => {
        throw new DesktopSessionRefusalError('refused')
      },
      stored: refused,
    })
    expect(await final.manager.recheck(refused)).toEqual({
      ended: 'refused',
      status: 'unauthenticated',
    })
    expect(final.state).toMatchObject({ cleared: ['refused'], stored: null })

    for (const failure of [
      new DesktopSessionUnavailableError(503),
      new DesktopSessionRefusalError('untrusted_origin'),
      new TypeError('fetch failed'),
    ]) {
      const unsure = computer({
        refresh: async () => {
          throw failure
        },
        stored: refused,
      })
      expect(await unsure.manager.recheck(refused)).toEqual({
        reason: 'network_unavailable',
        status: 'offline',
      })
      expect(unsure.state).toMatchObject({ cleared: [], stored: refused })
    }
  })

  test('a credential store that fails or does not answer says nothing about the sign-in', async () => {
    for (const load of [
      async () => {
        throw new Error('keychain is locked')
      },
      () => new Promise<never>(() => undefined),
    ]) {
      const { manager, state } = computer({ load, stored: refused })
      expect(await manager.recheck(refused)).toEqual({
        reason: 'vault_unavailable',
        status: 'offline',
      })
      expect(state).toMatchObject({ cleared: [], refreshes: 0 })
    }
  })

  test('nothing saved and a refused credential is a sign-in that already ended', async () => {
    const { manager, state } = computer({ stored: null })
    expect(await manager.recheck(refused)).toEqual({
      ended: 'refused',
      status: 'unauthenticated',
    })
    expect(state.refreshes).toBe(0)
  })
})

describe('revoking the saved sign-in', () => {
  test('asks Adea with the saved credential and forgets it here even when Adea fails', async () => {
    const requests: Request[] = []
    const broker = (status: number) =>
      createDesktopHttpSessionBroker({
        cloudOrigin: 'https://adea.example',
        // The broker only ever calls `fetch`; the static members of the real one are not needed.
        fetch: (async (url: URL, init: RequestInit) => {
          requests.push(new Request(url, { headers: init.headers, method: init.method }))
          return new Response(null, { status })
        }) as unknown as typeof fetch,
      })
    const answered = computer({ revoke: broker(204).revoke, stored: refused })
    await answered.manager.revoke()
    expect(answered.state).toMatchObject({ cleared: ['signed_out'], stored: null })
    expect(new URL(requests[0]!.url).pathname).toBe('/api/auth/desktop/revoke')
    expect(requests[0]!.headers.get('authorization')).toBe(`Desktop ${refused.credential}`)

    const failed = computer({ revoke: broker(503).revoke, stored: refused })
    await expect(failed.manager.revoke()).rejects.toBeInstanceOf(DesktopSessionUnavailableError)
    expect(failed.state).toMatchObject({ cleared: ['signed_out'], stored: null })
  })
})
