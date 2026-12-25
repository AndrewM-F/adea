// A desktop API call whose session store cannot answer must not read as "no principal": the
// desktop signs out on a 401 and keeps its session through a 5xx. These tests drive a real
// workspace route with a desktop credential over an in-memory session store that can fail.
import { withNativeAuthorityPorts } from '../helpers/native-authority-ports'
import { beforeEach, describe, expect, mock, test } from 'bun:test'
import { requestDatabaseLayer } from '../../src/server/effect/database'
import { Effect } from 'effect'

const SHELL_ORIGIN = 'http://127.0.0.1:4789'
const SESSION_ID = '00000000-0000-4000-8000-000000000001'
const WORKSPACE_ID = '00000000-0000-4000-8000-0000000000aa'
const CREDENTIAL = 'c'.repeat(43)
const TEMPORARY_CREDENTIAL = `adea_tmp_${'c'.repeat(43)}`
const ACCOUNT_SESSION = {
  identity: { provider: 'better-auth', subject: 'account-1' },
  profile: { email: 'owner@example.test' },
  session: { expiresAt: new Date(Date.now() + 3_600_000).toISOString(), id: 'session-1' },
}

// Set to make the session store fail the way an unreachable database does.
let storeOutage: Error | null = null
// Account session pins: an outage of the account session read, a signed-in account, and a failed
// claim of a temporary credential. Each is reset before every test.
let accountOutage: Error | null = null
let accountSignedIn = false
let claimOutage: Error | null = null
let temporaryGuest: unknown = null

mock.module('server-only', () => ({}))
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
  '../../src/server/workspace-authorization',
  withNativeAuthorityPorts(() => ({
    authorizeWorkspace: async () => ({ allowed: true }),
  }))
)
const readAccountSession = async () => {
  if (accountOutage) throw accountOutage
  return accountSignedIn ? ACCOUNT_SESSION : null
}
mock.module('@adea-ai/auth/server', () => ({
  ...actualAuthServer,
  createBetterAuthService: () => ({ auth: {}, close: async () => {} }),
  createBetterAuthContextAdapter: () => ({
    getSession: readAccountSession,
    refreshSession: readAccountSession,
  }),
}))
mock.module(
  '../../src/server/desktop-principal',
  withNativeAuthorityPorts(() => ({
    resolveOrProvisionDesktopPrincipal: async () => ({ kind: 'user', userId: 'account-user' }),
  }))
)
// The one in-memory session store: both reads of a desktop session answer from it, and both fail
// while it is out.
const readDesktopSession = async (input: { sessionId: string }) => {
  if (storeOutage) throw storeOutage
  return input.sessionId === SESSION_ID
    ? {
        email: null,
        providerExpiresAt: Date.now() + 3_600_000,
        providerSessionId: 'provider-1',
        userId: 'user-1',
      }
    : null
}
mock.module('@adea-ai/db', () => ({
  ...actualDb,
  listTasksForUser: async () => [],
  claimTemporaryUserSession: async () => {
    if (claimOutage) throw claimOutage
    return { kind: 'user', userId: 'claimed-user' }
  },
  resolveTemporaryUserSession: async () => temporaryGuest,
  resolveDesktopSessionRecord: (_db: unknown, input: { sessionId: string }) =>
    readDesktopSession(input),
  // Workspace routes read the session and the caller's membership in one statement.
  resolveDesktopSessionWithMembershipAndScope: async (
    _db: unknown,
    input: { sessionId: string }
  ) => ({
    data: { membership: null, scope: null },
    session: await readDesktopSession(input),
  }),
}))

type Handler = (context: { request: Request; params: { workspaceId: string } }) => Promise<Response>
const tasksRoute =
  (await import('../../src/start/routes/api/v1/workspaces/$workspaceId/tasks')) as {
    Route: { options: { server: { handlers: Record<string, Handler> } } }
  }
const { WorkspacePrincipalUnavailableError } = await import('../../src/server/workspace-principal')
const { resolveWorkspacePrincipalAtEdge: resolveWorkspacePrincipal } =
  await import('../../src/server/workspace-principal-edge')

function desktopRequest(sessionId = SESSION_ID) {
  return new Request(`https://octy.ink/api/v1/workspaces/${WORKSPACE_ID}/tasks`, {
    headers: {
      authorization: `Desktop ${CREDENTIAL}`,
      origin: SHELL_ORIGIN,
      'x-adea-client': 'desktop',
      'x-adea-desktop-session': sessionId,
    },
  })
}

// The edge takes the request's database and environment; the database is mocked below the resolver.
const edgePorts = () => ({ database: {} as never, environment: process.env })

const listTasks = (request: Request) =>
  tasksRoute.Route.options.server.handlers.GET!({ request, params: { workspaceId: WORKSPACE_ID } })

beforeEach(() => {
  storeOutage = null
  accountOutage = null
  accountSignedIn = false
  claimOutage = null
  temporaryGuest = null
  delete process.env.ADEA_ALLOWED_EMAILS
  delete process.env.DESKTOP_AUTH_TRUSTED_ORIGINS
})

describe('desktop workspace calls during a session store outage', () => {
  test('a known session reads, and an unknown or refused credential is 401', async () => {
    expect((await listTasks(desktopRequest())).status).toBe(200)
    expect((await listTasks(desktopRequest('00000000-0000-4000-8000-000000000002'))).status).toBe(
      401
    )
    const untrusted = new Request(desktopRequest(), { headers: { origin: 'https://evil.example' } })
    expect(await resolveWorkspacePrincipal(untrusted, edgePorts())).toBeNull()
  })

  test('a store that cannot answer is 503, not 401, and keeps its cause out of the body', async () => {
    storeOutage = new Error('connect ECONNREFUSED 127.0.0.1:5432')
    const error = await resolveWorkspacePrincipal(desktopRequest(), edgePorts()).catch(
      (caught: unknown) => caught
    )
    expect(error).toBeInstanceOf(WorkspacePrincipalUnavailableError)
    expect((error as Error).cause).toBe(storeOutage)

    const response = await listTasks(desktopRequest())
    expect(response.status).toBe(503)
    expect(response.headers.get('access-control-allow-origin')).toBe(SHELL_ORIGIN)
    // Exact body and headers: the desktop keys its retry on these, so they are pinned as they are.
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('retry-after')).toBe('5')
    // Read across origins, so the desktop's reads can wait on it.
    expect(response.headers.get('access-control-expose-headers')).toBe('Retry-After')
    const body = await response.json()
    expect(body).toEqual({ code: 'session_unavailable', message: 'Session service is unavailable' })
    expect(JSON.stringify(body)).not.toContain('ECONNREFUSED')

    // The session survived: once the store is back the same call reads normally.
    storeOutage = null
    expect((await listTasks(desktopRequest())).status).toBe(200)
  })
})

const accountRequest = () =>
  new Request(`https://octy.ink/api/v1/workspaces/${WORKSPACE_ID}/tasks`, {
    headers: {
      authorization: `Temporary ${TEMPORARY_CREDENTIAL}`,
      cookie: 'session=account',
    },
  })

describe('account session failures inside principal resolution', () => {
  // Current behavior, pinned before the auth session port moves. The account read is wrapped in a
  // try whose catch is silent ("Account persistence is optional"), so a broken account session
  // reads as the temporary guest that presented the credential, not as a 503. A later slice
  // changes this (C5): the failure must answer 503 instead of falling through to a guest.
  test('a failing account session read falls through to the temporary guest', async () => {
    accountOutage = new Error('connect ECONNREFUSED 127.0.0.1:5432')
    temporaryGuest = { kind: 'user', userId: 'guest-user' }
    const resolution = await resolveWorkspacePrincipal(accountRequest(), edgePorts())
    expect(resolution).toMatchObject({
      clearTemporaryCredential: false,
      principal: { kind: 'user', userId: 'guest-user' },
      temporary: true,
    })
  })

  test('an account session that could not be read is 503, never a guest or a signed-out person', async () => {
    accountOutage = new actualAuthServer.AuthSessionUnavailableError()
    temporaryGuest = { kind: 'user', userId: 'guest-user' }
    const caught = await resolveWorkspacePrincipal(accountRequest(), edgePorts()).catch(
      (error: unknown) => error
    )
    expect(caught).toBeInstanceOf(WorkspacePrincipalUnavailableError)
    expect((await listTasks(accountRequest())).status).toBe(503)
  })

  test("a claim the database could not finish is 503, so the guest's credential is kept", async () => {
    accountSignedIn = true
    claimOutage = new Error('Failed query', {
      cause: Object.assign(new Error('terminating connection'), { code: '57P01' }),
    })
    const response = await listTasks(accountRequest())
    expect(response.status).toBe(503)
    expect(response.headers.getSetCookie()).toEqual([])
    claimOutage = null
    expect(await resolveWorkspacePrincipal(accountRequest(), edgePorts())).toMatchObject({
      principal: { kind: 'user', userId: 'claimed-user' },
    })
  })

  // Current behavior, pinned before the auth session port moves. A failed claim of the temporary
  // credential for a valid account is swallowed too ("must not block a valid account"), so the
  // account principal answers and the credential is cleared. A later slice changes this (C5).
  test('a failing temporary claim for a valid account is swallowed and the account principal wins', async () => {
    accountSignedIn = true
    claimOutage = new Error('connect ECONNREFUSED 127.0.0.1:5432')
    const resolution = await resolveWorkspacePrincipal(accountRequest(), edgePorts())
    expect(resolution).toMatchObject({
      clearTemporaryCredential: true,
      email: 'owner@example.test',
      principal: { kind: 'user', userId: 'account-user' },
      temporary: false,
    })
  })
})
