// A request builds the Better Auth service once and shares it between call sites (the entry gate
// and the route that resolves the principal). The adapter that takes a supplied service must not
// also register its teardown: it would close the shared pooler connection out from under the
// other call site in the same request.
import { describe, expect, mock, test } from 'bun:test'

mock.module('server-only', () => ({}))

const {
  createAuthServerAdapter,
  createBetterAuthService,
  deliveryFailureResponse,
  hasSessionEnded,
  handleAuthRequest,
} = await import('../../src/server')

const environment = {
  AUTH_BASE_URL: 'http://127.0.0.1:3000',
  AUTH_SECRET: 's'.repeat(48),
  AUTH_DATABASE_URL: 'postgresql://auth:pw@127.0.0.1:1/adea',
  AUTH_TRUSTED_ORIGINS: 'http://127.0.0.1:3000',
}
const context = () => ({}) as never

describe('the auth adapter over a shared service', () => {
  test('a supplied service is used as given and its teardown stays with its owner', async () => {
    const service = createBetterAuthService(environment)
    const cleaned: Array<() => Promise<void>> = []
    try {
      const adapter = createAuthServerAdapter(context, environment, {
        service,
        registerCleanup: (close) => cleaned.push(close),
      })
      expect(adapter).toBeDefined()
      expect(cleaned).toHaveLength(0)
    } finally {
      await service.close()
    }
  })

  test('without a supplied service the caller still registers its teardown', async () => {
    const cleaned: Array<() => Promise<void>> = []
    createAuthServerAdapter(context, environment, {
      registerCleanup: (close) => cleaned.push(close),
    })
    expect(cleaned).toHaveLength(1)
    await cleaned[0]!()
  })
})

const headers = async (secret: string) => {
  const token = 't'.repeat(32)
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  )
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(token))
  const signed = `${token}.${Buffer.from(signature).toString('base64')}`
  return new Headers({ cookie: `better-auth.session_token=${encodeURIComponent(signed)}` })
}

describe('whether a session has ended', () => {
  test('a store that cannot answer has not said so; a cookie this service never signed has', async () => {
    const service = createBetterAuthService(environment)
    try {
      expect(await hasSessionEnded(service.auth, await headers(environment.AUTH_SECRET))).toBe(
        false
      )
      expect(await hasSessionEnded(service.auth, await headers('another secret'))).toBe(true)
    } finally {
      await service.close()
    }
  })
})

describe('request-owned auth responses', () => {
  test('refuses an untrusted origin without reaching the database and never caches the refusal', async () => {
    // The configured loopback port cannot serve requests; a handler that reaches it fails the test.
    const request = new Request(`${environment.AUTH_BASE_URL}/api/auth/sign-in/email`, {
      headers: { origin: 'https://foreign.example.test' },
      method: 'POST',
    })
    const response = await handleAuthRequest('POST', request, undefined, environment)
    expect(response.status).toBe(403)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('set-cookie')).toBeNull()
  })

  test('an email-only transport failure returns a sanitized retryable response', async () => {
    for (const [path, kind, status] of [
      ['/request-password-reset', 'password-reset', 200],
      ['/send-verification-email', 'verification', 500],
    ] as const) {
      const request = new Request(`${environment.AUTH_BASE_URL}/api/auth${path}`)
      const upstream = new Response('synthetic provider detail', { status })
      const response = deliveryFailureResponse(request, upstream, kind)
      expect(response?.status).toBe(503)
      expect(response?.headers.get('retry-after')).toBe('60')
      expect(response?.headers.get('cache-control')).toBe('no-store')
      const payload = await response?.json()
      expect(payload).toMatchObject({ code: 'EMAIL_DELIVERY_FAILED' })
      expect(JSON.stringify(payload)).not.toContain('synthetic provider detail')
    }
  })

  test('leaves successful delivery and definitive application responses unchanged', () => {
    const reset = new Request(`${environment.AUTH_BASE_URL}/api/auth/request-password-reset`)
    const signup = new Request(`${environment.AUTH_BASE_URL}/api/auth/sign-up/email`)
    expect(deliveryFailureResponse(reset, new Response(null, { status: 200 }), null)).toBeNull()
    expect(
      deliveryFailureResponse(reset, new Response(null, { status: 429 }), 'password-reset')
    ).toBeNull()
    expect(
      deliveryFailureResponse(signup, new Response(null, { status: 200 }), 'verification')
    ).toBeNull()
  })
})
