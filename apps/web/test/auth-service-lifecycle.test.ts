// The request's auth service is built once per request and closed with the scope, like the
// application database (adea#292 shape). A gated page view used to build one for the entry gate
// and another for the route, so the pooler connection and the `betterAuth()` router were rebuilt
// before the session row was read.
import { afterEach, describe, expect, mock, test } from 'bun:test'

mock.module('server-only', () => ({}))

type SessionEnded = (sessionId: string) => Promise<void>
const built: Array<{ closes: number; sessionEnded?: SessionEnded }> = []
const removed: unknown[][] = []
const APPLICATION_DATABASE = {}
mock.module('../src/server/database', () => ({ applicationDatabase: () => APPLICATION_DATABASE }))
const actualDb = await import('@adea-ai/db')
mock.module('@adea-ai/db', () => ({
  ...actualDb,
  removeSessionPushDevices: async (...input: unknown[]) => void removed.push(input),
}))
// A stub of the auth package: the real one builds a PostgreSQL pool and a Better Auth router,
// which is what these tests are about avoiding twice.
mock.module('@adea-ai/auth/server', () => ({
  createBetterAuthService: (...sources: unknown[]) => {
    const record = { closes: 0, sessionEnded: sources[5] as SessionEnded | undefined }
    built.push(record)
    return {
      auth: { record },
      config: { baseUrl: 'http://127.0.0.1', databaseRequiresTls: false, databaseUrl: '' },
      close: async () => {
        record.closes += 1
      },
    }
  },
  createBetterAuthContextAdapter: (auth: unknown, context: unknown) => ({ auth, context }),
}))

const { requestAuthAdapter, requestAuthService } = await import('../src/server/auth-service')
const { withRequestScope } = await import('../src/server/request-scope')

const context = (id: string) => ({ id }) as never

afterEach(() => {
  built.length = 0
  removed.length = 0
})

describe('the request auth service lifecycle', () => {
  test('one service per request, shared by the entry gate and the route, closed once', async () => {
    const first = await withRequestScope(() => {
      // Two call sites, two request contexts: one service, two adapters over it.
      const gate = requestAuthAdapter(context('gate'), 'postgresql://auth')
      const route = requestAuthAdapter(context('route'), 'postgresql://auth')
      expect(requestAuthService('postgresql://auth')).toBe(requestAuthService('postgresql://auth'))
      expect(gate.auth).toBe(route.auth)
      // One construction for both call sites inside this request.
      expect(built).toHaveLength(1)
      expect(gate.context).not.toBe(route.context)
      return requestAuthService('postgresql://auth')
    })
    const second = await withRequestScope(() => requestAuthService('postgresql://auth'))
    expect(second).not.toBe(first)
    expect(built).toHaveLength(2)
    expect(built.map((record) => record.closes)).toEqual([1, 1])
  })

  test('a session that a page or API read finds expired ends its notifications', async () => {
    await withRequestScope(async () => {
      requestAuthService({}, 'postgresql://auth')
      await built[0]!.sessionEnded?.('session-1')
    })
    expect(removed).toEqual([[APPLICATION_DATABASE, 'session-1']])
  })

  test('outside a request scope each call builds its own, as before', () => {
    const first = requestAuthService('postgresql://auth')
    const second = requestAuthService('postgresql://auth')
    expect(first).not.toBe(second)
    expect(built).toHaveLength(2)
    expect(built.map((record) => record.closes)).toEqual([0, 0])
  })
})
