// Adea #284 C1 (card 14all, step 2). The principal resolver and the workspace entry read refuse a
// caller that gives them no dependencies (503 `session_unavailable`). The marketplace routes, the
// workspace event stream, the Pi relay routes and the Sim launch used to call the resolver with no
// dependencies. Each now reaches the real resolver through the request's own ports. These tests run
// the REAL resolver, authorization and production request authority, with only the storage below
// them replaced (the request database client and the `@adea-ai/db` reads), and prove that an
// authorized request is answered, not refused with 503 `session_unavailable`.
import { withNativeAuthorityPorts } from './helpers/native-authority-ports'
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { Effect } from 'effect'

import type { AgentHqDatabase } from '@adea-ai/db'

import { requestDatabaseLayer } from '../src/server/effect/database'

mock.module('server-only', () => ({}))
mock.module('@tanstack/solid-router', () => ({
  createFileRoute: (path: string) => (options: unknown) => ({ path, options }),
  useNavigate: () => () => undefined,
  useRouter: () => ({}),
  useSearch: () => ({}),
}))

const WORKSPACE_ID = '00000000-0000-4000-8000-0000000000aa'
const CP_WORKSPACE = 'wsp_01JABCDEF0123456789ABCDEFG'
const USER = { kind: 'user' as const, userId: 'user-real' }
const CREDENTIAL = `adea_tmp_${'A'.repeat(43)}`
const INSTALLATION_ID = 'ins_0123456789abcdef0123456789'
const DIGEST = `sha256:${'a'.repeat(64)}`
const RELEASE = `release:${'b'.repeat(64)}`

const state = {
  /** `resolveTemporaryUserSession` calls, so the test shows the real resolver reached the store. */
  sessionLookups: 0,
  /** The database handles the stores were given. */
  handles: new Set<unknown>(),
  issued: [] as string[],
  scopeSeen: [] as unknown[],
}
const FAKE_DATABASE = { label: 'request-database' } as unknown as AgentHqDatabase

const actualDb = await import('@adea-ai/db')
mock.module('@adea-ai/db', () => ({
  ...actualDb,
  resolveTemporaryUserSession: async (database: unknown) => {
    state.sessionLookups += 1
    state.handles.add(database)
    return USER
  },
  findWorkspaceMembership: async (database: unknown) => {
    state.handles.add(database)
    return { role: 'owner' }
  },
  // The relay routes read the membership and the Control Plane scope in one statement (adea#292).
  findWorkspaceMembershipAndScope: async (database: unknown) => {
    state.handles.add(database)
    return { membership: { role: 'owner' }, scope: { workspaceId: CP_WORKSPACE } }
  },
  recordWorkspaceAuthorizationDecision: async () => undefined,
  controlPlaneScopeIds: async () => ({ workspaceId: CP_WORKSPACE }),
  markWorkspaceControlPlaneUsed: async () => undefined,
  workspaceEventWindow: async () => ({ earliest: null, latest: 0 }),
  listWorkspaceEventsAfter: async () => [],
  prepareWorkspaceEventsAfter: () => async () => [],
  classifyWorkspaceEventsForUser: async () => [],
  markEventDispatchesNotified: async () => undefined,
  createSimAllowlistLookup: () => () => true,
  createSimMembershipIssuerStores: () => (workspaceId: string) => ({
    issue: (code: string) => {
      state.issued.push(`${workspaceId}:${code.length > 0}`)
    },
    redeem: () => ({ ok: false as const, reason: 'unknown' as const }),
  }),
}))

// The request's client is one fake for every request here. The real resolver is exercised,
// not replaced.
const actualDatabase = await import('../src/server/database')
mock.module('../src/server/database', () => ({
  ...actualDatabase,
  provideRequestDatabase: <A, E, R>(program: Effect.Effect<A, E, R>) =>
    Effect.provide(
      program,
      requestDatabaseLayer(() => FAKE_DATABASE)
    ),
}))

// A desktop session needs the auth service; the Sim launch refuses temporary guests, so its test
// presents a desktop session whose store lookup (below the resolver) answers one user.
const actualDesktopAuth = await import('../src/server/desktop-auth')
mock.module('../src/server/desktop-auth', () => ({
  ...actualDesktopAuth,
  resolveDesktopSessionPrincipal: async () => ({ userId: USER.userId, email: 'user@example.test' }),
}))

const actualProxy = await import('../src/server/marketplace-proxy')
mock.module(
  '../src/server/marketplace-proxy',
  withNativeAuthorityPorts(() => ({
    ...actualProxy,
    proxyMarketplaceCatalog: async (
      _input: unknown,
      _inbound: unknown,
      dependencies: { resolveControlPlaneScope?: () => Promise<unknown> }
    ) => {
      state.scopeSeen.push(await dependencies.resolveControlPlaneScope?.())
      return Response.json({})
    },
    proxyMarketplaceInstallations: async (
      _input: unknown,
      _inbound: unknown,
      dependencies: { resolveControlPlaneScope?: () => Promise<unknown> }
    ) => {
      state.scopeSeen.push(await dependencies.resolveControlPlaneScope?.())
      return Response.json({ installations: [] })
    },
    proxyMarketplaceInstall: async (
      _input: unknown,
      _inbound: unknown,
      dependencies: { resolveControlPlaneScope?: () => Promise<unknown> }
    ) => {
      state.scopeSeen.push(await dependencies.resolveControlPlaneScope?.())
      return Response.json({ installationId: INSTALLATION_ID, state: 'installed' })
    },
    proxyMarketplaceInstallationGet: async (
      _input: unknown,
      _inbound: unknown,
      dependencies: { resolveControlPlaneScope?: () => Promise<unknown> }
    ) => {
      state.scopeSeen.push(await dependencies.resolveControlPlaneScope?.())
      return Response.json({ installation: { installationId: INSTALLATION_ID } })
    },
    proxyMarketplaceUninstall: async (
      _input: unknown,
      _inbound: unknown,
      dependencies: { resolveControlPlaneScope?: () => Promise<unknown> }
    ) => {
      state.scopeSeen.push(await dependencies.resolveControlPlaneScope?.())
      return Response.json({ installation: { installationId: INSTALLATION_ID }, replayed: false })
    },
  }))
)

type Handler = (context: { request: Request; params: Record<string, string> }) => Promise<Response>
const load = async (path: string) =>
  (await import(path)).Route.options.server.handlers as Record<string, Handler>

const marketplace = '../src/start/routes/api/marketplace'
const catalogRoute = await load(`${marketplace}/catalog`)
const installRoute = await load(`${marketplace}/install`)
const listRoute = await load(`${marketplace}/installations/list`)
const getRoute = await load(`${marketplace}/installations/get`)
const uninstallRoute = await load(`${marketplace}/installations/uninstall`)
const eventsRoute = await load('../src/start/routes/api/v1/workspaces/$workspaceId/events')
const { handlePiDeviceRelayKeyringRead } = await import('../src/server/pi-device-relay-routes')
const { simLaunch } = await import('../src/server/sim-api')

const guest = (path: string, body?: unknown, init: RequestInit = {}) =>
  new Request(`https://adea.test${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    ...init,
    headers: {
      authorization: `Temporary ${CREDENTIAL}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...Object.fromEntries(new Headers(init.headers).entries()),
    },
  })

/** The refusal the resolver gives a caller without dependencies. */
async function isSessionUnavailable(response: Response): Promise<boolean> {
  if (response.status !== 503) return false
  const body = (await response
    .clone()
    .json()
    .catch(() => null)) as { code?: string } | null
  return body?.code === 'session_unavailable'
}

const savedOrigin = process.env.ADEA_SIM_ORIGIN
beforeEach(() => {
  state.sessionLookups = 0
  state.handles.clear()
  state.issued.length = 0
  state.scopeSeen.length = 0
})
afterEach(() => {
  if (savedOrigin === undefined) delete process.env.ADEA_SIM_ORIGIN
  else process.env.ADEA_SIM_ORIGIN = savedOrigin
})

describe('marketplace routes reach the real resolver with the request client', () => {
  const cases: [string, Handler, string, unknown][] = [
    ['catalog', catalogRoute.POST!, '/api/marketplace/catalog', { workspaceId: WORKSPACE_ID }],
    [
      'installations list',
      listRoute.POST!,
      '/api/marketplace/installations/list',
      { workspaceId: WORKSPACE_ID },
    ],
    [
      'install',
      installRoute.POST!,
      '/api/marketplace/install',
      {
        canonicalContentDigest: DIGEST,
        idempotencyKey: 'idempotency-key-0001',
        pluginId: 'plugin:acme:tool',
        releaseId: RELEASE,
        requestedHarness: 'pi',
        workspaceIdentity: { userId: 'client-claimed', workspaceId: WORKSPACE_ID },
      },
    ],
    [
      'installation get',
      getRoute.POST!,
      '/api/marketplace/installations/get',
      { installationId: INSTALLATION_ID, workspaceId: WORKSPACE_ID },
    ],
    [
      'installation uninstall',
      uninstallRoute.POST!,
      '/api/marketplace/installations/uninstall',
      { installationId: INSTALLATION_ID, workspaceId: WORKSPACE_ID },
    ],
  ]
  test.each(cases)(
    '%s: an authorized request is answered 200, and the scope lookup holds the client',
    async (_name, handler, path, body) => {
      const response = await handler({ request: guest(path, body), params: {} })
      expect(await isSessionUnavailable(response)).toBe(false)
      expect(response.status).toBe(200)
      // The real resolver ran against the session store, with the request's client.
      expect(state.sessionLookups).toBe(1)
      expect(state.handles).toEqual(new Set([FAKE_DATABASE]))
      // The Control Plane scope resolver was given the request's client: it found the mapped scope.
      expect(state.scopeSeen).toHaveLength(1)
      expect(state.scopeSeen[0]).toMatchObject({ workspaceId: CP_WORKSPACE })
    }
  )
})

describe('workspace event stream reaches the real resolver with the request client', () => {
  test('an authorized subscriber gets the stream, not 503 session_unavailable', async () => {
    const abort = new AbortController()
    const response = await eventsRoute.GET!({
      request: guest(`/api/v1/workspaces/${WORKSPACE_ID}/events`, undefined, {
        signal: abort.signal,
      }),
      params: { workspaceId: WORKSPACE_ID },
    })
    try {
      expect(await isSessionUnavailable(response)).toBe(false)
      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toContain('text/event-stream')
      expect(state.sessionLookups).toBe(1)
      expect(state.handles).toEqual(new Set([FAKE_DATABASE]))
    } finally {
      abort.abort()
      await response.body?.cancel().catch(() => undefined)
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  })
})

describe('Pi relay routes reach the real resolver with the request client', () => {
  test('an authorized keyring read is answered 200 by the relay object', async () => {
    const namespace = {
      idFromName: (name: string) => name,
      get: () => ({ fetch: async () => new Response(null, { status: 404 }) }),
    }
    const response = await handlePiDeviceRelayKeyringRead(
      guest(`/api/v1/workspaces/${WORKSPACE_ID}/relay/keyring`),
      { workspaceId: WORKSPACE_ID },
      { namespace }
    )
    expect(await isSessionUnavailable(response)).toBe(false)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ keyring: null })
    expect(state.sessionLookups).toBe(1)
    expect(state.handles).toEqual(new Set([FAKE_DATABASE]))
  })
})

describe('Sim launch reaches the real resolver with the request client', () => {
  test('an authorized desktop session is granted a launch code, not refused', async () => {
    process.env.ADEA_SIM_ORIGIN = 'https://sim.example.test'
    const origin = 'https://adea.test'
    const response = await simLaunch(
      new Request(`${origin}/api/sim/launch`, {
        method: 'POST',
        headers: {
          origin,
          authorization: 'Desktop desktop-session-token',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          schemaVersion: 1,
          workspaceId: 'workspace-one',
          surface: 'hq',
          platform: 'desktop',
          bridgeId: 'bridge_nonce_123456789',
        }),
      })
    )
    expect(await isSessionUnavailable(response)).toBe(false)
    const result = (await response.json()) as { status: string }
    expect(result).toMatchObject({ status: 'granted' })
    expect(state.issued).toEqual(['workspace-one:true'])
    expect(state.handles).toEqual(new Set([FAKE_DATABASE]))
  })
})
