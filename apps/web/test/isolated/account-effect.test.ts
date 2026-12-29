// Pins the account-wide directory routes (GET /api/v1/account/*) before and after their move onto the
// Effect request boundary. The route modules are called directly. The principal, the application
// database and the @adea-ai/db directory queries are controlled by this file, so every status and
// body below is decided here. This file runs in the integration lane's own process because it
// replaces shared modules; it needs no database.
import { withNativeAuthorityPorts } from '../helpers/native-authority-ports'
import { afterEach, beforeAll, describe, expect, mock, test } from 'bun:test'
import { Effect } from 'effect'

import { requestDatabaseLayer } from '../../src/server/effect/database'

mock.module('@tanstack/solid-router', () => ({
  createFileRoute: () => (options: unknown) => ({ options }),
}))
mock.module('server-only', () => ({}))

const fixtures = {
  principal: true,
  throwPrincipal: false,
  agent: null as unknown,
  conversation: null as unknown,
  failQuery: null as null | Error,
  queryCalls: [] as string[],
}

const sentinelDatabase = { sentinel: 'account-directory-db' }

mock.module(
  '../../src/server/workspace-principal',
  withNativeAuthorityPorts(() => ({
    resolveWorkspacePrincipal: async (_request: Request) => {
      if (fixtures.throwPrincipal) throw new Error('principal store down')
      if (!fixtures.principal) return null
      return {
        clearTemporaryCredential: false,
        principal: { kind: 'user' as const, userId: 'user-one' },
        sessionRotated: false,
        temporary: false,
      }
    },
  }))
)

mock.module('../../src/server/database', () => ({
  applicationDatabase: () => sentinelDatabase,
  provideRequestDatabase: <A, E, R>(program: Effect.Effect<A, E, R>) =>
    Effect.provide(
      program,
      requestDatabaseLayer(() => sentinelDatabase)
    ),
}))

const record = (name: string) => {
  fixtures.queryCalls.push(name)
  if (fixtures.failQuery) throw fixtures.failQuery
}

mock.module('@adea-ai/db', () => ({
  accountGlance: async () => {
    record('accountGlance')
    return { needsYou: 1, working: 2 }
  },
  accountAgentDirectory: async (database: unknown) => {
    record('accountAgentDirectory')
    return {
      agents: [],
      database: database === sentinelDatabase ? 'sentinel' : 'other',
      nextCursor: null,
    }
  },
  accountConversationInbox: async () => {
    record('accountConversationInbox')
    return { conversations: [], nextCursor: null }
  },
  findAccountAgent: async (_database: unknown, _principal: unknown, id: string) => {
    record('findAccountAgent')
    const agent = fixtures.agent as { id: string } | null
    return agent && agent.id === id ? agent : null
  },
  findAccountConversation: async (_database: unknown, _principal: unknown, id: string) => {
    record('findAccountConversation')
    const conversation = fixtures.conversation as { id: string } | null
    return conversation && conversation.id === id ? conversation : null
  },
  accountWorkspaceSummaries: async () => {
    record('accountWorkspaceSummaries')
    return [{ workspaceId: 'workspace-one', unreadCount: 2 }]
  },
  // The profile routes share the account module; their pins are account-profile-effect.test.ts.
  readUserProfile: async () => ({ name: null, photo: null, updatedAt: null }),
  saveUserProfile: async () => null,
}))

type Handler = (context: { request: Request; params?: unknown }) => Promise<Response>
type Route = { options: { server: { handlers: Record<string, Handler> } } }
const routes: Record<string, Route> = {}

beforeAll(async () => {
  routes.agents = (
    (await import('../../src/start/routes/api/v1/account/agents')) as unknown as { Route: Route }
  ).Route
  routes.agent = (
    (await import('../../src/start/routes/api/v1/account/agents/$agentId')) as unknown as {
      Route: Route
    }
  ).Route
  routes.conversations = (
    (await import('../../src/start/routes/api/v1/account/conversations')) as unknown as {
      Route: Route
    }
  ).Route
  routes.conversation = (
    (await import('../../src/start/routes/api/v1/account/conversations/$conversationId')) as unknown as {
      Route: Route
    }
  ).Route
  routes.glance = (
    (await import('../../src/start/routes/api/v1/account/glance')) as unknown as { Route: Route }
  ).Route
  routes.summary = (
    (await import('../../src/start/routes/api/v1/account/summary')) as unknown as { Route: Route }
  ).Route
})

const app = 'https://app.example.test'
const desktopOrigin = 'http://127.0.0.1:4789'
const savedDesktop = process.env.DESKTOP_AUTH_TRUSTED_ORIGINS

afterEach(() => {
  fixtures.principal = true
  fixtures.throwPrincipal = false
  fixtures.agent = null
  fixtures.conversation = null
  fixtures.failQuery = null
  fixtures.queryCalls.length = 0
  if (savedDesktop === undefined) delete process.env.DESKTOP_AUTH_TRUSTED_ORIGINS
  else process.env.DESKTOP_AUTH_TRUSTED_ORIGINS = savedDesktop
})

const get = (path: string, headers: Record<string, string> = {}) =>
  new Request(`${app}${path}`, { headers })
const untrusted = { origin: 'https://attacker.example', 'x-adea-client': 'desktop' }
const unavailable = { code: 'workspace_unavailable', message: 'Workspace unavailable' }
const invalid = { code: 'invalid_request', message: 'Invalid request' }
const directoryUnavailable = {
  code: 'account_directory_unavailable',
  message: 'Directory unavailable',
}

function call(route: Route, request: Request, params?: unknown) {
  return route.options.server.handlers.GET!({ request, params })
}

describe('account agents directory route', () => {
  test('a trusted list answers 200 with the page and private no-store headers', async () => {
    const response = await call(routes.agents!, get('/api/v1/account/agents'))
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(await response.json()).toEqual({ agents: [], database: 'sentinel', nextCursor: null })
    expect(fixtures.queryCalls).toEqual(['accountAgentDirectory'])
  })

  test('an untrusted desktop caller is refused 403 before any principal is resolved', async () => {
    const response = await call(routes.agents!, get('/api/v1/account/agents', untrusted))
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual(unavailable)
    expect(fixtures.queryCalls).toEqual([])
  })

  test('a trusted desktop caller is admitted and echoed by CORS', async () => {
    const response = await call(
      routes.agents!,
      get('/api/v1/account/agents', { origin: desktopOrigin, 'x-adea-client': 'desktop' })
    )
    expect(response.status).toBe(200)
    expect(response.headers.get('access-control-allow-origin')).toBe(desktopOrigin)
  })

  test('no principal answers 401 workspace_unavailable', async () => {
    fixtures.principal = false
    const response = await call(routes.agents!, get('/api/v1/account/agents'))
    expect(response.status).toBe(401)
    expect(await response.json()).toEqual(unavailable)
    expect(fixtures.queryCalls).toEqual([])
  })

  test('an invalid query answers 400 invalid_request and never queries', async () => {
    const response = await call(routes.agents!, get('/api/v1/account/agents?q=%20%20'))
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual(invalid)
    expect(fixtures.queryCalls).toEqual([])
  })

  test('a cursor error from the query answers 400; any other query failure answers 503', async () => {
    fixtures.failQuery = new Error('account cursor invalid')
    const cursor = await call(routes.agents!, get('/api/v1/account/agents'))
    expect(cursor.status).toBe(400)
    expect(await cursor.json()).toEqual(invalid)
    fixtures.failQuery = new Error('connection reset')
    const failed = await call(routes.agents!, get('/api/v1/account/agents'))
    expect(failed.status).toBe(503)
    expect(await failed.json()).toEqual(directoryUnavailable)
  })

  test('a principal store failure is a defect that rethrows to the entry', async () => {
    fixtures.throwPrincipal = true
    await expect(call(routes.agents!, get('/api/v1/account/agents'))).rejects.toThrow(
      'principal store down'
    )
  })

  test('the OPTIONS preflight answers a trusted origin 204 and refuses an untrusted one 403', async () => {
    const preflight = routes.agents!.options.server.handlers.OPTIONS!
    const ok = await preflight({
      request: new Request(`${app}/api/v1/account/agents`, {
        method: 'OPTIONS',
        headers: { origin: desktopOrigin },
      }),
    })
    expect(ok.status).toBe(204)
    const refused = await preflight({
      request: new Request(`${app}/api/v1/account/agents`, {
        method: 'OPTIONS',
        headers: { origin: 'https://attacker.example' },
      }),
    })
    expect(refused.status).toBe(403)
  })
})

describe('account agent lookup route', () => {
  const agent = { id: '10000000-0000-4000-8000-000000000001', name: 'Scout' }

  test('a visible agent answers 200 with it', async () => {
    fixtures.agent = agent
    const response = await call(routes.agent!, get(`/api/v1/account/agents/${agent.id}`), {
      agentId: agent.id,
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(await response.json()).toEqual({ agent })
  })

  test('a missing or hidden agent answers 404 workspace_unavailable, with params as a promise too', async () => {
    const missing = await call(
      routes.agent!,
      get(`/api/v1/account/agents/${agent.id}`),
      Promise.resolve({ agentId: agent.id })
    )
    expect(missing.status).toBe(404)
    expect(await missing.json()).toEqual(unavailable)
  })

  test('a malformed id answers 400 invalid_request, an untrusted caller 403, no principal 401', async () => {
    const malformed = await call(routes.agent!, get('/api/v1/account/agents/not-a-uuid'), {
      agentId: 'not-a-uuid',
    })
    expect(malformed.status).toBe(400)
    expect(await malformed.json()).toEqual(invalid)
    const refused = await call(
      routes.agent!,
      get(`/api/v1/account/agents/${agent.id}`, untrusted),
      {
        agentId: agent.id,
      }
    )
    expect(refused.status).toBe(403)
    fixtures.principal = false
    const unauth = await call(routes.agent!, get(`/api/v1/account/agents/${agent.id}`), {
      agentId: agent.id,
    })
    expect(unauth.status).toBe(401)
    expect(fixtures.queryCalls).toEqual([])
  })

  test('a lookup failure answers 503 through the directory mapping', async () => {
    fixtures.failQuery = new Error('connection reset')
    const response = await call(routes.agent!, get(`/api/v1/account/agents/${agent.id}`), {
      agentId: agent.id,
    })
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual(directoryUnavailable)
  })
})

describe('account conversations routes', () => {
  const conversation = { id: '20000000-0000-4000-8000-000000000001', title: 'Lane' }

  test('the inbox answers 200, 400 on a bad query, 403 untrusted, 401 without a principal', async () => {
    const ok = await call(routes.conversations!, get('/api/v1/account/conversations'))
    expect(ok.status).toBe(200)
    expect(await ok.json()).toEqual({ conversations: [], nextCursor: null })
    const bad = await call(routes.conversations!, get('/api/v1/account/conversations?limit=0'))
    expect(bad.status).toBe(400)
    const refused = await call(
      routes.conversations!,
      get('/api/v1/account/conversations', untrusted)
    )
    expect(refused.status).toBe(403)
    fixtures.principal = false
    const unauth = await call(routes.conversations!, get('/api/v1/account/conversations'))
    expect(unauth.status).toBe(401)
  })

  test('a single conversation answers 200 when visible and 404 when absent', async () => {
    fixtures.conversation = conversation
    const found = await call(
      routes.conversation!,
      get(`/api/v1/account/conversations/${conversation.id}`),
      {
        conversationId: conversation.id,
      }
    )
    expect(found.status).toBe(200)
    expect(await found.json()).toEqual({ conversation })
    const absent = await call(
      routes.conversation!,
      get('/api/v1/account/conversations/30000000-0000-4000-8000-000000000009'),
      { conversationId: '30000000-0000-4000-8000-000000000009' }
    )
    expect(absent.status).toBe(404)
    expect(await absent.json()).toEqual(unavailable)
  })

  test('a malformed conversation id answers 400 and a failed lookup answers 503', async () => {
    const malformed = await call(routes.conversation!, get('/api/v1/account/conversations/bad'), {
      conversationId: 'bad',
    })
    expect(malformed.status).toBe(400)
    fixtures.failQuery = new Error('connection reset')
    const failed = await call(
      routes.conversation!,
      get(`/api/v1/account/conversations/${conversation.id}`),
      {
        conversationId: conversation.id,
      }
    )
    expect(failed.status).toBe(503)
  })
})

describe('account summary route', () => {
  test('the summary answers 200 with counts, and 403 or 401 when refused', async () => {
    const ok = await call(routes.summary!, get('/api/v1/account/summary'))
    expect(ok.status).toBe(200)
    expect(ok.headers.get('cache-control')).toBe('private, no-store')
    expect(await ok.json()).toEqual({
      workspaces: [{ workspaceId: 'workspace-one', unreadCount: 2 }],
    })
    const refused = await call(routes.summary!, get('/api/v1/account/summary', untrusted))
    expect(refused.status).toBe(403)
    fixtures.principal = false
    const unauth = await call(routes.summary!, get('/api/v1/account/summary'))
    expect(unauth.status).toBe(401)
    expect(fixtures.queryCalls).toEqual(['accountWorkspaceSummaries'])
  })
})

test('the glance answers two counts, and 401 once the sign-in ended', async () => {
  const ok = await call(routes.glance!, get('/api/v1/account/glance'))
  expect(ok.status).toBe(200)
  expect(ok.headers.get('cache-control')).toBe('private, no-store')
  expect(await ok.json()).toEqual({ needsYou: 1, working: 2 })
  fixtures.principal = false
  expect((await call(routes.glance!, get('/api/v1/account/glance'))).status).toBe(401)
  expect(fixtures.queryCalls).toEqual(['accountGlance'])
})
