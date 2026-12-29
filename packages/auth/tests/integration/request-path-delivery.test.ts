import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { getMigrations } from 'better-auth/db/migration'
import { Pool } from 'pg'

import {
  createAuthServerAdapter,
  createBetterAuthService,
  handleAuthRequest,
} from '../../src/server'
import { createRecordingAuthDelivery, type RecordedAuthDelivery } from '../../src/delivery'
import { createServerAuthDelivery } from '../../src/delivery-server'
import {
  applicationResponse,
  isTransportLoss,
  sendUnderPolicy,
  TransportInconclusiveError,
} from './better-auth-worker-local.ts'

// Exercises the composition functions the web route calls, against a disposable
// loopback PostgreSQL 18 schema. The recording transport is a local fixture; no
// mail provider, credential, or production configuration is involved.
const databaseUrl = process.env.AUTH_POSTGRES_TEST_URL
const origin = 'https://app.example.test'
const secret = 'request-path-delivery-integration-secret-long-enough'
const email = 'verify-me@example.test'
const password = 'first password long enough'
const nextPassword = 'second password long enough'

let admin: Pool | undefined
let schema: string | undefined
let environment: Record<string, string> = {}
// Set by the signup test and read by the verification test that follows it.
let tokenFromSignup = ''

function environmentFor(schemaName: string): Record<string, string> {
  const url = new URL(databaseUrl!)
  url.searchParams.set('options', `-c search_path=${schemaName}`)
  return {
    AUTH_BASE_URL: origin,
    AUTH_DATABASE_URL: url.toString(),
    AUTH_SECRET: secret,
    AUTH_TRUSTED_ORIGINS: origin,
  }
}

function request(
  path: string,
  init: {
    body?: unknown
    cookie?: string
    headers?: Record<string, string>
    method?: string
    origin?: string
  } = {}
) {
  const headers = new Headers({ ...init.headers, origin: init.origin ?? origin })
  if (init.body !== undefined) headers.set('content-type', 'application/json')
  if (init.cookie) headers.set('cookie', init.cookie)
  return new Request(`${origin}/api/auth/${path}`, {
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    headers,
    method: init.method ?? 'POST',
  })
}

function sessionCookie(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((value) => value.split(';')[0]!)
    .filter((value) => value.includes('session_token'))
    .join('; ')
}

async function waitForDelivery(
  sent: readonly RecordedAuthDelivery[],
  kind: RecordedAuthDelivery['kind']
): Promise<RecordedAuthDelivery> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const found = sent.findLast((entry) => entry.kind === kind)
    if (found) return found
    await Bun.sleep(20)
  }
  throw new Error(`no ${kind} message was delivered`)
}

// The local dev proxy answers a lost connection with its own error page. The captured
// envelope is reproduced here exactly: the status is 500, the body is not JSON, its
// first line is exactly that sentence, and the frame under it is the proxy's own fetch
// through the miniflare package.
const proxyEnvelope = (frame: string) => `Error: Network connection lost.\n${frame}`

const MINIFLARE_PROXY_FRAME =
  'at async Object.fetch (file:///workspace/node_modules/.bun/miniflare@5.20261001.0-alpha+0c7a352d4ac2db91/node_modules/miniflare/dist/src/workers/core/entry.worker.js:5330:22)'

const TRANSPORT_LOSS_ENVELOPE = proxyEnvelope(`    ${MINIFLARE_PROXY_FRAME}`)

describe('built-Worker acceptance transport policy', () => {
  test('classifies only the captured ProxyWorker transport envelope', () => {
    expect(isTransportLoss({ status: 500, text: TRANSPORT_LOSS_ENVELOPE })).toBe(true)
  })

  test('accepts the proxy frame across the legitimate install and version variations', () => {
    // The captured layout.
    expect(isTransportLoss({ status: 500, text: TRANSPORT_LOSS_ENVELOPE })).toBe(true)
    // A flat install: same package, same module path, another prefix.
    expect(
      isTransportLoss({
        status: 500,
        text: proxyEnvelope(
          '    at async Object.fetch (file:///opt/app/node_modules/miniflare/dist/src/workers/core/entry.worker.js:1:1)'
        ),
      })
    ).toBe(true)
    // Another pinned version and another position in the file.
    expect(
      isTransportLoss({
        status: 500,
        text: proxyEnvelope(
          '    at async Object.fetch (file:///cache/node_modules/.bun/miniflare@4.0.0/node_modules/miniflare/dist/src/workers/core/entry.worker.js:12:3)'
        ),
      })
    ).toBe(true)
  })

  test('leaves a wrong frame and prose untouched, and sends the request exactly once', async () => {
    // The same first line, but a frame that is not the proxy's own fetch.
    const wrongFunction = proxyEnvelope(
      '    at applicationFunction (file:///app/entry.worker.js:42:1)'
    )
    // The right file, but not the proxy's fetch frame.
    const notAsync = proxyEnvelope(
      '    at Object.fetch (file:///app/node_modules/miniflare/dist/src/workers/core/entry.worker.js:1:1)'
    )
    // The right package and frame, but another module.
    const wrongModule = proxyEnvelope(
      '    at async Object.fetch (file:///app/node_modules/miniflare/dist/src/workers/core/other.js:1:1)'
    )
    // Prose that merely names the file.
    const prose = proxyEnvelope(
      '    the proxy reports the failure from entry.worker.js, which is not a frame'
    )
    for (const body of [wrongFunction, notAsync, wrongModule, prose]) {
      expect(isTransportLoss({ status: 500, text: body })).toBe(false)
    }

    for (const body of [wrongFunction, notAsync, wrongModule, prose]) {
      let sends = 0
      const outcome = await sendUnderPolicy(
        async () => {
          sends += 1
          return { status: 500, text: body }
        },
        { operation: 'GET get-session', retry: 'safe' }
      )
      // The response is the route's answer to read, so it is not a transport loss: it is
      // returned untouched and the request is not sent again.
      expect(sends).toBe(1)
      expect(outcome.inconclusive).toBeUndefined()
      expect(applicationResponse(outcome).status).toBe(500)
      expect(applicationResponse(outcome).text).toBe(body)
    }
  })

  test('returns an application response untouched even when it mentions the phrase', () => {
    // A JSON error body is an application answer, whatever it says.
    expect(isTransportLoss({ status: 500, text: '{"error":"Network connection lost"}' })).toBe(
      false
    )
    expect(isTransportLoss({ status: 500, text: '{"error":"Internal Server Error"}' })).toBe(false)
    // A route error with different words is not a transport loss.
    expect(
      isTransportLoss({
        status: 500,
        text: 'Error: something else\n    at async Object.fetch (file:///w/miniflare/dist/src/workers/core/entry.worker.js:1:1)',
      })
    ).toBe(false)
    // The sentence without the proxy's own frame is not a verified envelope.
    expect(isTransportLoss({ status: 500, text: 'Error: Network connection lost.' })).toBe(false)
    // The same words without the full stop are a different string.
    expect(isTransportLoss({ status: 500, text: 'Error: Network connection lost' })).toBe(false)
    // A different status is not a transport loss.
    expect(isTransportLoss({ status: 503, text: TRANSPORT_LOSS_ENVELOPE })).toBe(false)
    expect(isTransportLoss({ status: 200, text: TRANSPORT_LOSS_ENVELOPE })).toBe(false)
    expect(isTransportLoss({ status: 500, text: '' })).toBe(false)
  })

  test('never replays a mutating operation whose response was lost after it committed', async () => {
    const state = { commits: 0, sends: 0 }
    const send = async () => {
      state.sends += 1
      state.commits += 1 // the operation committed; only its response was lost
      return { status: 500, text: TRANSPORT_LOSS_ENVELOPE }
    }
    const outcome = await sendUnderPolicy(send, {
      operation: 'POST reset-password',
      retry: 'unsafe',
    })
    // The reset is never sent again, so it cannot commit twice and the replay cannot
    // report a single-use token as consumed.
    expect(state.sends).toBe(1)
    expect(state.commits).toBe(1)
    expect(outcome.inconclusive).toBe(true)
    expect(outcome.response).toBeUndefined()
    expect(() => applicationResponse(outcome)).toThrow(TransportInconclusiveError)
  })

  test('reports an exhausted retry as transport-inconclusive, never as a response', async () => {
    let sends = 0
    const outcome = await sendUnderPolicy(
      async () => {
        sends += 1
        return { status: 500, text: TRANSPORT_LOSS_ENVELOPE }
      },
      { operation: 'GET get-session', retry: 'safe' }
    )
    expect(sends).toBe(3)
    expect(outcome.inconclusive).toBe(true)
    expect(outcome.response).toBeUndefined()
    expect(() => applicationResponse(outcome)).toThrow(TransportInconclusiveError)
  })

  test('sends a safe operation exactly within the budget and an unsafe one exactly once', async () => {
    let safeSends = 0
    const safe = await sendUnderPolicy(
      async () => {
        safeSends += 1
        return { status: 500, text: TRANSPORT_LOSS_ENVELOPE }
      },
      { operation: 'GET get-session', retry: 'safe' }
    )
    expect(safeSends).toBe(3)
    expect(safe.attempts).toBe(3)

    let unsafeSends = 0
    const unsafe = await sendUnderPolicy(
      async () => {
        unsafeSends += 1
        return { status: 500, text: TRANSPORT_LOSS_ENVELOPE }
      },
      { operation: 'POST reset-password', retry: 'unsafe' }
    )
    expect(unsafeSends).toBe(1)
    expect(unsafe.attempts).toBe(1)
  })

  test('never lets a lost connection satisfy a negative assertion', async () => {
    const outcome = await sendUnderPolicy(
      async () => ({ status: 500, text: TRANSPORT_LOSS_ENVELOPE }),
      { operation: 'POST sign-in/email', retry: 'unsafe' }
    )
    // There is no status to read: an infrastructure failure cannot be observed as the
    // route's answer, so it cannot satisfy "the old password must stop working".
    expect(outcome.response).toBeUndefined()
    expect(() => applicationResponse(outcome)).toThrow(TransportInconclusiveError)
    // The failure is sanitized: no response text, no frame, no token.
    try {
      applicationResponse(outcome)
      throw new Error('the inconclusive outcome must throw')
    } catch (error) {
      expect(error).toBeInstanceOf(TransportInconclusiveError)
      expect((error as Error).message).not.toContain('Network connection lost')
      expect((error as Error).message).not.toContain('at async Object.fetch')
    }
  })
})

describe.skipIf(!databaseUrl)('request-path authentication delivery (PostgreSQL)', () => {
  beforeAll(async () => {
    const target = new URL(databaseUrl!)
    if (!['localhost', '127.0.0.1', '::1'].includes(target.hostname)) {
      throw new Error('AUTH_POSTGRES_TEST_URL must use a loopback host and a disposable database')
    }
    schema = `auth_request_${crypto.randomUUID().replaceAll('-', '')}`
    admin = new Pool({ connectionString: databaseUrl, max: 1 })
    await admin.query(`CREATE SCHEMA "${schema}"`)
    environment = environmentFor(schema)

    // Create the Better Auth tables the same way the existing PostgreSQL test does.
    const service = createBetterAuthService(environment, createRecordingAuthDelivery().delivery)
    try {
      const options = (service.auth as unknown as { options: Parameters<typeof getMigrations>[0] })
        .options
      const migrations = await getMigrations(options)
      await migrations.runMigrations()
    } finally {
      await service.close()
    }
  }, 60_000)

  afterAll(async () => {
    if (admin && schema) await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
    await admin?.end()
    admin = undefined
  }, 30_000)

  test('verification-required signup delivers one verification message and issues no session', async () => {
    const recorder = createRecordingAuthDelivery()
    const response = await handleAuthRequest(
      'POST',
      request('sign-up/email', { body: { email, name: 'Verify Me', password } }),
      'sign-up/email',
      environment,
      { delivery: recorder.delivery }
    )
    const verification = await waitForDelivery(recorder.sent, 'verification')
    tokenFromSignup = verification.token

    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(sessionCookie(response)).toBe('')
    expect(verification.email).toBe(email)
    expect(verification.url.startsWith(`${origin}/api/auth/verify-email`)).toBe(true)
    expect(recorder.sent.filter((entry) => entry.kind === 'verification')).toHaveLength(1)

    // Unverified sign-in is refused, with no session issued.
    const blocked = await handleAuthRequest(
      'POST',
      request('sign-in/email', { body: { email, password } }),
      'sign-in/email',
      environment,
      { delivery: recorder.delivery }
    )
    expect(blocked.status).not.toBe(200)
    expect(sessionCookie(blocked)).toBe('')
  }, 60_000)

  test('verification with the delivered token signs in, and sign-in then works', async () => {
    const recorder = createRecordingAuthDelivery()
    const verification = await handleAuthRequest(
      'GET',
      request(`verify-email?token=${encodeURIComponent(tokenFromSignup)}&callbackURL=%2F`, {
        method: 'GET',
      }),
      'verify-email',
      environment,
      { delivery: recorder.delivery }
    )
    expect(verification.headers.get('cache-control')).toBe('no-store')
    expect(sessionCookie(verification)).not.toBe('')

    const signIn = await handleAuthRequest(
      'POST',
      request('sign-in/email', { body: { email, password } }),
      'sign-in/email',
      environment,
      { delivery: recorder.delivery }
    )
    expect(signIn.status).toBe(200)
    expect(sessionCookie(signIn)).not.toBe('')
  }, 60_000)

  test('password reset delivers one message, the token resets once and ends the application sign-ins, and the old password stops working', async () => {
    const recorder = createRecordingAuthDelivery()
    const ended: string[] = []
    const passwordReset = async ({ subject }: { subject: string }) => {
      ended.push(subject)
    }
    const requested = await handleAuthRequest(
      'POST',
      request('request-password-reset', { body: { email, redirectTo: `${origin}/reset` } }),
      'request-password-reset',
      environment,
      { delivery: recorder.delivery }
    )
    expect(requested.headers.get('cache-control')).toBe('no-store')
    const reset = await waitForDelivery(recorder.sent, 'password-reset')
    expect(reset.email).toBe(email)

    const applied = await handleAuthRequest(
      'POST',
      request('reset-password', { body: { newPassword: nextPassword, token: reset.token } }),
      'reset-password',
      environment,
      { delivery: recorder.delivery, passwordReset }
    )
    expect(applied.status).toBe(200)
    const account = await admin!.query(`select id from "${schema}"."user" where email = $1`, [
      email,
    ])
    expect(ended).toEqual([account.rows[0].id])

    const replay = await handleAuthRequest(
      'POST',
      request('reset-password', {
        body: { newPassword: 'third password long enough', token: reset.token },
      }),
      'reset-password',
      environment,
      { delivery: recorder.delivery, passwordReset }
    )
    expect(replay.status).not.toBe(200)
    expect(ended).toHaveLength(1)

    const stale = await handleAuthRequest(
      'POST',
      request('sign-in/email', { body: { email, password } }),
      'sign-in/email',
      environment,
      { delivery: recorder.delivery }
    )
    expect(stale.status).not.toBe(200)
  }, 60_000)

  test('an expired reset token is refused and leaves the password unchanged', async () => {
    const recorder = createRecordingAuthDelivery()
    await handleAuthRequest(
      'POST',
      request('request-password-reset', { body: { email, redirectTo: `${origin}/reset` } }),
      'request-password-reset',
      environment,
      { delivery: recorder.delivery }
    )
    const reset = await waitForDelivery(recorder.sent, 'password-reset')
    await admin!.query(
      `UPDATE "${schema}"."verification" SET "expiresAt" = now() - interval '1 minute' WHERE identifier LIKE $1`,
      [`%${reset.token}%`]
    )

    const expired = await handleAuthRequest(
      'POST',
      request('reset-password', {
        body: { newPassword: 'expired attempt password', token: reset.token },
      }),
      'reset-password',
      environment,
      { delivery: recorder.delivery }
    )
    expect(expired.status).not.toBe(200)
    expect(sessionCookie(expired)).toBe('')

    const current = await handleAuthRequest(
      'POST',
      request('sign-in/email', { body: { email, password: nextPassword } }),
      'sign-in/email',
      environment,
      { delivery: recorder.delivery }
    )
    expect(current.status).toBe(200)
  }, 60_000)

  test('the emailed reset link lands on the web reset page with its token, and only that page can use it', async () => {
    const recorder = createRecordingAuthDelivery()
    const landing = `${origin}/auth/reset-password?returnTo=%2Fworkspaces%2Fw1`
    await handleAuthRequest(
      'POST',
      request('request-password-reset', { body: { email, redirectTo: landing } }),
      'request-password-reset',
      environment,
      { delivery: recorder.delivery }
    )
    const reset = await waitForDelivery(recorder.sent, 'password-reset')

    // The link in the email is the auth callback on this origin; it carries no password.
    const emailed = new URL(reset.url)
    expect(emailed.origin).toBe(origin)
    expect(emailed.pathname).toBe(`/api/auth/reset-password/${reset.token}`)
    expect(emailed.searchParams.get('callbackURL')).toBe(landing)

    // Opening it redirects to the web page with the token, keeping returnTo.
    const opened = await handleAuthRequest(
      'GET',
      new Request(emailed.href, { method: 'GET' }),
      `reset-password/${reset.token}`,
      environment,
      { delivery: recorder.delivery }
    )
    expect([302, 303, 307]).toContain(opened.status)
    const page = new URL(opened.headers.get('location')!)
    expect(`${page.origin}${page.pathname}`).toBe(`${origin}/auth/reset-password`)
    expect(page.searchParams.get('token')).toBe(reset.token)
    expect(page.searchParams.get('returnTo')).toBe('/workspaces/w1')

    // A tampered token lands on the same page with the error the page explains.
    const tampered = await handleAuthRequest(
      'GET',
      new Request(
        `${origin}/api/auth/reset-password/not-a-token?callbackURL=${encodeURIComponent(landing)}`
      ),
      'reset-password/not-a-token',
      environment,
      { delivery: recorder.delivery }
    )
    const refusedPage = new URL(tampered.headers.get('location')!)
    expect(refusedPage.pathname).toBe('/auth/reset-password')
    expect(refusedPage.searchParams.get('error')).toBe('INVALID_TOKEN')
    expect(refusedPage.searchParams.get('token')).toBeNull()

    // The page posts the token; the new password works and the old one stops.
    const applied = await handleAuthRequest(
      'POST',
      request('reset-password', {
        body: { newPassword: 'third password long enough', token: page.searchParams.get('token') },
      }),
      'reset-password',
      environment,
      { delivery: recorder.delivery }
    )
    expect(applied.status).toBe(200)
    const signIn = await handleAuthRequest(
      'POST',
      request('sign-in/email', { body: { email, password: 'third password long enough' } }),
      'sign-in/email',
      environment,
      { delivery: recorder.delivery }
    )
    expect(signIn.status).toBe(200)
    const old = await handleAuthRequest(
      'POST',
      request('sign-in/email', { body: { email, password: nextPassword } }),
      'sign-in/email',
      environment,
      { delivery: recorder.delivery }
    )
    expect(old.status).not.toBe(200)
  }, 60_000)

  test('a reset link that would land on another origin is refused and nothing is sent', async () => {
    const recorder = createRecordingAuthDelivery()
    const refused = await handleAuthRequest(
      'POST',
      request('request-password-reset', {
        body: { email, redirectTo: 'https://attacker.example.test/auth/reset-password' },
      }),
      'request-password-reset',
      environment,
      { delivery: recorder.delivery }
    )
    expect(refused.status).toBe(403)
    await Bun.sleep(100)
    expect(recorder.sent.filter((entry) => entry.kind === 'password-reset')).toHaveLength(0)
  }, 60_000)

  test('without an injected transport the request path fails closed and issues no session', async () => {
    const response = await handleAuthRequest(
      'POST',
      request('request-password-reset', { body: { email, redirectTo: `${origin}/reset` } }),
      'request-password-reset',
      environment
    )
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(sessionCookie(response)).toBe('')
    // Better Auth swallows the background send's rejection; the request path sees it
    // and answers with the retryable delivery failure instead of a false success.
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({
      code: 'EMAIL_DELIVERY_FAILED',
      message: 'The email could not be sent. Try again in a few minutes.',
    })
  }, 60_000)

  test('a provider rejection (401) on reset or verification surfaces as a retryable 503 (#247)', async () => {
    let attempts = 0
    const delivery = createServerAuthDelivery({
      baseUrl: origin,
      transport: {
        async send() {
          attempts += 1
          // What the Resend transport throws after a 401 from a revoked key.
          throw new Error('Authentication email delivery failed')
        },
      },
    })
    const unverified = 'unverified-delivery@example.test'
    const signup = await handleAuthRequest(
      'POST',
      request('sign-up/email', { body: { email: unverified, name: 'No Mail', password } }),
      'sign-up/email',
      environment,
      { delivery }
    )
    // The account outcome of sign-up stands; the person asks again from the form. The 503 mapping
    // is only for the send-only endpoints, so sign-up carries no retry hint.
    expect(signup.status).toBe(200)
    expect(signup.headers.get('retry-after')).toBeNull()

    for (const [path, body] of [
      ['request-password-reset', { email: unverified, redirectTo: `${origin}/reset` }],
      ['send-verification-email', { email: unverified, callbackURL: '/' }],
    ] as const) {
      const response = await handleAuthRequest('POST', request(path, { body }), path, environment, {
        delivery,
      })
      expect(response.status).toBe(503)
      expect(response.headers.get('retry-after')).toBe('60')
      expect(response.headers.get('cache-control')).toBe('no-store')
      expect(response.headers.get('expires')).toBe('0')
      expect(response.headers.get('pragma')).toBe('no-cache')
      // The exact body: no provider detail and no address is echoed back.
      const payload = await response.json()
      expect(payload).toEqual({
        code: 'EMAIL_DELIVERY_FAILED',
        message: 'The email could not be sent. Try again in a few minutes.',
      })
      expect(JSON.stringify(payload)).not.toContain(unverified)
    }
    expect(attempts).toBe(3)

    // An address with no account never reaches the transport and keeps the generic answer.
    const unknown = await handleAuthRequest(
      'POST',
      request('request-password-reset', {
        body: { email: 'nobody-here@example.test', redirectTo: `${origin}/reset` },
      }),
      'request-password-reset',
      environment,
      { delivery }
    )
    expect(unknown.status).toBe(200)
    expect(attempts).toBe(3)
  }, 60_000)

  test('a failed send is attempted once per request, and a repeated request is one new send', async () => {
    const sends: string[] = []
    let failing = false
    const delivery = createServerAuthDelivery({
      baseUrl: origin,
      transport: {
        async send(_kind, message) {
          sends.push(message.email)
          if (failing) throw new Error('Authentication email delivery failed')
        },
      },
    })
    const address = 'duplicate-delivery@example.test'
    const sendOnce = () =>
      handleAuthRequest(
        'POST',
        request('send-verification-email', { body: { email: address, callbackURL: '/' } }),
        'send-verification-email',
        environment,
        { delivery }
      )

    // An unverified account exists first: sign-up sends its own verification message.
    const signup = await handleAuthRequest(
      'POST',
      request('sign-up/email', { body: { email: address, name: 'Duplicate', password } }),
      'sign-up/email',
      environment,
      { delivery }
    )
    expect(signup.status).toBe(200)
    const baseline = sends.length

    // One request, one transport call: the failure is answered (503), never retried in place.
    failing = true
    const failed = await sendOnce()
    expect(failed.status).toBe(503)
    expect(sends.length - baseline).toBe(1)

    // A repeated request is a new request: exactly one more send, not a replay of the first.
    failing = false
    const repeated = await sendOnce()
    expect(repeated.status).toBe(200)
    expect(sends.length - baseline).toBe(2)
    expect(sends.slice(baseline)).toEqual([address, address])
  }, 60_000)

  test('a sign-up with a taken address answers like a new one and only mails its owner', async () => {
    const recorder = createRecordingAuthDelivery()
    const signUp = async (address: string, chosen: string) => {
      const response = await handleAuthRequest(
        'POST',
        request('sign-up/email', { body: { email: address, name: 'Taken', password: chosen } }),
        'sign-up/email',
        environment,
        { delivery: recorder.delivery }
      )
      const body = (await response.json()) as { user: Record<string, unknown> }
      const { createdAt: _created, id: _id, updatedAt: _updated, ...user } = body.user
      return { ...body, cookie: sessionCookie(response), status: response.status, user }
    }

    const first = await signUp('taken-address@example.test', password)
    const again = await signUp('taken-address@example.test', nextPassword)
    expect(first.status).toBe(200)
    expect(again).toEqual(first)
    expect(recorder.sent.map((entry) => entry.kind)).toEqual(['verification', 'existing-account'])

    // The sign-up did not replace the password: this one belongs to nobody.
    const signIn = await handleAuthRequest(
      'POST',
      request('sign-in/email', {
        body: { email: 'taken-address@example.test', password: nextPassword },
      }),
      'sign-in/email',
      environment,
      { delivery: recorder.delivery }
    )
    expect(signIn.status).toBe(401)
  }, 60_000)

  test('a hostile origin is refused before the handler and the response is still no-store', async () => {
    const recorder = createRecordingAuthDelivery()
    const response = await handleAuthRequest(
      'POST',
      request('request-password-reset', {
        body: { email, redirectTo: `${origin}/reset` },
        origin: 'https://evil.example.test',
      }),
      'request-password-reset',
      environment,
      { delivery: recorder.delivery }
    )
    expect(response.status).toBe(403)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(recorder.sent).toEqual([])
  }, 30_000)

  test('limits sign-in attempts and reset emails by the address the host reports, whatever else the caller sends', async () => {
    const recorder = createRecordingAuthDelivery()
    let attempts = 0
    const attempt = async (path: string, body: unknown, address: string) => {
      attempts += 1
      const response = await handleAuthRequest(
        'POST',
        request(path, {
          body,
          headers: { 'cf-connecting-ip': address, 'x-forwarded-for': `198.51.100.${attempts}` },
        }),
        path,
        environment,
        { clientAddressHeader: 'cf-connecting-ip', delivery: recorder.delivery }
      )
      return response.status
    }
    const signIn = (address: string) =>
      attempt('sign-in/email', { email, password: 'not the password at all' }, address)
    const reset = (address: string) =>
      attempt('request-password-reset', { email, redirectTo: `${origin}/reset` }, address)

    for (let count = 0; count < 3; count += 1) expect(await signIn('203.0.113.7')).toBe(401)
    expect(await signIn('203.0.113.7')).toBe(429)
    // Another caller is not held back by the first one.
    expect(await signIn('203.0.113.8')).toBe(401)

    for (let count = 0; count < 3; count += 1) expect(await reset('203.0.113.7')).toBe(200)
    expect(await reset('203.0.113.7')).toBe(429)
    expect(recorder.sent.length).toBeLessThanOrEqual(3)

    // The address is used for the limit and is not stored with the session.
    const current = { email, password: 'third password long enough' }
    expect(await attempt('sign-in/email', current, '203.0.113.9')).toBe(200)
    const stored = await admin!.query(
      `select "ipAddress" from "${schema}"."session" order by "createdAt" desc limit 1`
    )
    expect(stored.rows[0].ipAddress).toBe('')
  }, 60_000)

  test('the adapter composition registers exactly one request-owned cleanup that closes its connection', async () => {
    const cleanups: Array<() => Promise<void>> = []
    createAuthServerAdapter(
      () => ({
        getCookies: () => '',
        getHeader: () => null,
        getOrigin: () => origin,
        setCookie: () => undefined,
      }),
      environment,
      {
        delivery: createRecordingAuthDelivery().delivery,
        registerCleanup: (close) => cleanups.push(close),
      }
    )
    expect(cleanups).toHaveLength(1)
    await cleanups[0]!()
  }, 30_000)
})
