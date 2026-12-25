import { describe, expect, test } from 'bun:test'

import {
  createDesktopAuthorizationAttempt,
  createDesktopAuthorizationManager,
  createDesktopAuthorizationUrl,
  createDesktopHttpSessionBroker,
  createDesktopSessionManager,
  consumeDesktopAuthorizationCallback,
  DESKTOP_CALLBACK_URIS,
  isDesktopCallbackUri,
  type DesktopSession,
  type DesktopSessionBroker,
  type DesktopSessionVault,
} from '../../src/desktop'

const cloudOrigin = 'https://agent-hq.example'
const sessionId = '018fc7c8-4a45-7e7c-9b92-3e5eafca4ed1'

function callbackUrl(attempt: Awaited<ReturnType<typeof createDesktopAuthorizationAttempt>>) {
  const url = new URL('adea://auth/callback')
  url.searchParams.set('code', 'one-time-code')
  url.searchParams.set('nonce', attempt.nonce)
  url.searchParams.set('state', attempt.state)
  return url.toString()
}

/** Restores a stored session through the HTTP broker while Adea answers with `status`. */
async function restoreWith(status: number, body: unknown = { error: 'unavailable' }) {
  let stored: DesktopSession | null = {
    credential: 'opaque-user-session-credential-0000001',
    expiresAt: '2030-01-01T00:00:00.000Z',
    sessionId,
  }
  const vault: DesktopSessionVault = {
    clear: async () => {
      stored = null
    },
    load: async () => stored,
    save: async (session) => {
      stored = session
    },
  }
  const broker = createDesktopHttpSessionBroker({
    cloudOrigin,
    fetch: (async () =>
      typeof body === 'string'
        ? new Response(body, { status })
        : Response.json(body, { status })) as unknown as typeof fetch,
  })
  const cleared: unknown[] = []
  const state = await createDesktopSessionManager({
    broker,
    vault: { ...vault, clear: (reason) => (cleared.push(reason), vault.clear()) },
  }).restore()
  return { cleared, kept: stored !== null, state }
}

describe('desktop authorization boundary', () => {
  test('completes a cold-start callback from a protected persisted attempt', async () => {
    let stored: Awaited<ReturnType<typeof createDesktopAuthorizationAttempt>> | null = null
    const vault = {
      clear: async () => {
        stored = null
      },
      load: async () => stored,
      save: async (attempt: NonNullable<typeof stored>) => {
        stored = structuredClone(attempt)
      },
    }
    const firstProcess = createDesktopAuthorizationManager({ vault })
    const attempt = await firstProcess.begin()

    const restartedProcess = createDesktopAuthorizationManager({ vault })
    await expect(restartedProcess.consume(callbackUrl(attempt), 1_001)).resolves.toEqual({
      code: 'one-time-code',
      codeVerifier: attempt.codeVerifier,
      nonce: attempt.nonce,
      redirectUri: 'adea://auth/callback',
    })
    expect(stored).toBeNull()
  })

  test('creates a PKCE authorization request without credentials in the URL', async () => {
    const attempt = await createDesktopAuthorizationAttempt({ now: 1_000 })
    const authorizationUrl = createDesktopAuthorizationUrl(cloudOrigin, attempt)
    const url = new URL(authorizationUrl)

    expect(url.origin).toBe(cloudOrigin)
    expect(url.pathname).toBe('/api/auth/desktop/authorize')
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    expect(url.searchParams.get('code_challenge')).toBe(attempt.codeChallenge)
    expect(url.searchParams.get('nonce')).toBe(attempt.nonce)
    expect(url.searchParams.get('state')).toBe(attempt.state)
    expect(authorizationUrl).not.toContain(attempt.codeVerifier)
    expect(authorizationUrl).not.toMatch(/access_token|refresh_token|session_token/i)
  })

  test('consumes one matching, unexpired callback exactly once', async () => {
    const attempt = await createDesktopAuthorizationAttempt({ now: 1_000 })
    const result = consumeDesktopAuthorizationCallback(attempt, callbackUrl(attempt), 1_001)

    expect(result).toEqual({
      code: 'one-time-code',
      codeVerifier: attempt.codeVerifier,
      nonce: attempt.nonce,
      redirectUri: 'adea://auth/callback',
    })
    expect(() => consumeDesktopAuthorizationCallback(attempt, callbackUrl(attempt), 1_002)).toThrow(
      'already consumed'
    )
  })

  test('binds a live development attempt to its own adea-dev callback', async () => {
    const attempt = await createDesktopAuthorizationAttempt({
      now: 1_000,
      redirectUri: 'adea-dev://auth/callback',
    })
    expect(
      new URL(createDesktopAuthorizationUrl(cloudOrigin, attempt)).searchParams.get('redirect_uri')
    ).toBe('adea-dev://auth/callback')

    // The installed app's callback never completes the dev app's sign-in.
    expect(() =>
      consumeDesktopAuthorizationCallback({ ...attempt }, callbackUrl(attempt), 1_001)
    ).toThrow('not trusted')

    const devCallback = callbackUrl(attempt).replace('adea://', 'adea-dev://')
    expect(consumeDesktopAuthorizationCallback(attempt, devCallback, 1_001)).toMatchObject({
      redirectUri: 'adea-dev://auth/callback',
    })

    // And the dev callback never completes an installed app's sign-in.
    const installed = await createDesktopAuthorizationAttempt({ now: 1_000 })
    expect(() =>
      consumeDesktopAuthorizationCallback(
        installed,
        callbackUrl(installed).replace('adea://', 'adea-dev://'),
        1_001
      )
    ).toThrow('not trusted')
  })

  test('trusts exactly the installed and live development callbacks', () => {
    expect(DESKTOP_CALLBACK_URIS).toEqual(['adea://auth/callback', 'adea-dev://auth/callback'])
    expect(isDesktopCallbackUri('adea://auth/callback')).toBe(true)
    expect(isDesktopCallbackUri('adea-dev://auth/callback')).toBe(true)
    for (const candidate of [
      'ADEA-DEV://auth/callback',
      'adea-dev://auth/callback/',
      'adea-dev://auth/callback?code=x',
      'adea-dev://auth/callback#x',
      'adea-dev://evil/callback',
      'adea-dev://auth/other',
      'adea-dev:auth/callback',
      'adea-devx://auth/callback',
      'adea-staging://auth/callback',
      'https://evil.example/auth/callback',
      '//evil.example/auth/callback',
      'javascript:alert(1)',
      '',
      null,
      undefined,
      ['adea://auth/callback'],
    ]) {
      expect(isDesktopCallbackUri(candidate)).toBe(false)
    }
  })

  test('refuses an attempt for a callback that is not a desktop app', async () => {
    await expect(
      createDesktopAuthorizationAttempt({
        redirectUri: 'https://evil.example/callback' as 'adea://auth/callback',
      })
    ).rejects.toThrow('not trusted')
  })

  test('rejects wrong-state, expired, untrusted, and credential-bearing callbacks', async () => {
    const wrongState = await createDesktopAuthorizationAttempt({ now: 1_000 })
    const wrongStateUrl = new URL(callbackUrl(wrongState))
    wrongStateUrl.searchParams.set('state', 'attacker-state')
    expect(() =>
      consumeDesktopAuthorizationCallback(wrongState, wrongStateUrl.toString(), 1_001)
    ).toThrow('state mismatch')

    const wrongNonce = await createDesktopAuthorizationAttempt({ now: 1_000 })
    const wrongNonceUrl = new URL(callbackUrl(wrongNonce))
    wrongNonceUrl.searchParams.set('nonce', 'attacker-nonce')
    expect(() =>
      consumeDesktopAuthorizationCallback(wrongNonce, wrongNonceUrl.toString(), 1_001)
    ).toThrow('nonce mismatch')

    const expired = await createDesktopAuthorizationAttempt({ now: 1_000, ttlMs: 5 })
    expect(() => consumeDesktopAuthorizationCallback(expired, callbackUrl(expired), 1_006)).toThrow(
      'expired'
    )

    const untrusted = await createDesktopAuthorizationAttempt({ now: 1_000 })
    expect(() =>
      consumeDesktopAuthorizationCallback(
        untrusted,
        `https://evil.example/callback?code=x&nonce=${untrusted.nonce}&state=${untrusted.state}`,
        1_001
      )
    ).toThrow('not trusted')

    const credentialBearing = await createDesktopAuthorizationAttempt({ now: 1_000 })
    const credentialUrl = new URL(callbackUrl(credentialBearing))
    credentialUrl.searchParams.set('access_token', 'must-not-travel-in-url')
    expect(() =>
      consumeDesktopAuthorizationCallback(credentialBearing, credentialUrl.toString(), 1_001)
    ).toThrow('credentials')
  })
})

describe('desktop session lifecycle', () => {
  test('keeps a newly authenticated session usable when local session persistence fails', async () => {
    const session: DesktopSession = {
      credential: 'opaque-user-session-credential-0000001',
      expiresAt: '2030-01-01T00:00:00.000Z',
      sessionId,
    }
    const vault: DesktopSessionVault = {
      clear: async () => {},
      load: async () => null,
      save: async () => {
        throw new Error('device credential vault unavailable')
      },
    }
    const broker: DesktopSessionBroker = {
      exchange: async () => session,
      logout: async () => {},
      refresh: async () => session,
      revoke: async () => {},
    }

    const manager = createDesktopSessionManager({ broker, vault })
    await expect(
      manager.completeSignIn({
        code: 'one-time-code',
        codeVerifier: 'v'.repeat(43),
        nonce: 'n'.repeat(16),
        redirectUri: 'adea://auth/callback',
      })
    ).resolves.toEqual({ session, status: 'authenticated' })
  })

  test('finishing a sign-in ends when the connection never answers', async () => {
    // Left waiting, the window would say to finish in the browser for ever, and every later
    // sign-in or sign-out would queue behind this one.
    let aborted = false
    const broker = createDesktopHttpSessionBroker({
      cloudOrigin,
      exchangeTimeoutMs: 1,
      fetch: ((_url: URL, init: RequestInit) =>
        new Promise((_, reject) =>
          init.signal?.addEventListener('abort', () => {
            aborted = true
            reject(init.signal!.reason as Error)
          })
        )) as unknown as typeof fetch,
    })
    const attempt = await createDesktopAuthorizationAttempt()
    await expect(
      broker.exchange({
        code: 'one-time-code',
        codeVerifier: attempt.codeVerifier,
        nonce: attempt.nonce,
        redirectUri: attempt.redirectUri,
      })
    ).rejects.toBeInstanceOf(TypeError)
    expect(aborted).toBe(true)
  })

  test('exchanges and refreshes credentials only in request headers or bodies', async () => {
    const requests: Array<{ input?: RequestInit; url: string }> = []
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const url = String(input)
      requests.push({ input: init, url })
      if (url.endsWith('/exchange')) {
        return Response.json({
          credential: 'opaque-session-credential-000000001',
          expiresAt: '2030-01-01T00:00:00.000Z',
          sessionId: '018fc7c8-4a45-7e7c-9b92-3e5eafca4ed1',
        })
      }
      if (url.endsWith('/refresh')) {
        return Response.json({
          credential: 'opaque-session-credential-000000002',
          expiresAt: '2030-01-01T01:00:00.000Z',
          sessionId: '018fc7c8-4a45-7e7c-9b92-3e5eafca4ed1',
        })
      }
      return new Response(null, { status: 204 })
    }
    const broker = createDesktopHttpSessionBroker({ cloudOrigin, fetch })
    const attempt = await createDesktopAuthorizationAttempt({ now: 1_000 })
    const session = await broker.exchange({
      code: 'one-time-code',
      codeVerifier: attempt.codeVerifier,
      nonce: attempt.nonce,
      redirectUri: attempt.redirectUri,
    })
    const refreshed = await broker.refresh(session)
    await broker.logout(refreshed)

    expect(refreshed.credential).toBe('opaque-session-credential-000000002')
    expect(requests.map(({ url }) => url)).toEqual([
      `${cloudOrigin}/api/auth/desktop/exchange`,
      `${cloudOrigin}/api/auth/desktop/refresh`,
      `${cloudOrigin}/api/auth/desktop/logout`,
    ])
    expect(requests.every(({ url }) => !url.includes('opaque-session'))).toBe(true)
    expect(new Headers(requests[1]?.input?.headers).get('authorization')).toBe(
      'Desktop opaque-session-credential-000000001'
    )
    expect(new Headers(requests[1]?.input?.headers).get('x-adea-desktop-session')).toBe(
      '018fc7c8-4a45-7e7c-9b92-3e5eafca4ed1'
    )
  })

  test('refreshes a restored session and fails closed with an explicit offline state', async () => {
    let stored: DesktopSession | null = {
      credential: 'opaque-user-session-credential-0000001',
      expiresAt: '2030-01-01T00:00:00.000Z',
      sessionId,
    }
    const vault: DesktopSessionVault = {
      clear: async () => {
        stored = null
      },
      load: async () => stored,
      save: async (session) => {
        stored = session
      },
    }
    const broker: DesktopSessionBroker = {
      exchange: async () => {
        throw new Error('not used')
      },
      logout: async () => {},
      refresh: async () => {
        throw new TypeError('network unavailable')
      },
      revoke: async () => {},
    }

    const manager = createDesktopSessionManager({ broker, vault })
    expect(await manager.restore()).toEqual({ reason: 'network_unavailable', status: 'offline' })
    expect(stored?.sessionId).toBe(sessionId)
  })

  test('keeps the session through any failure that is not a refusal from Adea', async () => {
    // 503 is what a Worker over its CPU limit (Cloudflare 1102) answers: the 06:16Z sign-out.
    for (const status of [500, 502, 503, 504, 408, 429, 400, 403, 404])
      expect(await restoreWith(status)).toEqual({
        cleared: [],
        kept: true,
        state: { reason: 'network_unavailable', status: 'offline' },
      })
    // A 401 that is not Adea's refusal (an access gateway's page) and a 200 that is not a session.
    for (const [status, body] of [
      [401, '<html>Sign in to continue</html>'],
      [401, { error: 'Unauthorized' }],
      [200, '<html>challenge</html>'],
      [200, { ok: true }],
    ] as const)
      expect(await restoreWith(status, body)).toEqual({
        cleared: [],
        kept: true,
        state: { reason: 'network_unavailable', status: 'offline' },
      })
    // An untrusted origin is the server's configuration, not the session's state.
    expect(
      await restoreWith(401, {
        error: 'Desktop session is unavailable',
        reason: 'untrusted_origin',
      })
    ).toMatchObject({ cleared: [], kept: true })
  })

  test('clears the session only when Adea refuses it for good, and says why', async () => {
    for (const reason of ['revoked', 'expired', 'unknown', 'superseded', 'invalid'] as const)
      expect(await restoreWith(401, { error: 'Desktop session is unavailable', reason })).toEqual({
        cleared: [reason],
        kept: false,
        state: { ended: reason, status: 'unauthenticated' },
      })
    // A server from before refusal reasons: its exact refusal still counts.
    expect(await restoreWith(401, { error: 'Desktop session is unavailable' })).toEqual({
      cleared: ['refused'],
      kept: false,
      state: { ended: 'refused', status: 'unauthenticated' },
    })
  })

  test('keeps the saved sign-in, offline, when the vault fails to load', async () => {
    let cleared = false
    const vault: DesktopSessionVault = {
      clear: async () => {
        cleared = true
      },
      load: async () => {
        throw new Error('malformed protected session')
      },
      save: async () => {},
    }
    const broker: DesktopSessionBroker = {
      exchange: async () => {
        throw new Error('not used')
      },
      logout: async () => {},
      refresh: async (session) => session,
      revoke: async () => {},
    }

    const manager = createDesktopSessionManager({ broker, vault })
    await expect(manager.restore()).resolves.toEqual({
      reason: 'vault_unavailable',
      status: 'offline',
    })
    expect(cleared).toBe(false)
  })

  test('keeps the saved sign-in, offline, when the protected session vault does not answer', async () => {
    let cleared = false
    const vault: DesktopSessionVault = {
      clear: async () => {
        cleared = true
      },
      load: () => new Promise<null>(() => undefined),
      save: async () => {},
    }
    const broker: DesktopSessionBroker = {
      exchange: async () => {
        throw new Error('not used')
      },
      logout: async () => {},
      refresh: async (session) => session,
      revoke: async () => {},
    }

    const manager = createDesktopSessionManager({ broker, vault, vaultLoadTimeoutMs: 5 })
    await expect(manager.restore()).resolves.toEqual({
      reason: 'vault_unavailable',
      status: 'offline',
    })
    expect(cleared).toBe(false)
  })

  test('does not preserve malformed vault data as an offline session', async () => {
    let cleared = false
    let persisted: DesktopSession = {
      credential: 'opaque-user-session-credential-0000001',
      expiresAt: 'not-a-date-1234567890',
      sessionId,
    }
    const vault: DesktopSessionVault = {
      clear: async () => {
        cleared = true
      },
      load: async () => persisted,
      save: async () => {},
    }
    const broker: DesktopSessionBroker = {
      exchange: async () => {
        throw new Error('not used')
      },
      logout: async () => {},
      refresh: async () => {
        throw new TypeError('network unavailable')
      },
      revoke: async () => {},
    }

    const manager = createDesktopSessionManager({ broker, vault })
    await expect(manager.restore()).resolves.toEqual({
      ended: 'stored_invalid',
      status: 'unauthenticated',
    })
    expect(cleared).toBe(true)

    cleared = false
    persisted = { ...persisted, expiresAt: '2030-01-01T00:00:00.000Z', sessionId: 'invalid-id' }
    const nextManager = createDesktopSessionManager({ broker, vault })
    await expect(nextManager.restore()).resolves.toEqual({
      ended: 'stored_invalid',
      status: 'unauthenticated',
    })
    expect(cleared).toBe(true)
  })

  test('serializes startup restore before a newly completed sign-in', async () => {
    let releaseRefresh: (() => void) | undefined
    let markRefreshStarted: (() => void) | undefined
    const refreshStarted = new Promise<void>((resolve) => {
      markRefreshStarted = resolve
    })
    let stored: DesktopSession | null = {
      credential: 'opaque-old-session-credential-00000001',
      expiresAt: '2030-01-01T00:00:00.000Z',
      sessionId,
    }
    const refreshedOld = { ...stored, credential: 'opaque-old-session-credential-00000002' }
    const signedIn = {
      credential: 'opaque-new-session-credential-00000001',
      expiresAt: '2030-01-01T00:00:00.000Z',
      sessionId: '028fc7c8-4a45-7e7c-9b92-3e5eafca4ed2',
    }
    const vault: DesktopSessionVault = {
      clear: async () => {
        stored = null
      },
      load: async () => stored,
      save: async (session) => {
        stored = session
      },
    }
    const broker: DesktopSessionBroker = {
      exchange: async () => signedIn,
      logout: async () => {},
      refresh: async () => {
        await new Promise<void>((resolve) => {
          releaseRefresh = resolve
          markRefreshStarted?.()
        })
        return refreshedOld
      },
      revoke: async () => {},
    }
    const manager = createDesktopSessionManager({ broker, vault })

    const restoring = manager.restore()
    await refreshStarted
    const signingIn = manager.completeSignIn({
      code: 'one-time-code',
      codeVerifier: 'v'.repeat(64),
      nonce: 'n'.repeat(32),
      redirectUri: 'adea://auth/callback',
    })
    releaseRefresh?.()
    await Promise.all([restoring, signingIn])

    expect(stored).toEqual(signedIn)
  })

  test('sign-out clears only the user session boundary', async () => {
    let stored: DesktopSession | null = {
      credential: 'opaque-user-session-credential-0000001',
      expiresAt: '2030-01-01T00:00:00.000Z',
      sessionId,
    }
    const deviceCredential = 'paired-runtime-node-credential'
    const vault: DesktopSessionVault = {
      clear: async () => {
        stored = null
      },
      load: async () => stored,
      save: async (session) => {
        stored = session
      },
    }
    const broker: DesktopSessionBroker = {
      exchange: async () => {
        throw new Error('not used')
      },
      logout: async () => {},
      refresh: async (session) => session,
      revoke: async () => {},
    }

    const manager = createDesktopSessionManager({ broker, vault })
    await manager.signOut()

    expect(stored).toBeNull()
    expect(deviceCredential).toBe('paired-runtime-node-credential')
  })

  test('clears the local user session when remote logout fails', async () => {
    let stored: DesktopSession | null = {
      credential: 'opaque-user-session-credential-0000001',
      expiresAt: '2030-01-01T00:00:00.000Z',
      sessionId,
    }
    const vault: DesktopSessionVault = {
      clear: async () => {
        stored = null
      },
      load: async () => stored,
      save: async (session) => {
        stored = session
      },
    }
    const broker: DesktopSessionBroker = {
      exchange: async () => {
        throw new Error('not used')
      },
      logout: async () => {
        throw new TypeError('network unavailable')
      },
      refresh: async (session) => session,
      revoke: async () => {},
    }

    const manager = createDesktopSessionManager({ broker, vault })
    await expect(manager.signOut()).rejects.toThrow('network unavailable')
    expect(stored).toBeNull()
  })

  test('signs out here when Adea never answers the logout', async () => {
    let stored: DesktopSession | null = {
      credential: 'opaque-user-session-credential-0000001',
      expiresAt: '2030-01-01T00:00:00.000Z',
      sessionId,
    }
    const manager = createDesktopSessionManager({
      broker: {
        exchange: async () => {
          throw new Error('not used')
        },
        logout: () => new Promise(() => undefined),
        refresh: async (session) => session,
        revoke: async () => {},
      },
      vault: {
        clear: async () => {
          stored = null
        },
        load: async () => stored,
        save: async () => {},
      },
      logoutTimeoutMs: 5,
    })
    await manager.signOut()
    expect(stored).toBeNull()
  })

  test("ends the window's own session with Adea when the vault cannot be read", async () => {
    const ended: unknown[] = []
    const held = {
      credential: 'opaque-user-session-credential-0000001',
      expiresAt: '2030-01-01T00:00:00.000Z',
      sessionId,
    }
    const manager = createDesktopSessionManager({
      broker: {
        exchange: async () => {
          throw new Error('not used')
        },
        logout: async (session) => {
          ended.push(session)
        },
        refresh: async (session) => session,
        revoke: async () => undefined,
      },
      vault: {
        clear: async () => undefined,
        load: async () => {
          throw new Error('vault unavailable')
        },
        save: async () => undefined,
      },
    })
    await manager.signOut(held).catch(() => undefined)
    expect(ended).toEqual([held])
  })

  test('attempts to clear the local user session when vault loading fails', async () => {
    let cleared = false
    const manager = createDesktopSessionManager({
      broker: {
        exchange: async () => {
          throw new Error('not used')
        },
        logout: async () => {
          throw new Error('not used')
        },
        refresh: async (session) => session,
        revoke: async () => {
          throw new Error('not used')
        },
      },
      vault: {
        clear: async () => {
          cleared = true
        },
        load: async () => {
          throw new Error('vault unavailable')
        },
        save: async () => {},
      },
    })

    await expect(manager.signOut()).rejects.toThrow('vault unavailable')
    expect(cleared).toBe(true)
  })
})

describe('desktop authorization denial consumption', () => {
  test('clears only a verified matching attempt and never exchanges a denial', async () => {
    const attempt = await createDesktopAuthorizationAttempt({ now: 1000 })
    let stored: typeof attempt | null = attempt
    let clears = 0
    const manager = createDesktopAuthorizationManager({
      vault: {
        load: async () => stored,
        save: async (value) => {
          stored = value
        },
        clear: async () => {
          clears++
          stored = null
        },
      },
    })
    const callback = `adea://auth/callback?error=early_access&nonce=${attempt.nonce}&state=${attempt.state}`
    await expect(
      manager.consume(callback.replace(attempt.state, 'wrong-state'), 2000)
    ).rejects.toThrow('state mismatch')
    expect(clears).toBe(0)
    expect(attempt.used).toBe(false)
    await expect(manager.consume(callback, 2000)).rejects.toThrow(
      'Desktop authorization denied: early_access'
    )
    expect(clears).toBe(1)
    expect(stored).toBeNull()
    expect(attempt.used).toBe(true)
    await expect(manager.consume(callback, 2000)).rejects.toThrow('unavailable')
  })
})

test('a pending denial cannot clear a newer authorization attempt', async () => {
  const attemptA = await createDesktopAuthorizationAttempt({ now: 1000 })
  const attemptB = await createDesktopAuthorizationAttempt({ now: 1000 })
  let stored: typeof attemptA | null = attemptA
  let releaseLoad!: () => void
  let enteredLoad!: () => void
  const loading = new Promise<void>((resolve) => {
    enteredLoad = resolve
  })
  const release = new Promise<void>((resolve) => {
    releaseLoad = resolve
  })
  const manager = createDesktopAuthorizationManager({
    createAttempt: async () => attemptB,
    vault: {
      load: async () => {
        const snapshot = stored
        enteredLoad()
        await release
        return snapshot
      },
      save: async (attempt) => {
        stored = attempt
      },
      clear: async () => {
        stored = null
      },
    },
  })
  const callback = `adea://auth/callback?error=early_access&nonce=${attemptA.nonce}&state=${attemptA.state}`
  const denial = manager.consume(callback, 2000).catch((error: Error) => error)
  await loading
  const nextAttempt = manager.begin()
  releaseLoad()
  expect((await denial) instanceof Error).toBe(true)
  expect(await nextAttempt).toBe(attemptB)
  expect(stored).toBe(attemptB)
})

function vaultHolding(initial: DesktopSession | null) {
  const state = { stored: initial }
  const vault: DesktopSessionVault = {
    clear: async () => {
      state.stored = null
    },
    load: async () => state.stored,
    save: async (session) => {
      state.stored = session
    },
  }
  return { state, vault }
}

describe('forgetting an ended desktop session', () => {
  const ended: DesktopSession = {
    credential: 'opaque-user-session-credential-0000001',
    expiresAt: '2030-01-01T00:00:00.000Z',
    sessionId,
  }
  const replacement: DesktopSession = {
    credential: 'opaque-user-session-credential-0000002',
    expiresAt: '2030-01-01T00:00:00.000Z',
    sessionId: '018fc7c8-4a45-7e7c-9b92-3e5eafca4ed2',
  }
  const broker: DesktopSessionBroker = {
    exchange: async () => replacement,
    logout: async () => {
      throw new Error('an ended session sends no logout')
    },
    refresh: async (session) => session,
    revoke: async () => {
      throw new Error('not used')
    },
  }

  test('clears the vault while it still holds the ended session', async () => {
    const { state, vault } = vaultHolding(ended)
    const manager = createDesktopSessionManager({ broker, vault })
    expect(await manager.forgetEndedSession(sessionId)).toBe(true)
    expect(state.stored).toBeNull()
  })

  test('never clears a replacement account that signed in after the check began', async () => {
    const { state, vault } = vaultHolding(ended)
    const manager = createDesktopSessionManager({ broker, vault })
    // Account B completes sign-in while the check for account A is still in flight.
    const signIn = manager.completeSignIn({
      code: 'one-time-code',
      codeVerifier: 'verifier',
      nonce: 'nonce',
      redirectUri: 'adea://auth/callback',
    } as never)
    const forget = manager.forgetEndedSession(sessionId)
    await signIn
    expect(await forget).toBe(false)
    expect(state.stored).toEqual(replacement)
  })
})
