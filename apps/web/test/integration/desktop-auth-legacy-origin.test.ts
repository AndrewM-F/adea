// Installed desktop builds bake the cloud origin in. A build shipped before the product moves to
// octy.ink keeps opening https://adea.dev/api/auth/desktop/authorize in the browser and keeps
// sending its exchange, refresh and logout calls to https://adea.dev/api/auth/desktop/*, from the
// shell's fixed loopback page origin. These tests drive the real route handlers with requests
// shaped like that old build, over in-memory stores, so the authorize redirect and the desktop
// session lane are proven on the legacy origin and not only through the URL helper.
import { withNativeAuthorityPorts } from '../helpers/native-authority-ports'
import { createHash } from 'node:crypto'

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { Effect } from 'effect'

import { requestDatabaseLayer } from '../../src/server/effect/database'

const SHELL_ORIGIN = 'http://127.0.0.1:4789'
const LEGACY_ORIGIN = 'https://adea.dev'
const CANONICAL_ORIGIN = 'https://octy.ink'

// An installed-build-shaped authorization request: every parameter the shell sends.
const VERIFIER = 'v'.repeat(64)
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url')
const STATE = 'state-value-abcdefgh'
const NONCE = 'nonce-value-abcdefgh'
const AUTHORIZATION_QUERY = new URLSearchParams({
  client: 'desktop',
  code_challenge: CHALLENGE,
  code_challenge_method: 'S256',
  nonce: NONCE,
  redirect_uri: 'adea://auth/callback',
  response_type: 'code',
  state: STATE,
}).toString()

type CodeRecord = Record<string, unknown> & { codeDigest: string }
type SessionRecord = Record<string, unknown> & {
  credentialDigest: string
  expiresAt: number
  revokedAt: number | null
  sessionId: string
  updatedAt?: number
}

const codes = new Map<string, CodeRecord>()
const sessions = new Map<string, SessionRecord>()
const calls = { consume: 0, create: 0, getSession: 0, save: 0 }
let signedIn = false
// Set to make the session store fail the way an unreachable database does.
let storeOutage: Error | null = null

mock.module('server-only', () => ({}))
// The routes are driven as plain handlers; the router itself is not under test.
mock.module('@tanstack/solid-router', () => ({
  createFileRoute: (path: string) => (options: unknown) => ({ path, options }),
}))
mock.module('@tanstack/solid-start/server', () => ({
  getRequest: () => undefined,
  setCookie: () => undefined,
}))

const actualDb = await import('@adea-ai/db')
const actualAuthServer = await import('@adea-ai/auth/server')

mock.module('../../src/server/database', () => ({
  applicationDatabase: () => ({}),
  provideRequestDatabase: <A, E, R>(program: Effect.Effect<A, E, R>) =>
    Effect.provide(
      program,
      requestDatabaseLayer(() => ({}))
    ),
}))
mock.module('../../src/server/auth-database', () => ({
  authDatabaseConnectionForRequest: () => undefined,
}))
mock.module(
  '../../src/server/desktop-principal',
  withNativeAuthorityPorts(() => ({
    resolveOrProvisionDesktopPrincipal: async () => ({ userId: 'user-1' }),
  }))
)
// Counted together: the authorize route reads the durable session (`refreshSession`).
const readAccountSession = async () => {
  calls.getSession += 1
  return signedIn
    ? {
        profile: { email: 'member@example.test' },
        session: {
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          id: 'provider-1',
        },
      }
    : null
}
mock.module('@adea-ai/auth/server', () => ({
  ...actualAuthServer,
  createAuthServerAdapter: () => ({
    getSession: readAccountSession,
    refreshSession: readAccountSession,
  }),
}))
mock.module('@adea-ai/db', () => ({
  ...actualDb,
  saveDesktopAuthorizationCode: async (_db: unknown, record: CodeRecord) => {
    calls.save += 1
    codes.set(record.codeDigest, record)
  },
  consumeDesktopAuthorizationCode: async (_db: unknown, digest: string) => {
    calls.consume += 1
    const record = codes.get(digest) ?? null
    codes.delete(digest)
    return record
  },
  createDesktopSessionRecord: async (_db: unknown, record: SessionRecord) => {
    calls.create += 1
    sessions.set(record.sessionId, record)
  },
  resolveDesktopSessionRecord: async (
    _db: unknown,
    input: { credentialDigest: string; sessionId: string }
  ) => {
    const record = sessions.get(input.sessionId)
    return record && record.credentialDigest === input.credentialDigest && !record.revokedAt
      ? record
      : null
  },
  inspectDesktopSessionRecord: async (_db: unknown, sessionId: string) => {
    if (storeOutage) throw storeOutage
    const record = sessions.get(sessionId)
    return record
      ? {
          credentialDigest: record.credentialDigest,
          expiresAt: record.expiresAt,
          revokedAt: record.revokedAt,
          updatedAt: record.updatedAt ?? 0,
        }
      : null
  },
  rotateDesktopSessionRecord: async (
    _db: unknown,
    input: {
      credentialDigest: string
      expiresAt: number
      nextCredentialDigest: string
      now: number
      sessionId: string
    }
  ) => {
    if (storeOutage) throw storeOutage
    const record = sessions.get(input.sessionId)
    if (!record || record.credentialDigest !== input.credentialDigest || record.revokedAt) {
      return null
    }
    const next = {
      ...record,
      credentialDigest: input.nextCredentialDigest,
      expiresAt: input.expiresAt,
      updatedAt: input.now,
    }
    sessions.set(input.sessionId, next)
    return next
  },
  revokeDesktopSessionRecord: async (
    _db: unknown,
    input: { credentialDigest: string; sessionId: string }
  ) => {
    if (storeOutage) throw storeOutage
    const record = sessions.get(input.sessionId)
    if (!record || record.credentialDigest !== input.credentialDigest || record.revokedAt) {
      return false
    }
    sessions.set(input.sessionId, { ...record, revokedAt: Date.now() })
    return true
  },
}))

type Handler = (context: { request: Request }) => Promise<Response>
type RouteModule = { Route: { options: { server: { handlers: Record<string, Handler> } } } }

async function handler(route: string, method: 'GET' | 'POST' | 'OPTIONS'): Promise<Handler> {
  const module = (await import(`../../src/start/routes/api/auth/desktop/${route}`)) as RouteModule
  return module.Route.options.server.handlers[method]!
}

const saved = {
  allowed: process.env.ADEA_ALLOWED_EMAILS,
  base: process.env.AUTH_BASE_URL,
  desktop: process.env.DESKTOP_AUTH_TRUSTED_ORIGINS,
  secret: process.env.AUTH_SECRET,
}

beforeAll(() => {
  delete process.env.ADEA_ALLOWED_EMAILS
  delete process.env.DESKTOP_AUTH_TRUSTED_ORIGINS
  // This legacy route fixture covers the direct refusal path without lost-response recovery.
  delete process.env.AUTH_SECRET
})
afterAll(() => {
  for (const [key, value] of [
    ['ADEA_ALLOWED_EMAILS', saved.allowed],
    ['AUTH_BASE_URL', saved.base],
    ['AUTH_SECRET', saved.secret],
    ['DESKTOP_AUTH_TRUSTED_ORIGINS', saved.desktop],
  ] as const) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})
beforeEach(() => {
  codes.clear()
  sessions.clear()
  signedIn = false
  storeOutage = null
  Object.assign(calls, { consume: 0, create: 0, getSession: 0, save: 0 })
  process.env.AUTH_BASE_URL = CANONICAL_ORIGIN
})
afterEach(() => undefined)

function authorize(origin: string) {
  return new Request(`${origin}/api/auth/desktop/authorize?${AUTHORIZATION_QUERY}`)
}

function authorizeFromDeadLink() {
  return new Request(`${authorize(CANONICAL_ORIGIN).url}&error=TOKEN_EXPIRED`)
}

function callbackFrom(location: string) {
  const fragment = new URL(location, CANONICAL_ORIGIN).hash.slice(1)
  return new URL(new URLSearchParams(fragment).get('callback') ?? '')
}

describe('desktop authorization on the legacy origin', () => {
  test('redirects a full installed-build request to the canonical origin untouched', async () => {
    const response = await (
      await handler('authorize', 'GET')
    )({ request: authorize(LEGACY_ORIGIN) })

    expect(response.status).toBe(303)
    const target = new URL(response.headers.get('location') ?? '')
    expect(target.origin).toBe(CANONICAL_ORIGIN)
    expect(target.pathname).toBe('/api/auth/desktop/authorize')
    // Every PKCE, state, nonce and callback parameter arrives exactly as the shell sent it.
    expect([...target.searchParams.entries()].toSorted()).toEqual(
      [...new URLSearchParams(AUTHORIZATION_QUERY).entries()].toSorted()
    )
    expect(target.searchParams.get('code_challenge')).toBe(CHALLENGE)
    expect(target.searchParams.get('redirect_uri')).toBe('adea://auth/callback')
    // The legacy hop issues nothing: no cookie, no code, no session, no provider lookup.
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('location')).not.toContain('code=')
    expect(calls).toEqual({ consume: 0, create: 0, getSession: 0, save: 0 })
    expect(codes.size).toBe(0)
  })

  test('validates the request before it redirects', async () => {
    const handle = await handler('authorize', 'GET')
    for (const mutate of [
      (query: URLSearchParams) => query.delete('client'),
      (query: URLSearchParams) => query.delete('response_type'),
      (query: URLSearchParams) => query.set('code_challenge', 'short'),
      (query: URLSearchParams) => query.set('redirect_uri', 'https://evil.example/callback'),
      (query: URLSearchParams) => query.set('code_challenge_method', 'plain'),
      (query: URLSearchParams) => query.set('extra', 'value'),
    ]) {
      const query = new URLSearchParams(AUTHORIZATION_QUERY)
      mutate(query)
      const response = await handle({
        request: new Request(`${LEGACY_ORIGIN}/api/auth/desktop/authorize?${query}`),
      })
      expect(response.status).toBe(400)
      expect(response.headers.get('location')).toBeNull()
    }
    expect(calls).toEqual({ consume: 0, create: 0, getSession: 0, save: 0 })
  })

  test('a verification link that expired goes back to sign-in, not to a refusal', async () => {
    // Better Auth returns a dead link to the page it was for, with the reason appended.
    const handle = await handler('authorize', 'GET')
    const signedOut = await handle({ request: authorizeFromDeadLink() })
    expect(signedOut.status).toBe(303)
    expect(signedOut.headers.get('location')).toStartWith('/auth/sign-in?returnTo=')

    // Someone who is signed in by now simply goes on to the desktop.
    signedIn = true
    const response = await handle({ request: authorizeFromDeadLink() })
    expect(callbackFrom(response.headers.get('location') ?? '').searchParams.get('state')).toBe(
      STATE
    )
  })

  test('stays put before the product moves and for the canonical origin', async () => {
    const handle = await handler('authorize', 'GET')

    process.env.AUTH_BASE_URL = LEGACY_ORIGIN
    const before = await handle({ request: authorize(LEGACY_ORIGIN) })
    expect(before.status).toBe(303)
    expect(before.headers.get('location')).toStartWith('/auth/sign-in?returnTo=')

    process.env.AUTH_BASE_URL = CANONICAL_ORIGIN
    const canonical = await handle({ request: authorize(CANONICAL_ORIGIN) })
    expect(canonical.status).toBe(303)
    expect(canonical.headers.get('location')).toStartWith('/auth/sign-in?returnTo=')

    // A host that is not a legacy origin is never redirected to the canonical one.
    const other = await handle({ request: authorize('https://evil.example') })
    expect(other.headers.get('location') ?? '').not.toContain('octy.ink')
  })
})

async function signInOnCanonicalOrigin() {
  signedIn = true
  const response = await (
    await handler('authorize', 'GET')
  )({ request: authorize(CANONICAL_ORIGIN) })
  expect(response.status).toBe(303)
  const callback = callbackFrom(response.headers.get('location') ?? '')
  expect(callback.searchParams.get('state')).toBe(STATE)
  expect(callback.searchParams.get('nonce')).toBe(NONCE)
  return callback.searchParams.get('code') ?? ''
}

function post(route: string, init: { headers?: Record<string, string>; body?: unknown }) {
  return new Request(`${LEGACY_ORIGIN}/api/auth/desktop/${route}`, {
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    headers: init.headers,
    method: 'POST',
  })
}

function exchangeRequest(code: string, headers: Record<string, string>) {
  return post('exchange', {
    body: { code, codeVerifier: VERIFIER, nonce: NONCE, redirectUri: 'adea://auth/callback' },
    headers: { 'content-type': 'application/json', ...headers },
  })
}

function sessionHeaders(session: { credential: string; sessionId: string }, origin = SHELL_ORIGIN) {
  return {
    authorization: `Desktop ${session.credential}`,
    origin,
    'x-adea-desktop-session': session.sessionId,
  }
}

function preflightRequest(origin: string) {
  return new Request(`${LEGACY_ORIGIN}/api/auth/desktop/refresh`, {
    headers: { origin },
    method: 'OPTIONS',
  })
}

describe('desktop session lane for an old build on the legacy origin', () => {
  test('exchanges, refreshes and logs out through the shell origin', async () => {
    const code = await signInOnCanonicalOrigin()

    const exchange = await (
      await handler('exchange', 'POST')
    )({ request: exchangeRequest(code, { origin: SHELL_ORIGIN }) })
    expect(exchange.status).toBe(200)
    expect(exchange.headers.get('access-control-allow-origin')).toBe(SHELL_ORIGIN)
    expect(exchange.headers.get('cache-control')).toBe('no-store')
    expect(exchange.headers.get('set-cookie')).toBeNull()
    const session = (await exchange.json()) as { credential: string; sessionId: string }

    // The one-time code cannot be exchanged twice.
    const replay = await (
      await handler('exchange', 'POST')
    )({ request: exchangeRequest(code, { origin: SHELL_ORIGIN }) })
    expect(replay.status).toBe(400)

    const refresh = await (
      await handler('refresh', 'POST')
    )({ request: post('refresh', { headers: sessionHeaders(session) }) })
    expect(refresh.status).toBe(200)
    expect(refresh.headers.get('access-control-allow-origin')).toBe(SHELL_ORIGIN)
    const rotated = (await refresh.json()) as { credential: string; sessionId: string }
    expect(rotated.credential).not.toBe(session.credential)

    // The rotated-out credential no longer works.
    const stale = await (
      await handler('refresh', 'POST')
    )({ request: post('refresh', { headers: sessionHeaders(session) }) })
    expect(stale.status).toBe(401)
    expect(await stale.json()).toEqual({
      error: 'Desktop session is unavailable',
      reason: 'superseded',
    })

    const logout = await (
      await handler('logout', 'POST')
    )({ request: post('logout', { headers: sessionHeaders(rotated) }) })
    expect(logout.status).toBe(204)
    expect(logout.headers.get('access-control-allow-origin')).toBe(SHELL_ORIGIN)

    const afterLogout = await (
      await handler('refresh', 'POST')
    )({ request: post('refresh', { headers: sessionHeaders(rotated) }) })
    expect(afterLogout.status).toBe(401)
    expect(await afterLogout.json()).toEqual({
      error: 'Desktop session is unavailable',
      reason: 'revoked',
    })
  })

  test('answers a lost refresh again for the device that names its key, and nobody else', async () => {
    process.env.AUTH_SECRET = 's'.repeat(32)
    try {
      const code = await signInOnCanonicalOrigin()
      const exchange = await (
        await handler('exchange', 'POST')
      )({ request: exchangeRequest(code, { origin: SHELL_ORIGIN }) })
      const session = (await exchange.json()) as { credential: string; sessionId: string }
      const handle = await handler('refresh', 'POST')
      const refresh = (key?: string) =>
        handle({
          request: post('refresh', {
            headers: {
              ...sessionHeaders(session),
              ...(key ? { 'x-adea-refresh-retry-key': key } : {}),
            },
          }),
        })
      const lost = await (await refresh('k'.repeat(43))).json()
      const again = await refresh('k'.repeat(43))
      expect(again.status).toBe(200)
      expect(await again.json()).toEqual(lost)
      for (const key of [undefined, 'x'.repeat(43), 'short']) {
        const refused = await refresh(key)
        expect(refused.status).toBe(401)
        expect(await refused.json()).toMatchObject({ reason: 'superseded' })
      }
    } finally {
      delete process.env.AUTH_SECRET
    }
  })

  test('refuses every origin that is not the shell page, including both web origins', async () => {
    const code = await signInOnCanonicalOrigin()
    const consumedBefore = calls.consume

    for (const origin of [LEGACY_ORIGIN, CANONICAL_ORIGIN, 'https://evil.example', 'null', '']) {
      const headers: Record<string, string> = origin ? { origin } : {}
      const exchange = await (
        await handler('exchange', 'POST')
      )({ request: exchangeRequest(code, headers) })
      expect(exchange.status).toBe(400)
      expect(exchange.headers.get('access-control-allow-origin')).toBeNull()

      const refresh = await (
        await handler('refresh', 'POST')
      )({
        request: post('refresh', {
          headers: sessionHeaders(
            { credential: 'c'.repeat(43), sessionId: crypto.randomUUID() },
            origin
          ),
        }),
      })
      expect(refresh.status).toBe(401)
      expect(refresh.headers.get('access-control-allow-origin')).toBeNull()

      const logout = await (
        await handler('logout', 'POST')
      )({
        request: post('logout', {
          headers: sessionHeaders(
            { credential: 'c'.repeat(43), sessionId: crypto.randomUUID() },
            origin
          ),
        }),
      })
      expect(logout.status).toBe(401)
    }
    // A refused origin never reaches the code store, so the code is still spendable by the shell.
    expect(calls.consume).toBe(consumedBefore)
    const exchange = await (
      await handler('exchange', 'POST')
    )({ request: exchangeRequest(code, { origin: SHELL_ORIGIN }) })
    expect(exchange.status).toBe(200)
  })

  // The desktop signs out on a 401 and keeps its session through a 5xx. A database outage used to
  // answer 401 like a refused credential, so every desktop that refreshed during it signed out.
  test('answers 503, not 401, when the session store is down', async () => {
    const code = await signInOnCanonicalOrigin()
    const exchange = await (
      await handler('exchange', 'POST')
    )({ request: exchangeRequest(code, { origin: SHELL_ORIGIN }) })
    const session = (await exchange.json()) as { credential: string; sessionId: string }

    storeOutage = new Error('connect ECONNREFUSED 127.0.0.1:5432')
    for (const route of ['refresh', 'logout', 'revoke']) {
      const response = await (
        await handler(route, 'POST')
      )({ request: post(route, { headers: sessionHeaders(session) }) })
      expect(response.status).toBe(503)
      expect(response.headers.get('access-control-allow-origin')).toBe(SHELL_ORIGIN)
      expect(JSON.stringify(await response.json())).not.toContain('ECONNREFUSED')
    }

    // The session survived the outage: once the store is back it refreshes normally.
    storeOutage = null
    const refresh = await (
      await handler('refresh', 'POST')
    )({ request: post('refresh', { headers: sessionHeaders(session) }) })
    expect(refresh.status).toBe(200)
  })

  test('answers a preflight only for the shell origin', async () => {
    const options = await handler('refresh', 'OPTIONS')

    const shell = await options({ request: preflightRequest(SHELL_ORIGIN) })
    expect(shell.status).toBe(204)
    expect(shell.headers.get('access-control-allow-origin')).toBe(SHELL_ORIGIN)

    for (const origin of [LEGACY_ORIGIN, CANONICAL_ORIGIN, 'https://evil.example']) {
      const refused = await options({ request: preflightRequest(origin) })
      expect(refused.status).toBe(403)
      expect(refused.headers.get('access-control-allow-origin')).toBeNull()
    }
  })
})
