import { describe, expect, mock, test } from 'bun:test'
import { Effect, Layer } from 'effect'

mock.module('server-only', () => ({}))
mock.module('@tanstack/solid-start/server', () => ({
  getRequest: () => new Request('https://adea.test/'),
  setCookie: () => undefined,
}))
const { AuthDeliveryService, authDeliveryLayer } =
  await import('../src/server/effect/auth-delivery')
const { AuthRequestContext, authRequestContextLayer } =
  await import('../src/server/effect/auth-request-context')
const { AUTH_BODY_MAX_BYTES, authRequestEffect } = await import('../src/server/effect/auth-handler')

describe('auth request bodies', () => {
  const origin = 'https://adea.test'
  const answer = async (path: string, body: BodyInit) => {
    const received: string[] = []
    let closes = 0
    const service = {
      config: { trustedOrigins: [origin] },
      auth: {
        handler: async (request: Request) => {
          received.push(await request.text())
          return Response.json({ type: request.headers.get('content-type') })
        },
      },
      close: async () => {
        closes += 1
      },
    }
    const response = await Effect.runPromise(
      authRequestEffect(
        'POST',
        new Request(`${origin}/api/auth/${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin },
          body,
        }),
        {},
        {},
        (() => service) as never
      )
    )
    expect(closes).toBe(1)
    return { received, response }
  }

  test('refuses a body over the limit without reading it to its end', async () => {
    for (const path of ['sign-in/email', 'delete-user']) {
      let sent = 0
      const upload = new ReadableStream<Uint8Array>({
        pull(controller) {
          sent += 1
          if (sent > 64) controller.close()
          else controller.enqueue(new Uint8Array(AUTH_BODY_MAX_BYTES / 4))
        },
      })
      const { received, response } = await answer(path, upload)
      expect(response.status).toBe(413)
      expect(response.headers.get('cache-control')).toBe('no-store')
      expect(received).toEqual([])
      expect(sent).toBeLessThan(10)
    }
  })

  test('hands an ordinary body to the auth service unchanged', async () => {
    const body = JSON.stringify({ email: 'zoë@adea.test', password: 'long enough' })
    for (const path of ['sign-in/email', 'delete-user']) {
      const { received, response } = await answer(path, body)
      expect(received).toEqual([body])
      expect(await response.json()).toEqual({ type: 'application/json' })
    }
  })
})

// The auth edge reads its delivery and its request context from ports, per request.
describe('auth edge ports', () => {
  test('the delivery port is the one the program provides', async () => {
    const marker = { deliver: async () => undefined }
    const read = Effect.gen(function* () {
      return yield* (yield* AuthDeliveryService).delivery
    })
    const fake = Layer.succeed(AuthDeliveryService, {
      delivery: Effect.succeed(marker as never),
    })
    expect(await Effect.runPromise(Effect.provide(read, fake))).toBe(marker as never)
  })

  test('the live delivery port answers a delivery for this request', async () => {
    const read = Effect.gen(function* () {
      return yield* (yield* AuthDeliveryService).delivery
    })
    // A configured transport needs the app origin; the live port reads it when the program runs.
    const previous = process.env.AUTH_BASE_URL
    process.env.AUTH_BASE_URL = 'https://adea.test'
    try {
      const delivery = await Effect.runPromise(Effect.provide(read, authDeliveryLayer))
      expect(delivery).toBeDefined()
    } finally {
      if (previous === undefined) delete process.env.AUTH_BASE_URL
      else process.env.AUTH_BASE_URL = previous
    }
  })

  test('the live request context port creates a context per call', async () => {
    const read = Effect.gen(function* () {
      const create = yield* (yield* AuthRequestContext).create
      return create
    })
    const first = await Effect.runPromise(Effect.provide(read, authRequestContextLayer))
    expect(first).toBeDefined()
  })
})
