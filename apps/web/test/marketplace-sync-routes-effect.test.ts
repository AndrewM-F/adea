// Pins the marketplace routes (catalog, install, installations list/get/uninstall) and the device
// sync route's status, headers and JSON body on the success path and each error path, before both
// families move onto the Effect request boundary (adea#286). The principal, authorization, scope
// and Control Plane proxy seams are replaced by switchable doubles that pass through to the real
// module whenever a test is not running; the route modules, the desktop guard, the body readers and
// the response helpers are the real ones.
import { withNativeAuthorityPorts } from './helpers/native-authority-ports'
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { Effect } from 'effect'
import type { AgentHqDatabase } from '@adea-ai/db'
import { requestDatabaseLayer } from '../src/server/effect/database'
import { familyProblems } from './contracts/route-families-encoded'

const WORKSPACE_ID = '00000000-0000-4000-8000-0000000000aa'
const CP_WORKSPACE = 'wsp_01JABCDEF0123456789ABCDEFG'
const PRINCIPAL = { kind: 'user' as const, userId: 'user-1' }
const INSTALLATION_ID = 'ins_0123456789abcdef0123456789'
const DIGEST = `sha256:${'a'.repeat(64)}`
const RELEASE = `release:${'b'.repeat(64)}`
// One installation as the Control Plane reports it (ApiMarketplaceInstallation in api-client).
const WIRE_INSTALLATION = {
  canonicalContentDigest: DIGEST,
  catalogId: 'catalog_1',
  installationId: INSTALLATION_ID,
  installedAt: '2026-01-01T00:00:00.000Z',
  installedBy: 'user_1',
  pluginId: 'plugin:acme:tool',
  releaseId: RELEASE,
  requestedHarness: 'pi',
  state: 'installed',
  updatedAt: '2026-01-01T00:00:00.000Z',
}

mock.module('server-only', () => ({}))
// The stub carries every export a route module or its imports read, so a module cached under it
// still links for the files that run after this one.
mock.module('@tanstack/solid-router', () => ({
  createFileRoute: (path: string) => (options: unknown) => ({ path, options }),
  useNavigate: () => () => undefined,
  useRouter: () => ({}),
  useSearch: () => ({}),
}))

type Mode = 'user' | 'temporary' | 'none' | 'outage'
type Fake = {
  principal: Mode
  authorize: 'allow' | 'deny' | 'throw'
  proxy: 'ok' | 'proxy-error' | 'crash' | 'bad-json' | 'etag'
  scope: 'ok' | 'missing' | 'throw'
  calls: string[]
}
let fake: Fake | null = null
const record = (name: string) => fake?.calls.push(name)

const actualDb = await import('@adea-ai/db')
mock.module('@adea-ai/db', () => ({
  ...actualDb,
  controlPlaneScopeIds: async (...args: unknown[]) => {
    if (!fake) return (actualDb.controlPlaneScopeIds as (...a: unknown[]) => unknown)(...args)
    record('controlPlaneScopeIds')
    if (fake.scope === 'throw') throw new Error('scope store down')
    return fake.scope === 'missing' ? null : { workspaceId: CP_WORKSPACE }
  },
  // Relay access (the device sync route) reads the membership and the scope in one statement
  // (adea#292); the permission seam below decides, so only the scope part of this read matters.
  findWorkspaceMembershipAndScope: async (...args: unknown[]) => {
    if (!fake)
      return (actualDb.findWorkspaceMembershipAndScope as (...a: unknown[]) => unknown)(...args)
    record('findWorkspaceMembershipAndScope')
    if (fake.scope === 'throw') throw new Error('scope store down')
    return {
      membership: { role: 'owner', userId: 'user-1', workspaceId: args[1] },
      scope: fake.scope === 'missing' ? null : { workspaceId: CP_WORKSPACE },
    }
  },
}))

const DATABASE = { label: 'application-database' }
const actualDatabase = await import('../src/server/database')
const realDatabase = { ...actualDatabase }
mock.module('../src/server/database', () => ({
  ...actualDatabase,
  // The request database is the same fake while a fake is installed (adea#286 RequestDatabase).
  provideRequestDatabase: <A, E, R>(program: Effect.Effect<A, E, R>) =>
    fake
      ? Effect.provide(
          program,
          requestDatabaseLayer(() => DATABASE as unknown as AgentHqDatabase)
        )
      : realDatabase.provideRequestDatabase(program),
}))

const actualPrincipal = await import('../src/server/workspace-principal')
mock.module(
  '../src/server/workspace-principal',
  withNativeAuthorityPorts(() => ({
    ...actualPrincipal,
    resolveWorkspacePrincipal: async (request: Request, options?: unknown) => {
      if (!fake)
        return (actualPrincipal.resolveWorkspacePrincipal as (...a: unknown[]) => unknown)(
          request,
          options
        )
      record(`resolveWorkspacePrincipal:${options ? 'temporary' : 'plain'}`)
      if (fake.principal === 'outage') throw new Error('session store down')
      if (fake.principal === 'none') return null
      const temporary = fake.principal === 'temporary'
      return {
        clearTemporaryCredential: false,
        ...(temporary
          ? { createdCredential: 'created-credential', expiresAt: new Date('2031-01-01T00:00:00Z') }
          : {}),
        principal: PRINCIPAL,
        sessionRotated: false,
        temporary,
      }
    },
  }))
)

const actualAuthorization = await import('../src/server/workspace-authorization')
mock.module(
  '../src/server/workspace-authorization',
  withNativeAuthorityPorts(() => ({
    ...actualAuthorization,
    authorizeWorkspace: async (principal: unknown, permission: string, workspaceId: string) => {
      if (!fake)
        return (actualAuthorization.authorizeWorkspace as (...a: unknown[]) => unknown)(
          principal,
          permission,
          workspaceId
        )
      record(`authorizeWorkspace:${permission}:${workspaceId}`)
      if (fake.authorize === 'throw') throw new Error('authorization store down')
      return { allowed: fake.authorize === 'allow' }
    },
  }))
)

const actualProxy = await import('../src/server/marketplace-proxy')
const proxied = (name: string, body: unknown = { ok: true }) => {
  record(name)
  if (fake?.proxy === 'etag')
    return new Response('{"catalog":true}', {
      headers: { etag: 'W/"catalog-1"', 'content-type': 'application/json' },
    })
  if (fake?.proxy === 'bad-json') return new Response('not json', { status: 200 })
  if (fake?.proxy === 'proxy-error')
    throw new actualProxy.MarketplaceProxyError(
      'MARKETPLACE_REQUEST_REJECTED',
      'Control Plane rejected the marketplace request',
      409,
      'PLUGIN_CONFLICT'
    )
  if (fake?.proxy === 'crash') throw new Error('proxy crashed with a plain error')
  return Response.json(body)
}
// Passes through to the real proxy whenever a test has not set a double (other suites share this
// process's module registry).
const seam =
  <A extends unknown[]>(name: string, real: (...args: A) => Promise<Response>, body?: unknown) =>
  async (...args: A) =>
    fake ? proxied(name, body) : real(...args)
mock.module(
  '../src/server/marketplace-proxy',
  withNativeAuthorityPorts(() => ({
    ...actualProxy,
    proxyMarketplaceCatalog: seam(
      'proxyMarketplaceCatalog',
      actualProxy.proxyMarketplaceCatalog,
      {}
    ),
    proxyMarketplaceInstallations: seam(
      'proxyMarketplaceInstallations',
      actualProxy.proxyMarketplaceInstallations,
      { installations: [] }
    ),
    // The Control Plane install answer, in the shape ApiMarketplaceInstallResponse names.
    proxyMarketplaceInstall: seam('proxyMarketplaceInstall', actualProxy.proxyMarketplaceInstall, {
      canonicalContentDigest: DIGEST,
      installationId: INSTALLATION_ID,
      pluginId: 'plugin:acme:tool',
      releaseId: RELEASE,
      requiredConnectors: [],
      requiredCredentials: [],
      state: 'installed',
    }),
    proxyMarketplaceInstallationGet: seam(
      'proxyMarketplaceInstallationGet',
      actualProxy.proxyMarketplaceInstallationGet,
      { installation: WIRE_INSTALLATION }
    ),
    proxyMarketplaceUninstall: seam(
      'proxyMarketplaceUninstall',
      actualProxy.proxyMarketplaceUninstall,
      {
        installation: {
          ...WIRE_INSTALLATION,
          state: 'uninstalled',
          uninstalledAt: '2026-01-02T00:00:00.000Z',
          uninstalledBy: 'user_1',
        },
        replayed: false,
      }
    ),
  }))
)

type Handler = (context: { request: Request; params: Record<string, string> }) => Promise<Response>
type Handlers = Record<string, Handler>
const load = async (path: string) => (await import(path)).Route.options.server.handlers as Handlers

const marketplace = '../src/start/routes/api/marketplace'
const catalogRoute = await load(`${marketplace}/catalog`)
const installRoute = await load(`${marketplace}/install`)
const listRoute = await load(`${marketplace}/installations/list`)
const getRoute = await load(`${marketplace}/installations/get`)
const uninstallRoute = await load(`${marketplace}/installations/uninstall`)
const syncRoute = await load('../src/start/routes/api/v1/workspaces/$workspaceId/sync/$action')

const { handleDeviceSync } = await import('../src/server/device-sync-routes')
const { MAX_SYNC_REQUEST_BYTES } = await import('../src/server/device-sync-authorization')

function setFake(overrides: Partial<Fake> = {}) {
  fake = {
    principal: 'user',
    authorize: 'allow',
    proxy: 'ok',
    scope: 'ok',
    calls: [],
    ...overrides,
  }
  return fake
}

beforeEach(() => {
  fake = null
})
afterEach(() => {
  fake = null
})

type Init = {
  body?: string | unknown
  headers?: Record<string, string>
  method?: string
}

function send(path: string, init: Init = {}): Request {
  const headers = new Headers(init.headers ?? {})
  let body: string | undefined
  if (init.body !== undefined) {
    headers.set('content-type', 'application/json')
    body = typeof init.body === 'string' ? init.body : JSON.stringify(init.body)
  }
  return new Request(`https://adea.test${path}`, {
    body,
    headers,
    method: init.method ?? 'POST',
  })
}

async function snapshot(response: Response) {
  const text = await response.text()
  let body: unknown = null
  try {
    body = JSON.parse(text)
  } catch {
    body = text
  }
  return {
    body,
    cacheControl: response.headers.get('cache-control'),
    contentType: response.headers.get('content-type'),
    exposeHeaders: response.headers.get('access-control-expose-headers'),
    etag: response.headers.get('etag'),
    status: response.status,
  }
}

const catalogBody = { workspaceId: WORKSPACE_ID }
const installBody = {
  canonicalContentDigest: DIGEST,
  idempotencyKey: 'idempotency-key-0001',
  pluginId: 'plugin:acme:tool',
  releaseId: RELEASE,
  requestedHarness: 'pi',
  workspaceIdentity: { userId: 'client-claimed-user', workspaceId: WORKSPACE_ID },
}
const installationBody = { installationId: INSTALLATION_ID, workspaceId: WORKSPACE_ID }

describe('marketplace catalog route', () => {
  const path = '/api/marketplace/catalog'

  test('streams the Control Plane catalog with its ETag exposed', async () => {
    const f = setFake({ proxy: 'etag' })
    const response = await catalogRoute.POST!({
      request: send(path, { body: catalogBody }),
      params: {},
    })
    expect(await snapshot(response)).toEqual({
      body: { catalog: true },
      cacheControl: 'private, no-cache',
      contentType: 'application/json',
      etag: 'W/"catalog-1"',
      exposeHeaders: 'ETag',
      status: 200,
    })
    expect(f.calls).toContain('proxyMarketplaceCatalog')
  })

  test('answers without an ETag header when the Control Plane sends none', async () => {
    setFake()
    const response = await catalogRoute.POST!({
      request: send(path, { body: catalogBody }),
      params: {},
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('access-control-expose-headers')).toBeNull()
    expect(response.headers.get('cache-control')).toBe('private, no-cache')
  })

  test('answers 401 when no principal resolves', async () => {
    const f = setFake({ principal: 'none' })
    const response = await catalogRoute.POST!({
      request: send(path, { body: catalogBody }),
      params: {},
    })
    expect(await snapshot(response)).toMatchObject({
      body: { code: 'workspace_unavailable', message: 'Workspace unavailable' },
      status: 401,
    })
    expect(f.calls).toEqual(['resolveWorkspacePrincipal:temporary'])
  })

  test('answers 400 for an unreadable body or a missing workspace id, before authorization', async () => {
    const f = setFake()
    for (const init of [
      { body: '{not json' },
      { body: {} },
      { body: { workspaceId: 'x'.repeat(257) } },
    ]) {
      const response = await catalogRoute.POST!({ request: send(path, init), params: {} })
      expect(await snapshot(response)).toMatchObject({
        body: { code: 'invalid_request', message: 'Invalid marketplace request' },
        status: 400,
      })
    }
    expect(f.calls.some((call) => call.startsWith('authorizeWorkspace'))).toBe(false)
  })

  test('answers 403 when the principal lacks workspace.read', async () => {
    const f = setFake({ authorize: 'deny' })
    const response = await catalogRoute.POST!({
      request: send(path, { body: catalogBody }),
      params: {},
    })
    expect(await snapshot(response)).toMatchObject({
      body: { code: 'workspace_unavailable' },
      status: 403,
    })
    expect(f.calls).toContain(`authorizeWorkspace:workspace.read:${WORKSPACE_ID}`)
    expect(f.calls).not.toContain('proxyMarketplaceCatalog')
  })

  test('answers the proxy error as its own code and status', async () => {
    setFake({ proxy: 'proxy-error' })
    const response = await catalogRoute.POST!({
      request: send(path, { body: catalogBody }),
      params: {},
    })
    expect(await snapshot(response)).toEqual({
      body: {
        code: 'MARKETPLACE_REQUEST_REJECTED',
        message: 'Control Plane rejected the marketplace request',
      },
      cacheControl: null,
      contentType: 'application/json;charset=utf-8',
      etag: null,
      exposeHeaders: null,
      status: 409,
    })
  })

  test('answers 503 CONTROL_PLANE_UNAVAILABLE for an unexpected proxy failure', async () => {
    setFake({ proxy: 'crash' })
    const response = await catalogRoute.POST!({
      request: send(path, { body: catalogBody }),
      params: {},
    })
    expect(await snapshot(response)).toMatchObject({
      body: { code: 'CONTROL_PLANE_UNAVAILABLE', message: 'Control Plane is unavailable' },
      status: 503,
    })
  })

  test('an authorization store that throws stays a defect', async () => {
    setFake({ authorize: 'throw' })
    await expect(
      catalogRoute.POST!({ request: send(path, { body: catalogBody }), params: {} })
    ).rejects.toThrow('authorization store down')
  })

  test('a guard refusal of an untrusted desktop origin answers 403 before anything else', async () => {
    const f = setFake()
    const response = await catalogRoute.POST!({
      request: send(path, {
        body: catalogBody,
        headers: { 'x-adea-client': 'desktop', origin: 'https://untrusted.example' },
      }),
      params: {},
    })
    expect(await snapshot(response)).toMatchObject({
      body: { code: 'workspace_unavailable', message: 'Workspace unavailable' },
      cacheControl: 'no-store',
      status: 403,
    })
    expect(f.calls).toEqual([])
  })
})

describe('marketplace install route', () => {
  const path = '/api/marketplace/install'

  test('answers the Control Plane install body with no-store', async () => {
    const f = setFake()
    const response = await installRoute.POST!({
      request: send(path, { body: installBody }),
      params: {},
    })
    const shot = await snapshot(response)
    expect(familyProblems('marketplaceInstall', shot.body)).toEqual([])
    expect(shot).toMatchObject({
      body: { installationId: INSTALLATION_ID },
      cacheControl: 'no-store',
      status: 200,
    })
    expect(f.calls).toEqual([
      'resolveWorkspacePrincipal:temporary',
      `authorizeWorkspace:workspace.update:${WORKSPACE_ID}`,
      'proxyMarketplaceInstall',
    ])
  })

  test('answers 400 for a body that fails the install input guard', async () => {
    const f = setFake()
    for (const init of [
      { body: '{not json' },
      { body: { ...installBody, pluginId: 'not-a-plugin' } },
      { body: { ...installBody, idempotencyKey: 'short' } },
      { body: { ...installBody, workspaceIdentity: { workspaceId: WORKSPACE_ID } } },
    ]) {
      const response = await installRoute.POST!({ request: send(path, init), params: {} })
      expect(await snapshot(response)).toMatchObject({
        body: { code: 'invalid_request' },
        status: 400,
      })
    }
    expect(f.calls.some((call) => call.startsWith('authorizeWorkspace'))).toBe(false)
  })

  test('answers 401 without a principal and 403 without workspace.update', async () => {
    setFake({ principal: 'none' })
    const unauthenticated = await installRoute.POST!({
      request: send(path, { body: installBody }),
      params: {},
    })
    expect(unauthenticated.status).toBe(401)
    fake = null
    setFake({ authorize: 'deny' })
    const denied = await installRoute.POST!({
      request: send(path, { body: installBody }),
      params: {},
    })
    expect(await snapshot(denied)).toMatchObject({
      body: { code: 'workspace_unavailable' },
      status: 403,
    })
  })

  test('answers the proxy failure mapping for install', async () => {
    setFake({ proxy: 'proxy-error' })
    const response = await installRoute.POST!({
      request: send(path, { body: installBody }),
      params: {},
    })
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({
      code: 'MARKETPLACE_REQUEST_REJECTED',
      message: 'Control Plane rejected the marketplace request',
    })
    setFake({ proxy: 'bad-json' })
    const unparsed = await installRoute.POST!({
      request: send(path, { body: installBody }),
      params: {},
    })
    expect(await snapshot(unparsed)).toMatchObject({
      body: { code: 'CONTROL_PLANE_UNAVAILABLE' },
      status: 503,
    })
  })
})

describe('marketplace installations list route', () => {
  const path = '/api/marketplace/installations/list'

  test('answers one page with no-store', async () => {
    const f = setFake()
    const response = await listRoute.POST!({
      request: send(path, { body: catalogBody }),
      params: {},
    })
    expect(await snapshot(response)).toMatchObject({
      body: { installations: [] },
      cacheControl: 'private, no-store',
      status: 200,
    })
    expect(f.calls).toContain('proxyMarketplaceInstallations')
  })

  test('answers 400 for an invalid body, 401 without a principal, 403 without read', async () => {
    setFake()
    const invalid = await listRoute.POST!({ request: send(path, { body: '{x' }), params: {} })
    expect(await snapshot(invalid)).toMatchObject({
      body: { code: 'invalid_request' },
      status: 400,
    })
    fake = null
    setFake({ principal: 'none' })
    expect(
      (await listRoute.POST!({ request: send(path, { body: catalogBody }), params: {} })).status
    ).toBe(401)
    fake = null
    setFake({ authorize: 'deny' })
    expect(
      (await listRoute.POST!({ request: send(path, { body: catalogBody }), params: {} })).status
    ).toBe(403)
  })

  test('maps a proxy failure to its own answer', async () => {
    setFake({ proxy: 'crash' })
    const response = await listRoute.POST!({
      request: send(path, { body: catalogBody }),
      params: {},
    })
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({
      code: 'CONTROL_PLANE_UNAVAILABLE',
      message: 'Control Plane is unavailable',
    })
  })
})

describe('marketplace installation get and uninstall routes', () => {
  for (const [name, route, permission, proxyName] of [
    ['get', getRoute, 'workspace.read', 'proxyMarketplaceInstallationGet'],
    ['uninstall', uninstallRoute, 'workspace.update', 'proxyMarketplaceUninstall'],
  ] as const) {
    const path = `/api/marketplace/installations/${name}`

    test(`${name}: answers the proxied body with no-store`, async () => {
      const f = setFake()
      const response = await route.POST!({
        request: send(path, { body: installationBody }),
        params: {},
      })
      expect(response.status).toBe(200)
      expect(response.headers.get('cache-control')).toBe('no-store')
      const wire: unknown = await response.clone().json()
      expect(
        familyProblems(name === 'get' ? 'marketplaceInstallation' : 'marketplaceUninstall', wire)
      ).toEqual([])
      expect(f.calls).toEqual([
        'resolveWorkspacePrincipal:temporary',
        `authorizeWorkspace:${permission}:${WORKSPACE_ID}`,
        proxyName,
      ])
    })

    test(`${name}: answers 400 for a body that is not exactly the two identifiers`, async () => {
      const f = setFake()
      for (const body of [
        '{x',
        { ...installationBody, extra: 1 },
        { ...installationBody, installationId: 'bad' },
        { ...installationBody, workspaceId: '' },
        [],
      ]) {
        const response = await route.POST!({ request: send(path, { body }), params: {} })
        expect(await snapshot(response)).toMatchObject({
          body: { code: 'invalid_request', message: 'Invalid marketplace request' },
          status: 400,
        })
      }
      expect(f.calls.some((call) => call.startsWith('authorizeWorkspace'))).toBe(false)
    })

    test(`${name}: answers 401 without a principal and 403 without ${permission}`, async () => {
      setFake({ principal: 'none' })
      expect(
        (await route.POST!({ request: send(path, { body: installationBody }), params: {} })).status
      ).toBe(401)
      fake = null
      setFake({ authorize: 'deny' })
      expect(
        (await route.POST!({ request: send(path, { body: installationBody }), params: {} })).status
      ).toBe(403)
    })

    test(`${name}: maps a proxy rejection and an unexpected failure`, async () => {
      setFake({ proxy: 'proxy-error' })
      const rejected = await route.POST!({
        request: send(path, { body: installationBody }),
        params: {},
      })
      expect(rejected.status).toBe(409)
      expect(await rejected.json()).toEqual({
        code: 'MARKETPLACE_REQUEST_REJECTED',
        message: 'Control Plane rejected the marketplace request',
      })
      fake = null
      setFake({ proxy: 'crash' })
      const crashed = await route.POST!({
        request: send(path, { body: installationBody }),
        params: {},
      })
      expect(crashed.status).toBe(503)
    })
  }
})

// --- device sync ---------------------------------------------------------------------------------

const SYNC_PATH = `/api/v1/workspaces/${WORKSPACE_ID}/sync/uploads`
const SYNC_ACTION = 'uploads'
const syncParams = { workspaceId: WORKSPACE_ID, action: SYNC_ACTION }

function syncRequest(init: Init & { method?: string } = {}): Request {
  return send(SYNC_PATH, { method: 'POST', body: '{}', ...init })
}

function syncDeps(overrides: Record<string, unknown> = {}) {
  return {
    namespace: {} as never,
    takeRateToken: async () => null,
    readKeyring: async () => null,
    readPrimary: async () => null,
    now: () => Date.parse('2026-10-31T12:00:30.000Z'),
    ...overrides,
  } as Parameters<typeof handleDeviceSync>[2]
}

describe('device sync route', () => {
  test('an unknown action or a non-POST method answers 404 before relay access', async () => {
    setFake()
    const unknown = await handleDeviceSync(
      syncRequest(),
      { workspaceId: WORKSPACE_ID, action: 'nope' },
      syncDeps()
    )
    expect(await snapshot(unknown)).toMatchObject({
      body: { code: 'workspace_unavailable' },
      status: 404,
    })
    const getMethod = await handleDeviceSync(syncRequest({ method: 'GET' }), syncParams, syncDeps())
    expect(getMethod.status).toBe(404)
    expect(fake?.calls).toEqual([])
  })

  test('the route answers 404 for an unknown action through the route handler', async () => {
    const response = await syncRoute.POST!({
      request: syncRequest(),
      params: { workspaceId: WORKSPACE_ID, action: 'nope' },
    })
    expect(response.status).toBe(404)
  })

  test('a workspace id that is not a UUID is refused by relay access with 404', async () => {
    const response = await handleDeviceSync(
      syncRequest(),
      { workspaceId: 'not-a-uuid', action: SYNC_ACTION },
      syncDeps()
    )
    expect(await snapshot(response)).toMatchObject({
      body: { code: 'workspace_unavailable' },
      status: 404,
    })
  })

  test('no principal answers 401 and a denied permission answers 404 from relay access', async () => {
    setFake({ principal: 'none' })
    expect((await handleDeviceSync(syncRequest(), syncParams, syncDeps())).status).toBe(401)
    fake = null
    setFake({ authorize: 'deny' })
    expect((await handleDeviceSync(syncRequest(), syncParams, syncDeps())).status).toBe(404)
  })

  test('a relay access scope the store does not know answers 404', async () => {
    setFake({ scope: 'missing' })
    expect((await handleDeviceSync(syncRequest(), syncParams, syncDeps())).status).toBe(404)
  })

  test('a relay access store failure stays a defect', async () => {
    setFake({ scope: 'throw' })
    await expect(handleDeviceSync(syncRequest(), syncParams, syncDeps())).rejects.toThrow(
      'scope store down'
    )
  })

  test('a spent rate budget answers 429 with the retry window, before the body is read', async () => {
    setFake()
    const response = await handleDeviceSync(
      syncRequest(),
      syncParams,
      syncDeps({ takeRateToken: async () => ({ retryAfterSeconds: 7 }) })
    )
    expect(await snapshot(response)).toEqual({
      body: { code: 'SYNC_RATE_LIMITED' },
      cacheControl: null,
      contentType: 'application/json;charset=utf-8',
      etag: null,
      exposeHeaders: null,
      status: 429,
    })
    expect(response.headers.get('retry-after')).toBe('7')
    const defaulted = await handleDeviceSync(
      syncRequest(),
      syncParams,
      syncDeps({ takeRateToken: async () => ({}) })
    )
    expect(defaulted.headers.get('retry-after')).toBe('60')
  })

  test('a rate budget that cannot be read answers 503', async () => {
    setFake()
    const response = await handleDeviceSync(
      syncRequest(),
      syncParams,
      syncDeps({
        takeRateToken: async () => {
          throw new Error('relay down')
        },
      })
    )
    expect(await snapshot(response)).toMatchObject({
      body: { code: 'workspace_unavailable' },
      status: 503,
    })
  })

  test('an oversize or unreadable body answers 400 invalid_request', async () => {
    setFake()
    const oversize = await handleDeviceSync(
      new Request(`https://adea.test${SYNC_PATH}`, {
        body: new Uint8Array(MAX_SYNC_REQUEST_BYTES + 1),
        headers: { 'content-type': 'application/octet-stream' },
        method: 'POST',
      }),
      syncParams,
      syncDeps()
    )
    expect(await snapshot(oversize)).toMatchObject({
      body: { code: 'invalid_request' },
      status: 400,
    })
  })

  test('a keyring or primary-device read that fails answers 503', async () => {
    setFake()
    const keyringFailed = await handleDeviceSync(
      syncRequest(),
      syncParams,
      syncDeps({
        readKeyring: async () => {
          throw new Error('keyring down')
        },
      })
    )
    expect(keyringFailed.status).toBe(503)
    const primaryFailed = await handleDeviceSync(
      syncRequest(),
      syncParams,
      syncDeps({
        readPrimary: async () => {
          throw new Error('primary down')
        },
      })
    )
    expect(primaryFailed.status).toBe(503)
  })

  test('an unsigned request with no published keyring is refused by the signature check', async () => {
    setFake()
    const response = await handleDeviceSync(syncRequest(), syncParams, syncDeps())
    expect(await snapshot(response)).toMatchObject({
      body: { code: 'SYNC_KEYRING_UNAVAILABLE' },
      cacheControl: null,
      status: 409,
    })
  })

  test('a clock that throws stays a defect', async () => {
    setFake()
    await expect(
      handleDeviceSync(
        syncRequest(),
        syncParams,
        syncDeps({
          takeRateToken: async () => null,
          now: () => {
            throw new Error('clock broke')
          },
        })
      )
    ).rejects.toThrow('clock broke')
  })
})
