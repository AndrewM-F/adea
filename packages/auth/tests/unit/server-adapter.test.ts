// A request builds the Better Auth service once and shares it between call sites (the entry gate
// and the route that resolves the principal). The adapter that takes a supplied service must not
// also register its teardown: it would close the shared pooler connection out from under the
// other call site in the same request.
import { describe, expect, mock, test } from 'bun:test'

mock.module('server-only', () => ({}))

const { createAuthServerAdapter, createBetterAuthService } = await import('../../src/server')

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
