// Pins the workspace lifecycle routes (list/create, detail read/update, archive, delete, reopen,
// archived list, reorder, claim, bootstrap) and the workspace invitation preview and accept routes:
// each route's status, headers and JSON body for success and every error path, plus the defect
// paths that reject. Captured against the unchanged Promise handlers before they move onto the
// Effect request boundary (adea#286). The DB store calls, the management operations and the
// principal/authorization seams are replaced; the route modules, the request scope, the desktop
// guard and the response helpers are the real ones.
import { withNativeAuthorityPorts } from './helpers/native-authority-ports'
import { beforeEach, describe, expect, mock, test } from 'bun:test'
import { requestDatabaseLayer } from '../src/server/effect/database'
import { Effect } from 'effect'

const WORKSPACE_ID = '00000000-0000-4000-8000-0000000000aa'
const INVITATION_TOKEN = 'a'.repeat(43)
const PRINCIPAL = { kind: 'user' as const, userId: 'user-1' }
const WORKSPACE = { id: WORKSPACE_ID, name: 'Studio', version: 3 }
// Full WorkspaceSummary rows (packages/types), so the list and delete bodies are client-typed fakes.
const WORKSPACE_STAMP = '2026-01-01T00:00:00.000Z'
const WORKSPACES = [
  {
    accent: null,
    id: 'home-1',
    isPersonal: true,
    logo: { kind: 'monogram' as const },
    name: 'Home',
    scene: 'home' as const,
    sortOrder: 0,
    updatedAt: WORKSPACE_STAMP,
    version: 1,
  },
  {
    accent: null,
    id: WORKSPACE_ID,
    isPersonal: false,
    logo: { kind: 'monogram' as const },
    name: 'Studio',
    scene: 'work' as const,
    sortOrder: 1,
    updatedAt: WORKSPACE_STAMP,
    version: 3,
  },
]
const DESKTOP_ORIGIN = 'http://127.0.0.1:1420'
const OTHER_ID = '00000000-0000-4000-8000-0000000000bb'
const TEMPORARY_CREDENTIAL = `adea_tmp_${'b'.repeat(43)}`

import { familyProblems } from './contracts/route-families-encoded'

mock.module('server-only', () => ({}))
// The router's hooks are named here too: a module another test file loads in the same run imports them,
// and a mock that leaves them out fails that file's link step. The real module does not load under bun.
mock.module('@tanstack/solid-router', () => ({
  createFileRoute: (path: string) => (options: unknown) => ({ path, options }),
  useNavigate: () => () => undefined,
  useRouter: () => ({}),
  useSearch: () => ({}),
}))

type Call = { args: unknown[]; name: string }
const calls: Call[] = []
const failures = new Map<string, unknown>()
let principalMode: string | null = null

const actualDb = await import('@adea-ai/db')
const record = (name: string, args: unknown[]) => calls.push({ args, name })
const failIf = (key: string) => {
  if (failures.has(key)) throw failures.get(key)
}

mock.module('@adea-ai/db', () => ({
  ...actualDb,
  beginWorkspaceDeletion: async (...args: unknown[]) => {
    record('beginWorkspaceDeletion', args)
    failIf('beginDeletion')
  },
  claimTemporaryUserSessionForUser: async (...args: unknown[]) => {
    record('claimTemporaryUserSessionForUser', args)
    failIf('claim')
  },
  createWorkspaceWithOwner: async (...args: unknown[]) => {
    record('createWorkspaceWithOwner', args)
    failIf('create')
    return { created: !failures.has('createExisting'), id: WORKSPACE_ID }
  },
  deleteWorkspace: async (...args: unknown[]) => {
    record('deleteWorkspace', args)
    failIf('delete')
  },
  ensureBootstrapWorkspaces: async (...args: unknown[]) => {
    record('ensureBootstrapWorkspaces', args)
    failIf('ensure')
    return WORKSPACES
  },
  getUserDisplayName: async (...args: unknown[]) => {
    record('getUserDisplayName', args)
    failIf('displayName')
    return failures.has('noDisplayName') ? null : 'Ada'
  },
  getWorkspaceForUser: async (...args: unknown[]) => {
    record('getWorkspaceForUser', args)
    failIf('getWorkspace')
    return failures.has('workspaceMissing') ? null : WORKSPACE
  },
  listAgentsForUser: async (...args: unknown[]) => {
    record('listAgentsForUser', args)
    failIf('agents')
    return [{ id: 'agent-1' }]
  },
  listArchivedWorkspacesForOwner: async (...args: unknown[]) => {
    record('listArchivedWorkspacesForOwner', args)
    failIf('archived')
    return [{ id: 'archived-1' }]
  },
  listTasksForUser: async (...args: unknown[]) => {
    record('listTasksForUser', args)
    failIf('tasks')
    return [{ id: 'task-1' }]
  },
  listWorkspacesForUser: async (...args: unknown[]) => {
    record('listWorkspacesForUser', args)
    failIf('list')
    return WORKSPACES
  },
  previewWorkspaceInvitation: async (...args: unknown[]) => {
    record('previewWorkspaceInvitation', args)
    failIf('preview')
    return { invitation: { role: 'member' }, workspace: { id: WORKSPACE_ID } }
  },
  acceptWorkspaceInvitation: async (...args: unknown[]) => {
    record('acceptWorkspaceInvitation', args)
    failIf('accept')
    return { accepted: true, workspace: { id: WORKSPACE_ID } }
  },
  reorderWorkspaces: async (...args: unknown[]) => {
    record('reorderWorkspaces', args)
    failIf('reorder')
    return WORKSPACES
  },
  workspaceDeletionState: async (...args: unknown[]) => {
    record('workspaceDeletionState', args)
    failIf('deletionState')
    return failures.has('noDeletionState') ? null : { cleanupPending: false, version: 3 }
  },
}))

const DATABASE = { label: 'application-database' }
const applicationDatabaseMock = () => {
  record('applicationDatabase', [])
  return DATABASE
}
mock.module('../src/server/database', () => ({
  provideRequestDatabase: <A, E, R>(program: Effect.Effect<A, E, R>) =>
    Effect.provide(program, requestDatabaseLayer(applicationDatabaseMock)),
}))

const actualPrincipal = await import('../src/server/workspace-principal')
mock.module(
  '../src/server/workspace-principal',
  withNativeAuthorityPorts(() => ({
    ...actualPrincipal,
    resolveWorkspacePrincipal: async (_request: Request, options?: unknown) => {
      record('resolveWorkspacePrincipal', [options])
      if (principalMode === 'outage') throw new Error('session store down')
      if (principalMode === 'none') return null
      const temporary = principalMode === 'temporary'
      return {
        clearTemporaryCredential: false,
        ...(temporary
          ? { createdCredential: 'created-credential', expiresAt: new Date('2031-01-01T00:00:00Z') }
          : {}),
        email: 'ada@example.test',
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
    authorizeWorkspace: async (_principal: unknown, permission: string, workspaceId: unknown) => {
      record('authorizeWorkspace', [permission, workspaceId])
      if (failures.has('authorizeThrows')) throw failures.get('authorizeThrows')
      return { allowed: !failures.has('authorize') }
    },
  }))
)

const actualComposition = await import('../src/server/management-composition')
mock.module(
  '../src/server/management-composition',
  withNativeAuthorityPorts(() => ({
    ...actualComposition,
    applicationManagementOperations: () => {
      record('applicationManagementOperations', [])
      return {
        workspaceArchive: async (input: unknown) => {
          record('workspaceArchive', [input])
          failIf('archiveThrows')
          return failures.has('archiveOutcome')
            ? { failure: failures.get('archiveOutcome'), ok: false }
            : { ok: true }
        },
        workspaceReopen: async (input: unknown) => {
          record('workspaceReopen', [input])
          failIf('reopenThrows')
          return failures.has('reopenUnavailable')
            ? { failure: { code: 'unavailable' }, ok: false }
            : { ok: true, value: WORKSPACE }
        },
        workspaceUpdate: async (input: unknown) => {
          record('workspaceUpdate', [input])
          failIf('updateThrows')
          if (failures.has('updateStale')) return { failure: { code: 'stale_revision' }, ok: false }
          if (failures.has('updateUnavailable'))
            return { failure: { code: 'unavailable' }, ok: false }
          return { ok: true, value: { ...WORKSPACE, name: 'Renamed' } }
        },
      }
    },
  }))
)

type Handler = (context: { request: Request; params: Record<string, string> }) => Promise<Response>
type Handlers = Record<string, Handler>
const load = async (path: string) => (await import(path)).Route.options.server.handlers as Handlers

const base = '../src/start/routes/api'
const workspacesRoute = await load(`${base}/workspaces`)
const workspaceRoute = await load(`${base}/workspaces/$workspaceId`)
const archiveRoute = await load(`${base}/workspaces/$workspaceId/archive`)
const deleteRoute = await load(`${base}/workspaces/$workspaceId/delete`)
const reopenRoute = await load(`${base}/workspaces/$workspaceId/reopen`)
const archivedRoute = await load(`${base}/workspaces/archived`)
const reorderRoute = await load(`${base}/workspaces/reorder`)
const claimRoute = await load(`${base}/workspaces/claim`)
const bootstrapRoute = await load(`${base}/workspaces/bootstrap`)
const previewRoute = await load(`${base}/workspace-invitations/preview`)
const acceptRoute = await load(`${base}/workspace-invitations/accept`)

type Options = {
  authz?: 'allow' | 'deny'
  body?: string | unknown
  desktop?: boolean
  fail?: Record<string, unknown>
  headers?: Record<string, string>
  origin?: string
  principal?: 'user' | 'temporary' | 'none' | 'outage'
  secFetchSite?: string
}

function send(method: string, path: string, options: Options = {}): Request {
  const headers = new Headers(options.headers)
  principalMode = options.principal ?? 'user'
  if (options.desktop) headers.set('x-adea-client', 'desktop')
  if (options.origin) headers.set('origin', options.origin)
  if (options.secFetchSite) headers.set('sec-fetch-site', options.secFetchSite)
  if (options.authz === 'deny') failures.set('authorize', 'deny')
  for (const [name, error] of Object.entries(options.fail ?? {})) failures.set(name, error)
  let body: string | undefined
  if (options.body !== undefined) {
    headers.set('content-type', 'application/json')
    body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body)
  }
  return new Request(`https://adea.test${path}`, { body, headers, method })
}

async function snapshot(response: Response) {
  return {
    body: await response.json().catch(() => null),
    cacheControl: response.headers.get('cache-control'),
    contentType: response.headers.get('content-type'),
    setCookie: response.headers.get('set-cookie'),
    status: response.status,
  }
}

beforeEach(() => {
  calls.length = 0
  failures.clear()
  principalMode = null
})

const callNames = () => calls.map((call) => call.name)

const deletePost = (options: Options = {}) =>
  deleteRoute.POST!({
    params: { workspaceId: WORKSPACE_ID },
    request: send('POST', `${WS}/delete`, options),
  })

const reorder = (options: Options = {}) =>
  reorderRoute.POST!({ params: {}, request: send('POST', '/api/workspaces/reorder', options) })

const claim = (options: Options = {}) =>
  claimRoute.POST!({
    params: {},
    request: send('POST', '/api/workspaces/claim', {
      ...options,
      headers: { ...options.headers, 'x-adea-temporary-session': TEMPORARY_CREDENTIAL },
    }),
  })

const create = (options: Options & { key?: string | null } = {}) => {
  const request = send('POST', '/api/workspaces', options)
  if (options.key !== null) request.headers.set('idempotency-key', options.key ?? 'key-1')
  return workspacesRoute.POST!({ params: {}, request })
}

const patch = (options: Options = {}) =>
  workspaceRoute.PATCH!({
    params: { workspaceId: WORKSPACE_ID },
    request: send('PATCH', WS, options),
  })

const bootstrap = (options: Options = {}) =>
  bootstrapRoute.POST!({ params: {}, request: send('POST', '/api/workspaces/bootstrap', options) })

const preview = (options: Options = {}) =>
  previewRoute.POST!({
    params: {},
    request: send('POST', '/api/workspace-invitations/preview', {
      body: { token: INVITATION_TOKEN },
      ...options,
    }),
  })

const accept = (options: Options = {}) =>
  acceptRoute.POST!({
    params: {},
    request: send('POST', '/api/workspace-invitations/accept', {
      body: { token: INVITATION_TOKEN },
      ...options,
    }),
  })

const DESKTOP = { desktop: true, origin: DESKTOP_ORIGIN }
const WS = `/api/workspaces/${WORKSPACE_ID}`
const PHASE_PREPARE = { confirmationName: 'Studio', expectedVersion: 3, phase: 'prepare' }
const DELETE_BODY = { confirmationName: 'Studio', expectedVersion: 3 }

describe('GET and POST /api/workspaces', () => {
  test('lists the caller workspaces', async () => {
    const response = await workspacesRoute.GET!({
      params: {},
      request: send('GET', '/api/workspaces'),
    })
    expect(await snapshot(response)).toEqual({
      body: WORKSPACES,
      cacheControl: 'private, no-store',
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
    expect(callNames()).toEqual([
      'applicationDatabase',
      'resolveWorkspacePrincipal',
      'applicationDatabase',
      'listWorkspacesForUser',
    ])
  })

  test('list: unauthenticated is 401 unavailable and reads nothing', async () => {
    const response = await workspacesRoute.GET!({
      params: {},
      request: send('GET', '/api/workspaces', { principal: 'none' }),
    })
    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({
      code: 'workspace_unavailable',
      message: 'Workspace unavailable',
    })
    expect(callNames()).toEqual(['applicationDatabase', 'resolveWorkspacePrincipal'])
  })

  test('list: a desktop origin the guard refuses answers the guard response', async () => {
    const response = await workspacesRoute.GET!({
      params: {},
      request: send('GET', '/api/workspaces', { desktop: true, origin: 'https://evil.test' }),
    })
    expect(response.status).toBe(403)
    expect(callNames()).toEqual([])
  })

  test('list: a store defect rejects', async () => {
    await expect(
      workspacesRoute.GET!({
        params: {},
        request: send('GET', '/api/workspaces', { fail: { list: new Error('db down') } }),
      })
    ).rejects.toThrow('db down')
  })

  test('list: a principal outage rejects', async () => {
    await expect(
      workspacesRoute.GET!({
        params: {},
        request: send('GET', '/api/workspaces', { principal: 'outage' }),
      })
    ).rejects.toThrow('session store down')
  })

  test('create: 201 for a new workspace, after bootstrap', async () => {
    const response = await create({ body: { name: ' Studio ', scene: 'work' } })
    expect(await snapshot(response)).toEqual({
      body: { created: true, id: WORKSPACE_ID },
      cacheControl: null,
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 201,
    })
    expect(callNames()).toEqual([
      'applicationDatabase',
      'resolveWorkspacePrincipal',
      'applicationDatabase',
      'authorizeWorkspace',
      'applicationDatabase',
      'ensureBootstrapWorkspaces',
      'applicationDatabase',
      'createWorkspaceWithOwner',
    ])
    expect(calls.find((call) => call.name === 'createWorkspaceWithOwner')?.args[1]).toEqual({
      idempotencyKey: 'key-1',
      name: 'Studio',
      owner: PRINCIPAL,
      scene: 'work',
    })
  })

  test('create: 200 when the idempotent workspace already exists', async () => {
    const response = await create({ body: { name: 'Studio' }, fail: { createExisting: true } })
    expect(response.status).toBe(200)
  })

  test('create: scene defaults to home', async () => {
    await create({ body: { name: 'Studio' } })
    expect(calls.find((call) => call.name === 'createWorkspaceWithOwner')?.args[1]).toMatchObject({
      scene: 'home',
    })
  })

  test('create: the check order is authorization before the body', async () => {
    const response = await create({ authz: 'deny', body: 'not json' })
    expect(response.status).toBe(404)
    expect(callNames()).not.toContain('ensureBootstrapWorkspaces')
  })

  test('create: a missing idempotency key is 400 invalid_request and writes nothing', async () => {
    const response = await create({ body: { name: 'Studio' }, key: null })
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ code: 'invalid_request', message: 'Invalid request' })
    expect(callNames()).not.toContain('createWorkspaceWithOwner')
  })

  test.each([
    ['malformed json', 'not json'],
    ['null body', 'null'],
    ['array body', '[]'],
    ['scalar body', '"x"'],
    ['blank name', { name: '   ' }],
    ['long name', { name: 'x'.repeat(81) }],
    ['unknown scene', { name: 'Studio', scene: 'other' }],
    ['reserved default key', { name: 'Studio' }, 'default-home'],
    ['personal key', { name: 'Studio' }, 'personal:abc'],
  ])('create: %s is 400', async (_label, body, key) => {
    const response = await create({ body, key: key ?? 'key-1' })
    expect(response.status).toBe(400)
    expect(callNames()).not.toContain('createWorkspaceWithOwner')
  })

  test('create: a personal-root refusal is 404 and nothing is created', async () => {
    const error = Object.assign(new Error('no root'), {
      name: 'WorkspacePersonalRootUnavailableError',
    })
    const response = await create({ body: { name: 'Studio' }, fail: { ensure: error } })
    expect(response.status).toBe(404)
    expect(callNames()).not.toContain('createWorkspaceWithOwner')
  })

  test('create: other bootstrap or store errors reject', async () => {
    failures.clear()
    await expect(
      create({ body: { name: 'Studio' }, fail: { ensure: new Error('boom') } })
    ).rejects.toThrow('boom')
    failures.clear()
    await expect(
      create({ body: { name: 'Studio' }, fail: { create: new Error('insert failed') } })
    ).rejects.toThrow('insert failed')
  })

  test('create: a failed insert after bootstrap is attempted once and never retried', async () => {
    failures.clear()
    calls.length = 0
    await expect(
      create({ body: { name: 'Studio' }, fail: { create: new Error('insert failed') } })
    ).rejects.toThrow('insert failed')
    // Bootstrap is its own converging transaction; the failed create is not replayed here.
    expect(calls.filter((call) => call.name === 'ensureBootstrapWorkspaces')).toHaveLength(1)
    expect(calls.filter((call) => call.name === 'createWorkspaceWithOwner')).toHaveLength(1)
  })
})

describe('GET and PATCH /api/workspaces/:workspaceId', () => {
  test('GET returns the workspace with agents and tasks', async () => {
    const response = await workspaceRoute.GET!({
      params: { workspaceId: WORKSPACE_ID },
      request: send('GET', WS),
    })
    expect(await snapshot(response)).toEqual({
      body: { agents: [{ id: 'agent-1' }], tasks: [{ id: 'task-1' }], workspace: WORKSPACE },
      cacheControl: 'private, no-store',
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
    expect(calls.find((call) => call.name === 'authorizeWorkspace')?.args).toEqual([
      'workspace.read',
      WORKSPACE_ID,
    ])
  })

  test('GET: denied, unauthenticated and missing workspaces are 404 or 401', async () => {
    const denied = await workspaceRoute.GET!({
      params: { workspaceId: WORKSPACE_ID },
      request: send('GET', WS, { authz: 'deny' }),
    })
    expect(denied.status).toBe(404)
    const anonymous = await workspaceRoute.GET!({
      params: { workspaceId: WORKSPACE_ID },
      request: send('GET', WS, { principal: 'none' }),
    })
    expect(anonymous.status).toBe(401)
    const missing = await workspaceRoute.GET!({
      params: { workspaceId: WORKSPACE_ID },
      request: send('GET', WS, { fail: { workspaceMissing: true } }),
    })
    expect(missing.status).toBe(404)
    expect(callNames()).not.toContain('listAgentsForUser')
  })

  test('GET: an agents or tasks read failure rejects', async () => {
    await expect(
      workspaceRoute.GET!({
        params: { workspaceId: WORKSPACE_ID },
        request: send('GET', WS, { fail: { agents: new Error('agents down') } }),
      })
    ).rejects.toThrow('agents down')
  })

  test('PATCH updates the workspace', async () => {
    const response = await patch({ body: { expectedVersion: 3, name: 'Renamed' } })
    expect(await snapshot(response)).toEqual({
      body: { workspace: { ...WORKSPACE, name: 'Renamed' } },
      cacheControl: null,
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
    expect(calls.find((call) => call.name === 'authorizeWorkspace')?.args).toEqual([
      'workspace.update',
      WORKSPACE_ID,
    ])
  })

  test('PATCH: a stale revision is 409 version conflict', async () => {
    const response = await patch({
      body: { expectedVersion: 2, name: 'x' },
      fail: { updateStale: true },
    })
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({
      code: 'workspace_version_conflict',
      message: 'Workspace version conflict',
    })
  })

  test('PATCH: other operation failures are 404', async () => {
    const response = await patch({
      body: { expectedVersion: 3, name: 'x' },
      fail: { updateUnavailable: true },
    })
    expect(response.status).toBe(404)
  })

  test('PATCH: an unauthorized caller is 404 and the body is never read', async () => {
    const response = await patch({ authz: 'deny', body: 'not json' })
    expect(response.status).toBe(404)
    expect(callNames()).not.toContain('workspaceUpdate')
  })

  test.each([
    ['not json', 'nope'],
    ['unknown key', { expectedVersion: 3, name: 'x', role: 'owner' }],
    ['no changes', { expectedVersion: 3 }],
    ['bad version', { expectedVersion: 0, name: 'x' }],
    ['blank name', { expectedVersion: 3, name: '  ' }],
    ['bad scene', { expectedVersion: 3, scene: 'x' }],
  ])('PATCH: invalid body (%s) is 400 and writes nothing', async (_label, body) => {
    const response = await patch({ body })
    expect(response.status).toBe(400)
    expect(callNames()).not.toContain('workspaceUpdate')
  })

  test('PATCH: an operations throw rejects', async () => {
    await expect(
      patch({
        body: { expectedVersion: 3, name: 'x' },
        fail: { updateThrows: new Error('ops down') },
      })
    ).rejects.toThrow('ops down')
  })
})

describe('archive, delete and reopen', () => {
  test('archive: 200 archived for a confirmed request', async () => {
    const response = await archiveRoute.POST!({
      params: { workspaceId: WORKSPACE_ID },
      request: send('POST', `${WS}/archive`, { body: { confirmed: true } }),
    })
    expect(await snapshot(response)).toEqual({
      body: { archived: true, workspaceId: WORKSPACE_ID },
      cacheControl: 'no-store',
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
    expect(calls.find((call) => call.name === 'workspaceArchive')?.args[0]).toEqual({
      confirmed: true,
      principal: PRINCIPAL,
      workspaceId: WORKSPACE_ID,
    })
  })

  test('archive: the personal workspace is 409 workspace_personal_protected', async () => {
    const response = await archiveRoute.POST!({
      params: { workspaceId: WORKSPACE_ID },
      request: send('POST', `${WS}/archive`, {
        body: { confirmed: true },
        fail: { archiveOutcome: { code: 'forbidden', reason: 'workspace_personal_protected' } },
      }),
    })
    expect(response.status).toBe(409)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.json()).toEqual({
      code: 'workspace_personal_protected',
      message: 'Your personal workspace cannot be archived.',
    })
  })

  test.each(['unavailable', 'forbidden', 'unsupported'])(
    'archive: a %s outcome is 404',
    async (code) => {
      const response = await archiveRoute.POST!({
        params: { workspaceId: WORKSPACE_ID },
        request: send('POST', `${WS}/archive`, {
          body: { confirmed: true },
          fail: { archiveOutcome: { code, reason: 'other' } },
        }),
      })
      expect(response.status).toBe(404)
    }
  )

  test('archive: any other outcome or a throw is 500 archive_failed', async () => {
    const outcome = await archiveRoute.POST!({
      params: { workspaceId: WORKSPACE_ID },
      request: send('POST', `${WS}/archive`, {
        body: { confirmed: true },
        fail: { archiveOutcome: { code: 'conflict', reason: 'other' } },
      }),
    })
    const thrown = await archiveRoute.POST!({
      params: { workspaceId: WORKSPACE_ID },
      request: send('POST', `${WS}/archive`, {
        body: { confirmed: true },
        fail: { archiveThrows: new Error('x') },
      }),
    })
    for (const response of [outcome, thrown]) {
      expect(response.status).toBe(500)
      expect(response.headers.get('cache-control')).toBe('no-store')
      expect(await response.json()).toEqual({
        code: 'workspace_archive_failed',
        message: 'Workspace could not be archived. Try again.',
      })
    }
  })

  test.each([
    ['unconfirmed', { confirmed: false }],
    ['extra key', { confirmed: true, force: true }],
    ['array', []],
    ['null', null],
  ])('archive: %s body is 400 and archives nothing', async (_label, body) => {
    const response = await archiveRoute.POST!({
      params: { workspaceId: WORKSPACE_ID },
      request: send('POST', `${WS}/archive`, { body }),
    })
    expect(response.status).toBe(400)
    expect(callNames()).not.toContain('workspaceArchive')
  })

  test('archive: a malformed id is 400, and an anonymous caller is 401 first', async () => {
    const badId = await archiveRoute.POST!({
      params: { workspaceId: 'not-a-uuid' },
      request: send('POST', '/api/workspaces/not-a-uuid/archive', { body: { confirmed: true } }),
    })
    expect(badId.status).toBe(400)
    const anonymous = await archiveRoute.POST!({
      params: { workspaceId: 'not-a-uuid' },
      request: send('POST', '/api/workspaces/not-a-uuid/archive', {
        principal: 'none',
        body: { confirmed: true },
      }),
    })
    expect(anonymous.status).toBe(401)
  })

  test('delete: a confirmed delete returns the remaining workspaces', async () => {
    const response = await deletePost({ body: DELETE_BODY })
    expect(familyProblems('workspaceDelete', await response.clone().json())).toEqual([])
    expect(await snapshot(response)).toEqual({
      body: { deleted: true, workspaceId: WORKSPACE_ID, workspaces: WORKSPACES },
      cacheControl: null,
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
    expect(callNames()).toContain('deleteWorkspace')
  })

  test('delete: prepare from the desktop returns cleanupPending', async () => {
    const response = await deletePost({ ...DESKTOP, body: PHASE_PREPARE })
    expect(await snapshot(response)).toEqual({
      body: { cleanupPending: true, workspaceId: WORKSPACE_ID },
      cacheControl: 'no-store',
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
    expect(callNames()).toContain('beginWorkspaceDeletion')
    expect(callNames()).not.toContain('deleteWorkspace')
  })

  test('delete: prepare from a browser is 403 unavailable and writes nothing', async () => {
    const response = await deletePost({
      body: PHASE_PREPARE,
      headers: { origin: 'https://adea.test' },
    })
    expect(response.status).toBe(403)
    expect(callNames()).not.toContain('beginWorkspaceDeletion')
  })

  test('delete: a cross-site cookie request is 403 before the principal is read', async () => {
    const response = await deletePost({
      body: DELETE_BODY,
      secFetchSite: 'cross-site',
      origin: 'https://evil.test',
    })
    expect(response.status).toBe(403)
    expect(callNames()).not.toContain('resolveWorkspacePrincipal')
  })

  test('delete: unauthenticated is 401; malformed id and bad body are 400', async () => {
    expect((await deletePost({ principal: 'none', body: DELETE_BODY })).status).toBe(401)
    const badId = await deleteRoute.POST!({
      params: { workspaceId: 'nope' },
      request: send('POST', '/api/workspaces/nope/delete', { body: DELETE_BODY }),
    })
    expect(badId.status).toBe(400)
    expect((await deletePost({ body: { confirmationName: '', expectedVersion: 3 } })).status).toBe(
      400
    )
    expect((await deletePost({ body: 'nope' })).status).toBe(400)
  })

  test.each([
    [
      'personal protected',
      'WorkspacePersonalProtectedError',
      'workspace_personal_protected',
      'Your personal workspace cannot be deleted',
    ],
    [
      'cleanup required',
      'WorkspaceCleanupRequiredError',
      'workspace_deletion_cleanup_required',
      'Cleanup still running',
    ],
    [
      'version conflict',
      'WorkspaceVersionConflictError',
      'workspace_version_conflict',
      'Workspace changed. Check its current name and confirm again.',
    ],
  ])('delete: %s is 409', async (_label, className, code, message) => {
    const Cls = (actualDb as Record<string, unknown>)[className] as new (
      ...args: unknown[]
    ) => Error
    const error =
      className === 'WorkspaceCleanupRequiredError'
        ? new Cls('Cleanup still running')
        : new Cls('x')
    const response = await deletePost({ body: DELETE_BODY, fail: { delete: error } })
    expect(response.status).toBe(409)
    const body = (await response.json()) as { code: string; message: string }
    expect(body.code).toBe(code)
    if (className !== 'WorkspacePersonalProtectedError') expect(body.message).toBe(message)
    if (className === 'WorkspacePersonalProtectedError') expect(body.message).toBe(error.message)
  })

  test('delete: a workspace-unavailable failure is 404 and other failures are 500', async () => {
    const unavailable = await deletePost({
      body: DELETE_BODY,
      fail: { delete: new Error('Workspace unavailable') },
    })
    expect(unavailable.status).toBe(404)
    const other = await deletePost({
      body: DELETE_BODY,
      fail: { delete: new Error('disk on fire') },
    })
    expect(other.status).toBe(500)
    expect(await other.json()).toEqual({
      code: 'workspace_deletion_failed',
      message: 'Workspace could not be deleted. Try again.',
    })
  })

  test('delete GET reports the deletion state, 404 when there is none', async () => {
    const response = await deleteRoute.GET!({
      params: { workspaceId: WORKSPACE_ID },
      request: send('GET', `${WS}/delete`),
    })
    expect(await snapshot(response)).toEqual({
      body: { state: { cleanupPending: false, version: 3 }, workspaceId: WORKSPACE_ID },
      cacheControl: 'no-store',
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
    const missing = await deleteRoute.GET!({
      params: { workspaceId: WORKSPACE_ID },
      request: send('GET', `${WS}/delete`, { fail: { noDeletionState: true } }),
    })
    expect(missing.status).toBe(404)
    const anonymous = await deleteRoute.GET!({
      params: { workspaceId: WORKSPACE_ID },
      request: send('GET', `${WS}/delete`, { principal: 'none' }),
    })
    expect(anonymous.status).toBe(401)
    const badId = await deleteRoute.GET!({
      params: { workspaceId: 'nope' },
      request: send('GET', '/api/workspaces/nope/delete'),
    })
    expect(badId.status).toBe(400)
  })

  test('reopen: returns the reopened workspace; unavailable is 404; unauthenticated is 401', async () => {
    const response = await reopenRoute.POST!({
      params: { workspaceId: WORKSPACE_ID },
      request: send('POST', `${WS}/reopen`),
    })
    expect(await snapshot(response)).toEqual({
      body: { workspace: WORKSPACE },
      cacheControl: null,
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
    const unavailable = await reopenRoute.POST!({
      params: { workspaceId: WORKSPACE_ID },
      request: send('POST', `${WS}/reopen`, { fail: { reopenUnavailable: true } }),
    })
    expect(unavailable.status).toBe(404)
    const anonymous = await reopenRoute.POST!({
      params: { workspaceId: WORKSPACE_ID },
      request: send('POST', `${WS}/reopen`, { principal: 'none' }),
    })
    expect(anonymous.status).toBe(401)
  })
})

describe('archived, reorder, claim and bootstrap', () => {
  test('archived lists the owner archived workspaces', async () => {
    const response = await archivedRoute.GET!({
      params: {},
      request: send('GET', '/api/workspaces/archived'),
    })
    expect(await snapshot(response)).toEqual({
      body: { workspaces: [{ id: 'archived-1' }] },
      cacheControl: 'no-store',
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
    const anonymous = await archivedRoute.GET!({
      params: {},
      request: send('GET', '/api/workspaces/archived', { principal: 'none' }),
    })
    expect(anonymous.status).toBe(401)
  })

  test('reorder returns the reordered list', async () => {
    const response = await reorder({ body: { workspaceIds: [WORKSPACE_ID, OTHER_ID] } })
    expect(await snapshot(response)).toEqual({
      body: WORKSPACES,
      cacheControl: 'private, no-store',
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
    expect(calls.find((call) => call.name === 'reorderWorkspaces')?.args[2]).toEqual([
      WORKSPACE_ID,
      OTHER_ID,
    ])
  })

  test('reorder: an order conflict is 409', async () => {
    const response = await reorder({
      body: { workspaceIds: [WORKSPACE_ID] },
      fail: { reorder: new Error('Workspace order conflict') },
    })
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({
      code: 'workspace_order_conflict',
      message: 'Your workspace list changed. Refresh it and try again.',
    })
  })

  test('reorder: other store errors reject; bad bodies are 400 and write nothing', async () => {
    await expect(
      reorder({ body: { workspaceIds: [WORKSPACE_ID] }, fail: { reorder: new Error('db down') } })
    ).rejects.toThrow('db down')
    const before = calls.length
    for (const body of [
      'nope',
      { workspaceIds: 'x' },
      { workspaceIds: ['x'] },
      { workspaceIds: [WORKSPACE_ID, WORKSPACE_ID] },
    ]) {
      expect((await reorder({ body })).status).toBe(400)
    }
    expect(calls.slice(before).map((call) => call.name)).not.toContain('reorderWorkspaces')
    expect(
      (await reorder({ principal: 'none', body: { workspaceIds: [WORKSPACE_ID] } })).status
    ).toBe(401)
  })

  test('claim: a trusted desktop claims the temporary session', async () => {
    const response = await claim({ ...DESKTOP })
    expect(await snapshot(response)).toEqual({
      body: { claimed: true },
      cacheControl: 'no-store',
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
    expect(
      calls.find((call) => call.name === 'claimTemporaryUserSessionForUser')?.args[1]
    ).toMatchObject({
      target: PRINCIPAL,
    })
  })

  test('claim: an untrusted origin is 404 before the principal is read', async () => {
    const response = await claim({ origin: 'https://octy.ink' })
    expect(response.status).toBe(404)
    expect(callNames()).not.toContain('resolveWorkspacePrincipal')
  })

  test('claim: temporary or anonymous callers are 401; a bad or missing credential is 404', async () => {
    expect((await claim({ ...DESKTOP, principal: 'temporary' })).status).toBe(401)
    expect((await claim({ ...DESKTOP, principal: 'none' })).status).toBe(401)
    const badCredential = await claimRoute.POST!({
      params: {},
      request: send('POST', '/api/workspaces/claim', {
        ...DESKTOP,
        headers: { 'x-adea-temporary-session': 'bogus' },
      }),
    })
    expect(badCredential.status).toBe(404)
  })

  test('claim: any claim failure is 404', async () => {
    const response = await claim({ ...DESKTOP, fail: { claim: new Error('no session') } })
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({
      code: 'workspace_unavailable',
      message: 'Workspace unavailable',
    })
  })

  test('bootstrap returns the protected Home as the active workspace', async () => {
    const response = await bootstrap({})
    expect(await snapshot(response)).toEqual({
      body: {
        activeWorkspace: WORKSPACES[0],
        principal: { displayName: 'Ada', temporary: false, userId: 'user-1' },
        sessionRotated: false,
        workspaces: WORKSPACES,
      },
      cacheControl: 'no-store',
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
    expect(callNames()).toContain('ensureBootstrapWorkspaces')
  })

  test('bootstrap: a temporary guest gets the credential only from a trusted desktop', async () => {
    const browser = await bootstrap({ principal: 'temporary' })
    expect(((await browser.json()) as Record<string, unknown>).temporaryCredential).toBeUndefined()
    const desktop = await bootstrap({ principal: 'temporary', ...DESKTOP })
    expect(((await desktop.json()) as Record<string, unknown>).temporaryCredential).toBe(
      'created-credential'
    )
  })

  test('bootstrap: no display name omits it; authorization denial is 404', async () => {
    const response = await bootstrap({ fail: { noDisplayName: true } })
    expect(((await response.json()) as { principal: Record<string, unknown> }).principal).toEqual({
      temporary: false,
      userId: 'user-1',
    })
    expect((await bootstrap({ authz: 'deny' })).status).toBe(404)
    expect((await bootstrap({ principal: 'none' })).status).toBe(401)
  })

  test('bootstrap: a personal-root refusal is 404; other failures reject', async () => {
    const refused = Object.assign(new Error('no root'), {
      name: 'WorkspacePersonalRootUnavailableError',
    })
    expect((await bootstrap({ fail: { ensure: refused } })).status).toBe(404)
    await expect(bootstrap({ fail: { ensure: new Error('boom') } })).rejects.toThrow('boom')
    failures.clear()
    await expect(bootstrap({ fail: { displayName: new Error('name down') } })).rejects.toThrow(
      'name down'
    )
  })
})

describe('workspace invitations preview and accept', () => {
  test('preview returns the invitation preview with no-store', async () => {
    const response = await preview()
    expect(await snapshot(response)).toEqual({
      body: { invitation: { role: 'member' }, workspace: { id: WORKSPACE_ID } },
      cacheControl: 'no-store',
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
    expect(calls.find((call) => call.name === 'previewWorkspaceInvitation')?.args[2]).toEqual({
      email: 'ada@example.test',
      token: INVITATION_TOKEN,
    })
  })

  test('preview: temporary and anonymous callers are 401; bad bodies are 400', async () => {
    expect((await preview({ principal: 'temporary' })).status).toBe(401)
    expect((await preview({ principal: 'none' })).status).toBe(401)
    expect((await preview({ body: 'nope' })).status).toBe(400)
    expect((await preview({ body: { token: 'short' } })).status).toBe(400)
    expect((await preview({ body: { token: INVITATION_TOKEN, extra: 1 } })).status).toBe(400)
    expect(callNames()).not.toContain('previewWorkspaceInvitation')
  })

  test.each([
    ['unknown invitation', 'Invitation invalid', 400],
    ['already accepted', 'Invitation already accepted', 409],
    ['project read only', 'Project read-only', 403],
    ['unavailable', 'Workspace unavailable', 404],
    ['sharing forbidden', 'Project sharing forbidden', 404],
  ])('preview: %s is %i', async (_label, message, status) => {
    const response = await preview({ fail: { preview: new Error(message) } })
    expect(response.status).toBe(status)
  })

  test('preview: an unknown store error rejects', async () => {
    await expect(preview({ fail: { preview: new Error('db down') } })).rejects.toThrow('db down')
  })

  test('accept returns the accepted workspace', async () => {
    const response = await accept()
    expect(await snapshot(response)).toEqual({
      body: { accepted: true, workspace: { id: WORKSPACE_ID } },
      cacheControl: 'no-store',
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
  })

  test('accept: temporary and anonymous callers are 401; bad bodies are 400 and write nothing', async () => {
    expect((await accept({ principal: 'temporary' })).status).toBe(401)
    expect((await accept({ principal: 'none' })).status).toBe(401)
    expect((await accept({ body: null })).status).toBe(400)
    expect((await accept({ body: { token: 'x' } })).status).toBe(400)
    expect(callNames()).not.toContain('acceptWorkspaceInvitation')
  })

  test.each([
    ['invalid', 'Invitation invalid', 400],
    ['already accepted', 'Invitation already accepted', 409],
    ['project read only', 'Project read-only', 403],
    ['unavailable', 'Workspace unavailable', 404],
  ])('accept: %s is %i', async (_label, message, status) => {
    expect((await accept({ fail: { accept: new Error(message) } })).status).toBe(status)
  })

  test('accept: an unknown store error rejects', async () => {
    await expect(accept({ fail: { accept: new Error('db down') } })).rejects.toThrow('db down')
  })

  test('the desktop guard answers preflight-refused requests before the principal', async () => {
    const response = await accept({ desktop: true, origin: 'https://evil.test' })
    expect(response.status).toBe(403)
    expect(callNames()).toEqual([])
  })
})
