import { describe, expect, test } from 'bun:test'
import { createAuthClient } from 'better-auth/client'

import { createAuthClientAdapter, type BetterAuthBrowserClient } from '../../src/client'
import { AUTH_ERROR_CODES } from '../../src/errors'

// The response shapes the pinned Better Auth 1.6.23 browser client actually
// produces. `signIn.email` / `signUp.email` resolve to the credential payload
// (`{ redirect, token, url, user }`, or `{ token: null, user }` when the
// deployment requires verification), and only `getSession` resolves to a
// session. The adapter must recover the session from `getSession`, never from
// the credential payload.
const user = {
  id: 'provider-subject-1',
  email: 'operator@example.test',
  emailVerified: true,
  name: 'Operator',
}
const session = {
  id: 'provider-session-1',
  expiresAt: new Date(Date.now() + 60 * 60 * 1000),
  token: 'provider-session-token',
  userId: user.id,
}
const credentialPayload = { redirect: false, token: session.token, url: null, user }

function fakeClient(overrides: Partial<BetterAuthBrowserClient> = {}): BetterAuthBrowserClient {
  return {
    getSession: async () => ({ data: { session, user }, error: null }),
    listSessions: async () => ({ data: [], error: null }),
    revokeSession: async () => ({ data: { status: true }, error: null }),
    sendVerificationEmail: async () => ({ data: { status: true }, error: null }),
    requestPasswordReset: async () => ({ data: { status: true }, error: null }),
    resetPassword: async () => ({ data: { status: true }, error: null }),
    deleteUser: async () => ({ data: { success: true, message: 'User deleted' }, error: null }),
    signIn: { email: async () => ({ data: credentialPayload, error: null }) },
    signUp: { email: async () => ({ data: credentialPayload, error: null }) },
    signOut: async () => ({ data: { success: true }, error: null }),
    ...overrides,
  }
}

async function capture(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
    return undefined
  } catch (error) {
    return error
  }
}

const limited = async () => ({
  data: null,
  error: { status: 429, message: 'Too many requests' },
})

const read = (getSession: BetterAuthBrowserClient['getSession']) =>
  createAuthClientAdapter(fakeClient({ getSession })).readSession()

describe('Better Auth browser client adapter', () => {
  test('sign-in normalizes the session read after the credential call', async () => {
    const result = await createAuthClientAdapter(fakeClient()).signIn({
      email: user.email,
      password: 'test password long enough',
    })
    expect(result.identity).toEqual({ provider: 'better-auth', subject: user.id })
    expect(result.session).toEqual({
      expiresAt: session.expiresAt.toISOString(),
      id: session.id,
    })
    expect(result.profile).toEqual({ displayName: user.name, email: user.email })
  })

  test('sign-in reads the freshly established session once, not the credential payload', async () => {
    let reads = 0
    const client = fakeClient({
      getSession: async () => {
        reads += 1
        return { data: { session, user }, error: null }
      },
    })
    await createAuthClientAdapter(client).signIn({
      email: user.email,
      password: 'test password long enough',
    })
    // The credential payload cannot be normalized (no session.id/expiresAt), so
    // a successful sign-in proves the adapter read the session instead.
    expect(reads).toBe(1)
  })

  test('sign-up normalizes the session read after the credential call', async () => {
    const result = await createAuthClientAdapter(fakeClient()).signUp({
      email: user.email,
      name: user.name,
      password: 'test password long enough',
    })
    expect(result.session.expiresAt).toBe(session.expiresAt.toISOString())
    expect(result.profile.email).toBe(user.email)
  })

  test('resend calls Better Auth with only the normalized email and callback URL', async () => {
    const calls: unknown[] = []
    const client = fakeClient({
      sendVerificationEmail: async (input) => {
        calls.push(input)
        return { data: { status: true }, error: null }
      },
    })

    await createAuthClientAdapter(client).resendVerificationEmail({
      email: 'operator@example.test',
      callbackURL: '/return-here',
    })

    expect(calls).toEqual([{ email: 'operator@example.test', callbackURL: '/return-here' }])
    expect(Object.keys(calls[0] as object).toSorted()).toEqual(['callbackURL', 'email'])
  })

  test('resend rejects with a sanitized provider error code', async () => {
    const client = fakeClient({
      sendVerificationEmail: async () => ({
        data: null,
        error: { code: 'TOO_MANY_REQUESTS', message: 'private provider detail' },
      }),
    })
    const failure = await capture(
      createAuthClientAdapter(client).resendVerificationEmail({
        email: 'operator@example.test',
        callbackURL: '/',
      })
    )

    expect(failure).toMatchObject({ code: 'too_many_requests' })
    expect((failure as Error).message).not.toContain('private provider detail')
  })

  test('resend normalizes a message-only HTTP 429 to the stable rate-limit code', async () => {
    const client = fakeClient({
      sendVerificationEmail: async () => ({
        data: null,
        error: { status: 429, body: { message: 'private rate-limit detail' } },
      }),
    })
    const failure = await capture(
      createAuthClientAdapter(client).resendVerificationEmail({
        email: 'operator@example.test',
        callbackURL: '/',
      })
    )

    expect(failure).toMatchObject({ code: 'over_request_rate_limit' })
    expect((failure as Error).message).not.toContain('private rate-limit detail')
  })

  test('a rate-limited sign-in keeps the rate-limit code when the answer has only a message', async () => {
    const adapter = createAuthClientAdapter(
      fakeClient({ signIn: { email: limited }, signUp: { email: limited } })
    )
    const credentials = { email: user.email, password: 'test password long enough' }
    expect(await capture(adapter.signIn(credentials))).toMatchObject({
      code: 'over_request_rate_limit',
    })
    expect(await capture(adapter.signUp({ ...credentials, name: user.name }))).toMatchObject({
      code: 'over_request_rate_limit',
    })
  })

  test('session reads, refresh, revocation and sign-out use the browser client', async () => {
    const sessionQueries: unknown[] = []
    let revokedToken: string | undefined
    let signedOut = false
    const client = fakeClient({
      getSession: async (options) => {
        sessionQueries.push(options)
        return { data: { session, user }, error: null }
      },
      listSessions: async () => ({
        data: [{ id: session.id, token: session.token }],
        error: null,
      }),
      revokeSession: async ({ token }) => {
        revokedToken = token
        return { data: { status: true }, error: null }
      },
      signOut: async () => {
        signedOut = true
        return { data: { success: true }, error: null }
      },
    })
    const adapter = createAuthClientAdapter(client)

    expect((await adapter.getSession())?.session.id).toBe(session.id)
    expect((await adapter.refreshSession())?.session.id).toBe(session.id)
    await adapter.revokeSession(session.id)
    await adapter.signOut()

    expect(sessionQueries).toEqual([undefined, { query: { disableCookieCache: true } }])
    expect(revokedToken).toBe(session.token)
    expect(signedOut).toBe(true)
  })

  test('lists where the account is signed in without any session token or address', async () => {
    const client = fakeClient({
      listSessions: async () => ({
        data: [
          {
            id: 'older',
            token: 'other-token',
            userAgent: 'Safari',
            createdAt: new Date('2026-12-01T00:00:00Z'),
            updatedAt: '2026-12-02T00:00:00.000Z',
          },
          { id: 'newer', token: 'third-token', updatedAt: new Date('2026-12-20T00:00:00Z') },
          Object.assign(
            { id: session.id, token: session.token, userAgent: 'Chrome' },
            { ipAddress: '192.0.2.4' }
          ),
        ],
        error: null,
      }),
    })
    const listed = await createAuthClientAdapter(client).listSignIns()
    expect(listed).toEqual([
      { id: session.id, current: true, userAgent: 'Chrome' },
      { id: 'newer', current: false, lastActiveAt: '2026-12-20T00:00:00.000Z' },
      {
        id: 'older',
        current: false,
        userAgent: 'Safari',
        createdAt: '2026-12-01T00:00:00.000Z',
        lastActiveAt: '2026-12-02T00:00:00.000Z',
      },
    ])
  })

  test('reading the session tells signed out from no answer', async () => {
    expect(
      (await read(async () => ({ data: { session, user }, error: null })))?.profile.email
    ).toBe(user.email)
    expect(await read(async () => ({ data: null, error: null }))).toBeNull()
    await expect(read(async () => ({ data: null, error: { status: 503 } }))).rejects.toThrow()
    await expect(read(() => Promise.reject(new TypeError('Failed to fetch')))).rejects.toThrow()
  })

  test('a successful credential call with no established session is refused', async () => {
    const client = fakeClient({ getSession: async () => ({ data: null, error: null }) })
    const failure = await capture(
      createAuthClientAdapter(client).signIn({
        email: user.email,
        password: 'test password long enough',
      })
    )
    expect(failure).toMatchObject({ code: AUTH_ERROR_CODES.sessionNotFound })
  })

  test('verification-pending signup does not adopt a pre-existing account session', async () => {
    // With requireEmailVerification, `signUp.email` returns `{ token: null,
    // user }` and establishes no session. The browser still holds another
    // account's cookie, so reading `getSession` would return that unrelated
    // account as this signup's result.
    const otherUser = { ...user, id: 'other-subject', email: 'other@example.test' }
    const otherSession = { ...session, id: 'other-session', userId: otherUser.id }
    let reads = 0
    const client = fakeClient({
      signUp: { email: async () => ({ data: { token: null, user }, error: null }) },
      getSession: async () => {
        reads += 1
        return { data: { session: otherSession, user: otherUser }, error: null }
      },
    })
    const failure = await capture(
      createAuthClientAdapter(client).signUp({
        email: user.email,
        name: user.name,
        password: 'test password long enough',
      })
    )
    expect(failure).toMatchObject({ code: AUTH_ERROR_CODES.emailNotVerified })
    expect((failure as { isCredentialRejection: boolean }).isCredentialRejection).toBe(true)
    // The pre-existing cookie must never be read, let alone returned.
    expect(reads).toBe(0)
  })

  test('a session that does not match the credential subject is refused', async () => {
    // Successful sign-in for `user`, but the cookie still resolves to a stale
    // account; the mismatched session must not be handed back.
    const staleUser = { ...user, id: 'stale-subject', email: 'stale@example.test' }
    const staleSession = { ...session, id: 'stale-session', userId: staleUser.id }
    const client = fakeClient({
      getSession: async () => ({ data: { session: staleSession, user: staleUser }, error: null }),
    })
    const failure = await capture(
      createAuthClientAdapter(client).signIn({
        email: user.email,
        password: 'test password long enough',
      })
    )
    expect(failure).toMatchObject({ code: AUTH_ERROR_CODES.sessionNotFound })
  })

  test('a rejected credential call keeps its provider code and never reads a session', async () => {
    let reads = 0
    const client = fakeClient({
      signIn: { email: async () => ({ data: null, error: { code: 'INVALID_EMAIL_OR_PASSWORD' } }) },
      getSession: async () => {
        reads += 1
        return { data: null, error: null }
      },
    })
    const failure = await capture(
      createAuthClientAdapter(client).signIn({
        email: user.email,
        password: 'not the right password',
      })
    )
    expect(failure).toMatchObject({ code: 'invalid_email_or_password' })
    expect(reads).toBe(0)
  })

  test('an unverified account surfaces no email on the normalized session', async () => {
    const client = fakeClient({
      getSession: async () => ({
        data: { session, user: { ...user, emailVerified: false } },
        error: null,
      }),
    })
    const result = await createAuthClientAdapter(client).signIn({
      email: user.email,
      password: 'test password long enough',
    })
    expect(result.profile.email).toBeUndefined()
  })

  test('normalizes a sign-in through the real browser client', async () => {
    // Drive the pinned browser client itself (with a stubbed transport) so the
    // test proves the adapter against the shapes Better Auth actually emits,
    // not only a hand-written fake.
    const requests: string[] = []
    const client = createAuthClient({
      baseURL: 'http://localhost:8787/api/auth',
      fetchOptions: {
        customFetchImpl: async (input: RequestInfo | URL, init?: RequestInit) => {
          const href =
            typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
          const path = new URL(href).pathname
          requests.push(`${init?.method ?? 'GET'} ${path}`)
          const body = path.endsWith('/sign-in/email') ? credentialPayload : { session, user }
          return new Response(JSON.stringify(body), {
            headers: { 'content-type': 'application/json' },
            status: 200,
          })
        },
      },
    })

    const result = await createAuthClientAdapter(client).signIn({
      email: user.email,
      password: 'test password long enough',
    })
    expect(result.session).toEqual({
      expiresAt: session.expiresAt.toISOString(),
      id: session.id,
    })
    expect(result.profile.email).toBe(user.email)
    // The credential endpoint returns no session, so the adapter must have read
    // the session endpoint after it.
    expect(requests).toContain('POST /api/auth/sign-in/email')
    expect(requests).toContain('GET /api/auth/get-session')
  })

  test('the default client leaves the page to its caller after a sign-in', async () => {
    // Better Auth's redirect plugin would open `url` as soon as the answer lands, before the session
    // is read, without the fragment the caller carries through sign-in.
    const opened: string[] = []
    const location = { origin: 'http://localhost:8787' }
    Object.defineProperty(location, 'href', { set: (value: string) => opened.push(value) })
    const realFetch = globalThis.fetch
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { location } })
    globalThis.fetch = (async (input: RequestInfo | URL) =>
      Response.json(
        String(input instanceof Request ? input.url : input).endsWith('/sign-in/email')
          ? { ...credentialPayload, redirect: true, url: '/machines/pair' }
          : { session, user }
      )) as typeof fetch
    try {
      const result = await createAuthClientAdapter().signIn({
        email: user.email,
        password: 'test password long enough',
        callbackURL: '/machines/pair',
      })
      expect(result.profile.email).toBe(user.email)
      expect(opened).toEqual([])
    } finally {
      globalThis.fetch = realFetch
      Reflect.deleteProperty(globalThis, 'window')
    }
  })

  test('manual verification resend uses the pinned Better Auth browser endpoint', async () => {
    const requests: Array<{ method: string; path: string; body: unknown }> = []
    const client = createAuthClient({
      baseURL: 'http://localhost:8787/api/auth',
      fetchOptions: {
        customFetchImpl: async (input: RequestInfo | URL, init?: RequestInit) => {
          const href =
            typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
          requests.push({
            method: init?.method ?? 'GET',
            path: new URL(href).pathname,
            body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
          })
          return new Response(JSON.stringify({ status: true }), {
            headers: { 'content-type': 'application/json' },
            status: 200,
          })
        },
      },
    })

    await createAuthClientAdapter(client).resendVerificationEmail({
      email: 'operator@example.test',
      callbackURL: '/return-here',
    })

    expect(requests).toEqual([
      {
        method: 'POST',
        path: '/api/auth/send-verification-email',
        body: { email: 'operator@example.test', callbackURL: '/return-here' },
      },
    ])
  })

  test('the pinned Better Auth browser client preserves a message-only HTTP 429 for safe mapping', async () => {
    const requests: string[] = []
    const client = createAuthClient({
      baseURL: 'http://localhost:8787/api/auth',
      fetchOptions: {
        customFetchImpl: async (input: RequestInfo | URL, init?: RequestInit) => {
          const href =
            typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
          requests.push(`${init?.method ?? 'GET'} ${new URL(href).pathname}`)
          return new Response(JSON.stringify({ message: 'private rate-limit detail' }), {
            headers: { 'content-type': 'application/json' },
            status: 429,
          })
        },
      },
    })
    const failure = await capture(
      createAuthClientAdapter(client).resendVerificationEmail({
        email: 'operator@example.test',
        callbackURL: '/',
      })
    )

    expect(requests).toEqual(['POST /api/auth/send-verification-email'])
    expect(failure).toMatchObject({ code: 'over_request_rate_limit' })
    expect((failure as Error).message).not.toContain('private rate-limit detail')

    const credentials = { email: user.email, password: 'test password long enough' }
    const adapter = createAuthClientAdapter(client)
    for (const refused of [
      adapter.signIn(credentials),
      adapter.signUp({ ...credentials, name: user.name }),
      adapter.requestPasswordReset({ email: user.email, redirectTo: '/auth/reset-password' }),
    ])
      expect(await capture(refused)).toMatchObject({ code: 'over_request_rate_limit' })
  })

  test('a reset request sends only the email and the landing URL, and never reads a session', async () => {
    const calls: unknown[] = []
    let sessionReads = 0
    const client = fakeClient({
      requestPasswordReset: async (input) => {
        calls.push(input)
        return { data: { status: true }, error: null }
      },
      getSession: async () => {
        sessionReads += 1
        return { data: null, error: null }
      },
    })

    await createAuthClientAdapter(client).requestPasswordReset({
      email: 'operator@example.test',
      redirectTo: 'https://octy.test/auth/reset-password',
    })

    expect(calls).toEqual([
      { email: 'operator@example.test', redirectTo: 'https://octy.test/auth/reset-password' },
    ])
    expect(sessionReads).toBe(0)
  })

  test('setting a new password sends only the password and token; a refusal keeps only its code', async () => {
    const calls: unknown[] = []
    const accepted = fakeClient({
      resetPassword: async (input) => {
        calls.push(input)
        return { data: { status: true }, error: null }
      },
    })
    await createAuthClientAdapter(accepted).resetPassword({
      newPassword: 'next password long enough',
      token: 'reset-token-1',
    })
    expect(calls).toEqual([{ newPassword: 'next password long enough', token: 'reset-token-1' }])

    const refused = fakeClient({
      resetPassword: async () => ({
        data: null,
        error: { code: 'INVALID_TOKEN', message: 'private provider detail reset-token-1' },
      }),
    })
    const failure = await capture(
      createAuthClientAdapter(refused).resetPassword({
        newPassword: 'next password long enough',
        token: 'reset-token-1',
      })
    )
    expect(failure).toMatchObject({ code: 'invalid_token' })
    expect((failure as Error).message).not.toContain('reset-token-1')
  })

  test('deleting the account sends only the password; a refusal keeps only its code', async () => {
    const calls: unknown[] = []
    const accepted = fakeClient({
      deleteUser: async (input) => {
        calls.push(input)
        return { data: { success: true, message: 'User deleted' }, error: null }
      },
    })
    await createAuthClientAdapter(accepted).deleteAccount({ password: 'account password long' })
    expect(calls).toEqual([{ password: 'account password long' }])

    for (const [code, expected] of [
      ['OWNS_WORKSPACES', 'owns_workspaces'],
      ['PERSONAL_WORKSPACE_SHARED', 'personal_workspace_shared'],
      ['INVALID_PASSWORD', 'invalid_password'],
    ] as const) {
      const refused = fakeClient({
        deleteUser: async () => ({
          data: null,
          error: { code, message: 'private provider detail account password long' },
        }),
      })
      const failure = await capture(
        createAuthClientAdapter(refused).deleteAccount({ password: 'account password long' })
      )
      expect(failure).toMatchObject({ code: expected })
      expect((failure as Error).message).not.toContain('account password long')
    }
  })

  test('account deletion uses the pinned Better Auth browser endpoint', async () => {
    const requests: Array<{ method: string; path: string; body: unknown }> = []
    const client = createAuthClient({
      baseURL: 'http://localhost:8787/api/auth',
      fetchOptions: {
        customFetchImpl: async (input: RequestInfo | URL, init?: RequestInit) => {
          const href =
            typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
          requests.push({
            method: init?.method ?? 'GET',
            path: new URL(href).pathname,
            body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
          })
          return new Response(JSON.stringify({ success: true, message: 'User deleted' }), {
            headers: { 'content-type': 'application/json' },
            status: 200,
          })
        },
      },
    })
    await createAuthClientAdapter(client).deleteAccount({ password: 'account password long' })
    expect(requests).toEqual([
      {
        method: 'POST',
        path: '/api/auth/delete-user',
        body: { password: 'account password long' },
      },
    ])
  })

  test('password reset uses the pinned Better Auth browser endpoints', async () => {
    const requests: Array<{ method: string; path: string; body: unknown }> = []
    const client = createAuthClient({
      baseURL: 'http://localhost:8787/api/auth',
      fetchOptions: {
        customFetchImpl: async (input: RequestInfo | URL, init?: RequestInit) => {
          const href =
            typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
          requests.push({
            method: init?.method ?? 'GET',
            path: new URL(href).pathname,
            body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
          })
          return new Response(JSON.stringify({ status: true }), {
            headers: { 'content-type': 'application/json' },
            status: 200,
          })
        },
      },
    })
    const adapter = createAuthClientAdapter(client)

    await adapter.requestPasswordReset({
      email: 'operator@example.test',
      redirectTo: 'http://localhost:8787/auth/reset-password',
    })
    await adapter.resetPassword({ newPassword: 'next password long enough', token: 'tok' })

    expect(requests).toEqual([
      {
        method: 'POST',
        path: '/api/auth/request-password-reset',
        body: {
          email: 'operator@example.test',
          redirectTo: 'http://localhost:8787/auth/reset-password',
        },
      },
      {
        method: 'POST',
        path: '/api/auth/reset-password',
        body: { newPassword: 'next password long enough', token: 'tok' },
      },
    ])
  })
})
