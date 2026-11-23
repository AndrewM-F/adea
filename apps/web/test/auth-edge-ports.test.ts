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
