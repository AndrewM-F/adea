// What the /api/auth/* route hands the auth service: the header the attempt limits count by, and
// the hook that ends an account's desktop sessions when its password is reset.
import { expect, mock, test } from 'bun:test'
import { Effect } from 'effect'

import { requestDatabaseLayer } from '../src/server/effect/database'

mock.module('server-only', () => ({}))
mock.module('@tanstack/solid-router', () => ({
  createFileRoute: (path: string) => (options: unknown) => ({ path, options }),
}))

const client = { name: 'the request database' }
mock.module('../src/server/database', () => ({
  provideRequestDatabase: <A, E, R>(program: Effect.Effect<A, E, R>) =>
    Effect.provide(
      program,
      requestDatabaseLayer(() => client)
    ),
}))

const revoked: unknown[] = []
const actualDb = await import('@adea-ai/db')
mock.module('@adea-ai/db', () => ({
  ...actualDb,
  revokeDesktopSessionsForAuthIdentity: async (database: unknown, identity: unknown) => {
    revoked.push({ database, identity })
    return ['desktop-session']
  },
}))

const origin = 'https://app.example.test'
process.env.AUTH_BASE_URL = origin
type Options = Readonly<{
  clientAddressHeader?: string
  passwordReset?: (account: { subject: string }) => Promise<void>
}>
const services: Options[] = []
const actualAuth = await import('@adea-ai/auth/server')
mock.module('@adea-ai/auth/server', () => ({
  ...actualAuth,
  createBetterAuthService: (
    ...[, , , , , , passwordReset, clientAddressHeader]: Parameters<
      typeof actualAuth.createBetterAuthService
    >
  ) => {
    services.push({ clientAddressHeader, passwordReset })
    return {
      auth: { handler: async () => new Response('answered') },
      close: async () => undefined,
      config: { baseUrl: origin, trustedOrigins: [origin] },
    }
  },
}))

const { Route } = (await import('../src/start/routes/api/auth/$')) as unknown as {
  Route: {
    options: {
      server: {
        handlers: Record<
          'POST',
          (input: { params: Record<string, string>; request: Request }) => Promise<Response>
        >
      }
    }
  }
}

async function serviceFor(headers: Record<string, string>): Promise<Options> {
  services.length = 0
  const response = await Route.options.server.handlers.POST({
    params: { _splat: 'reset-password' },
    request: new Request(`${origin}/api/auth/reset-password`, {
      body: '{}',
      headers: { 'content-type': 'application/json', origin, ...headers },
      method: 'POST',
    }),
  })
  expect(await response.text()).toBe('answered')
  expect(services).toHaveLength(1)
  return services[0]!
}

test('names the header Cloudflare writes, only on a request that carries it', async () => {
  const hosted = await serviceFor({
    'cf-connecting-ip': '203.0.113.7',
    'x-forwarded-for': '198.51.100.1',
  })
  expect(hosted.clientAddressHeader).toBe('cf-connecting-ip')
  const other = await serviceFor({ 'x-forwarded-for': '198.51.100.1' })
  expect(other.clientAddressHeader).toBeUndefined()
})

test('a password reset ends the desktop sessions of that account in the request database', async () => {
  const { passwordReset } = await serviceFor({})
  expect(revoked).toEqual([])
  await passwordReset!({ subject: 'auth-user' })
  expect(revoked).toEqual([
    { database: client, identity: { provider: 'better-auth', subject: 'auth-user' } },
  ])
})
