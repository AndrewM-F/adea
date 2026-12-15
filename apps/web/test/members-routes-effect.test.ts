// Pins the invitation, invitation-revoke, workspace member and retention status routes' status,
// headers and JSON body (success and each error path) before the membership family moves onto the
// Effect request boundary (adea#286). The DB store calls and the principal/authorization seams are
// replaced; the route modules, the request scope, the desktop guard and the response helpers are
// the real ones.
import { withNativeAuthorityPorts } from './helpers/native-authority-ports'
import { beforeEach, describe, expect, mock, test } from 'bun:test'
import { Effect } from 'effect'
import type { AgentHqDatabase } from '@adea-ai/db'
import { requestDatabaseLayer } from '../src/server/effect/database'

const WORKSPACE_ID = '00000000-0000-4000-8000-0000000000aa'
const INVITATION_ID = '00000000-0000-4000-8000-0000000000ee'
const PRINCIPAL = { kind: 'user' as const, userId: 'user-1' }
const INVITATION = { id: INVITATION_ID, role: 'member', status: 'pending' }
const INVITATIONS = [INVITATION]
const MEMBERS = [{ displayName: 'Ada', role: 'owner', userId: 'user-1' }]
const RETENTION_STATUS = { holds: [], periodDecision: 'open' }

mock.module('server-only', () => ({}))
// The router's hooks are named here too: a module another test file loads in the same run imports them,
// and a mock that leaves them out fails that file's link step. The real module does not load under bun.
mock.module('@tanstack/solid-router', () => ({
  createFileRoute: (path: string) => (options: unknown) => ({ path, options }),
  useNavigate: () => () => undefined,
  useRouter: () => ({}),
  useSearch: () => ({}),
}))

// What each seam was asked, and which of them should fail next.
type Call = { args: unknown[]; name: string }
const calls: Call[] = []
const failures = new Map<string, unknown>()
let principalMode: string | null = null

const actualDb = await import('@adea-ai/db')
mock.module('@adea-ai/db', () => ({
  ...actualDb,
  createWorkspaceInvitation: async (...args: unknown[]) => {
    calls.push({ args, name: 'createWorkspaceInvitation' })
    if (failures.has('createInvitation')) throw failures.get('createInvitation')
    return { invitation: INVITATION, token: 'plain-token' }
  },
  listWorkspaceInvitationsForUser: async (...args: unknown[]) => {
    calls.push({ args, name: 'listWorkspaceInvitationsForUser' })
    if (failures.has('listInvitations')) throw failures.get('listInvitations')
    return INVITATIONS
  },
  listWorkspaceMembersForUser: async (...args: unknown[]) => {
    calls.push({ args, name: 'listWorkspaceMembersForUser' })
    if (failures.has('listMembers')) throw failures.get('listMembers')
    return MEMBERS
  },
  // The members route reads the roster and the asking principal's membership in one statement
  // (adea#292); the permission seam below decides on its own.
  readWorkspaceRosterForMember: async (...args: unknown[]) => {
    calls.push({ args, name: 'readWorkspaceRosterForMember' })
    if (failures.has('listMembers')) throw failures.get('listMembers')
    if (failures.has('noMembership')) return { membership: null, members: [] }
    return {
      membership: { role: 'owner', userId: PRINCIPAL.userId, workspaceId: args[1] },
      members: MEMBERS,
    }
  },
  readRetentionStatus: async (...args: unknown[]) => {
    calls.push({ args, name: 'readRetentionStatus' })
    if (failures.has('readRetention')) throw failures.get('readRetention')
    return RETENTION_STATUS
  },
  revokeWorkspaceInvitation: async (...args: unknown[]) => {
    calls.push({ args, name: 'revokeWorkspaceInvitation' })
    if (failures.has('revokeInvitation')) throw failures.get('revokeInvitation')
    return { ...INVITATION, status: 'revoked' }
  },
}))

const DATABASE = { label: 'application-database' }
const mockApplicationDatabase = () => {
  calls.push({ args: [], name: 'applicationDatabase' })
  return DATABASE
}
mock.module('../src/server/database', () => ({
  provideRequestDatabase: <A, E, R>(program: Effect.Effect<A, E, R>) =>
    Effect.provide(
      program,
      requestDatabaseLayer(mockApplicationDatabase as unknown as () => AgentHqDatabase)
    ),
}))

const actualPrincipal = await import('../src/server/workspace-principal')
mock.module(
  '../src/server/workspace-principal',
  withNativeAuthorityPorts(() => ({
    ...actualPrincipal,
    resolveWorkspacePrincipal: async (_request: Request) => {
      calls.push({ args: [], name: 'resolveWorkspacePrincipal' })
      if (principalMode === 'outage') throw new Error('session store down')
      if (principalMode === 'none') return null
      const temporary = principalMode === 'temporary'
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
    authorizeWorkspace: async (_principal: unknown, permission: string, workspaceId: string) => {
      calls.push({ args: [permission, workspaceId], name: 'authorizeWorkspace' })
      return { allowed: !failures.has('authorize') }
    },
  }))
)

type Handler = (context: { request: Request; params: Record<string, string> }) => Promise<Response>
type Handlers = Record<string, Handler>
const load = async (path: string) => (await import(path)).Route.options.server.handlers as Handlers

const base = '../src/start/routes/api/v1/workspaces/$workspaceId'
const invitationsRoute = await load(`${base}/invitations`)
const revokeRoute = await load(`${base}/invitations/$invitationId/revoke`)
const membersRoute = await load(`${base}/members`)
const retentionRoute = await load(`${base}/retention/status`)

type Options = {
  authz?: 'allow' | 'deny'
  body?: string | unknown
  desktop?: boolean
  fail?: Record<string, unknown>
  origin?: string
  principal?: 'user' | 'temporary' | 'none' | 'outage'
}

function send(method: string, path: string, options: Options = {}): Request {
  const headers = new Headers()
  principalMode = options.principal ?? 'user'
  if (options.desktop) headers.set('x-adea-client', 'desktop')
  if (options.origin) headers.set('origin', options.origin)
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

const invitationsPath = `/api/v1/workspaces/${WORKSPACE_ID}/invitations`
const revokePath = `${invitationsPath}/${INVITATION_ID}/revoke`
const membersPath = `/api/v1/workspaces/${WORKSPACE_ID}/members`
const retentionPath = `/api/v1/workspaces/${WORKSPACE_ID}/retention/status`
const params = { workspaceId: WORKSPACE_ID }
const unavailable = { code: 'workspace_unavailable', message: 'Workspace unavailable' }
const invalid = { code: 'invalid_request', message: 'Invalid request' }
const validInvite = { email: 'Ada@Example.test', role: 'member' }
const category = actualDb.RETENTION_CATEGORIES[0]
const retentionQuery = `?category=${category}&subjectId=subject-1`

beforeEach(() => {
  calls.length = 0
  failures.clear()
  principalMode = null
})

describe('invitations GET', () => {
  test('lists invitations with private no-store caching and never a token', async () => {
    const response = await invitationsRoute.GET!({
      request: send('GET', invitationsPath),
      params,
    })
    expect(await snapshot(response)).toEqual({
      body: { invitations: INVITATIONS },
      cacheControl: 'private, no-store',
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
    expect(calls.find((call) => call.name === 'authorizeWorkspace')?.args).toEqual([
      'membership.manage',
      WORKSPACE_ID,
    ])
    expect(calls.find((call) => call.name === 'listWorkspaceInvitationsForUser')?.args).toEqual([
      DATABASE,
      WORKSPACE_ID,
      PRINCIPAL,
    ])
  })

  test('sets the session cookie for a temporary principal', async () => {
    const response = await invitationsRoute.GET!({
      request: send('GET', invitationsPath, { principal: 'temporary' }),
      params,
    })
    const snap = await snapshot(response)
    expect(snap.status).toBe(200)
    expect(snap.setCookie).toContain('created-credential')
  })

  test('answers 403 from the desktop origin guard before resolving the principal', async () => {
    const response = await invitationsRoute.GET!({
      request: send('GET', invitationsPath, { desktop: true, origin: 'https://evil.test' }),
      params,
    })
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual(unavailable)
    expect(calls.some((call) => call.name === 'resolveWorkspacePrincipal')).toBe(false)
  })

  test('answers 401 workspace_unavailable without a principal', async () => {
    const response = await invitationsRoute.GET!({
      request: send('GET', invitationsPath, { principal: 'none' }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 401 })
    expect(calls.some((call) => call.name === 'listWorkspaceInvitationsForUser')).toBe(false)
  })

  test('answers 404 workspace_unavailable when membership.manage is denied', async () => {
    const response = await invitationsRoute.GET!({
      request: send('GET', invitationsPath, { authz: 'deny' }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 404 })
  })

  test.each([
    ['Invitation invalid', 400, invalid, undefined],
    [
      'Invitation already accepted',
      409,
      { code: 'invitation_conflict', message: 'Invitation already accepted' },
      undefined,
    ],
    [
      'Project read-only',
      403,
      { code: 'project_read_only', message: 'Project read-only' },
      undefined,
    ],
    ['Project sharing forbidden', 404, unavailable, undefined],
    ['Project is unavailable', 404, unavailable, undefined],
  ])('maps the store error "%s" to %i', async (message, status, body) => {
    const response = await invitationsRoute.GET!({
      request: send('GET', invitationsPath, { fail: { listInvitations: new Error(message) } }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body, status })
  })

  test('lets an unexpected store failure escape as the original error', async () => {
    await expect(
      invitationsRoute.GET!({
        request: send('GET', invitationsPath, { fail: { listInvitations: new Error('boom') } }),
        params,
      })
    ).rejects.toThrow('boom')
  })

  test('lets a principal resolution failure escape as the original error', async () => {
    await expect(
      invitationsRoute.GET!({
        request: send('GET', invitationsPath, { principal: 'outage' }),
        params,
      })
    ).rejects.toThrow('session store down')
  })
})

describe('invitations POST', () => {
  test('creates an invitation, returns the token once, and answers 201 no-store', async () => {
    const response = await invitationsRoute.POST!({
      request: send('POST', invitationsPath, { body: validInvite }),
      params,
    })
    expect(await snapshot(response)).toEqual({
      body: {
        acceptPath: '/invite#token=plain-token',
        invitation: INVITATION,
        token: 'plain-token',
      },
      cacheControl: 'no-store',
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 201,
    })
    expect(calls.find((call) => call.name === 'createWorkspaceInvitation')?.args).toEqual([
      DATABASE,
      WORKSPACE_ID,
      PRINCIPAL,
      { email: 'ada@example.test', role: 'member' },
    ])
  })

  test('answers 401 without a principal before reading the body', async () => {
    const response = await invitationsRoute.POST!({
      request: send('POST', invitationsPath, { body: '{nope', principal: 'none' }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 401 })
  })

  test('answers 404 when membership.manage is denied, before validating the body', async () => {
    const response = await invitationsRoute.POST!({
      request: send('POST', invitationsPath, { authz: 'deny', body: '{nope' }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 404 })
  })

  test.each([
    ['unparseable JSON', '{nope'],
    ['null', null],
    ['an array', ['x']],
    ['an extra key', { ...validInvite, extra: 1 }],
    ['a missing email', { role: 'member' }],
    ['a bad email', { email: 'not-an-email', role: 'member' }],
    ['a bad role', { email: 'ada@example.test', role: 'superuser' }],
  ])('answers 400 for %s before any store call', async (_label, body) => {
    const response = await invitationsRoute.POST!({
      request: send('POST', invitationsPath, { body }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: invalid, status: 400 })
    expect(calls.some((call) => call.name === 'createWorkspaceInvitation')).toBe(false)
  })

  test('answers 400 invalid_request when the store reports the invitation invalid', async () => {
    const response = await invitationsRoute.POST!({
      request: send('POST', invitationsPath, {
        body: validInvite,
        fail: { createInvitation: new Error('Invitation invalid') },
      }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: invalid, status: 400 })
  })

  test('answers 409 when the store reports the invitation already accepted', async () => {
    const response = await invitationsRoute.POST!({
      request: send('POST', invitationsPath, {
        body: validInvite,
        fail: { createInvitation: new Error('Invitation already accepted') },
      }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({
      body: { code: 'invitation_conflict', message: 'Invitation already accepted' },
      status: 409,
    })
  })

  test('lets an unexpected store failure escape as the original error', async () => {
    await expect(
      invitationsRoute.POST!({
        request: send('POST', invitationsPath, {
          body: validInvite,
          fail: { createInvitation: new Error('db down') },
        }),
        params,
      })
    ).rejects.toThrow('db down')
  })
})

describe('invitation revoke POST', () => {
  test('revokes the invitation and answers the invitation', async () => {
    const response = await revokeRoute.POST!({
      request: send('POST', revokePath),
      params: { ...params, invitationId: INVITATION_ID },
    })
    expect(await snapshot(response)).toEqual({
      body: { invitation: { ...INVITATION, status: 'revoked' } },
      cacheControl: null,
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
    expect(calls.find((call) => call.name === 'revokeWorkspaceInvitation')?.args).toEqual([
      DATABASE,
      WORKSPACE_ID,
      INVITATION_ID,
      PRINCIPAL,
    ])
  })

  test('answers 404 for an invitation id that is not a UUID, before the store', async () => {
    const response = await revokeRoute.POST!({
      request: send('POST', `${invitationsPath}/nope/revoke`),
      params: { ...params, invitationId: 'nope' },
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 404 })
    expect(calls.some((call) => call.name === 'revokeWorkspaceInvitation')).toBe(false)
  })

  test('answers 401 without a principal', async () => {
    const response = await revokeRoute.POST!({
      request: send('POST', revokePath, { principal: 'none' }),
      params: { ...params, invitationId: INVITATION_ID },
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 401 })
  })

  test('answers 404 when membership.manage is denied', async () => {
    const response = await revokeRoute.POST!({
      request: send('POST', revokePath, { authz: 'deny' }),
      params: { ...params, invitationId: INVITATION_ID },
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 404 })
  })

  test('answers 403 from the desktop origin guard before resolving the principal', async () => {
    const response = await revokeRoute.POST!({
      request: send('POST', revokePath, { desktop: true, origin: 'https://evil.test' }),
      params: { ...params, invitationId: INVITATION_ID },
    })
    expect(response.status).toBe(403)
    expect(calls.some((call) => call.name === 'resolveWorkspacePrincipal')).toBe(false)
  })

  test('maps a store "Invitation invalid" to 400', async () => {
    const response = await revokeRoute.POST!({
      request: send('POST', revokePath, {
        fail: { revokeInvitation: new Error('Invitation invalid') },
      }),
      params: { ...params, invitationId: INVITATION_ID },
    })
    expect(await snapshot(response)).toMatchObject({ body: invalid, status: 400 })
  })

  test('lets an unexpected store failure escape as the original error', async () => {
    await expect(
      revokeRoute.POST!({
        request: send('POST', revokePath, { fail: { revokeInvitation: new Error('db down') } }),
        params: { ...params, invitationId: INVITATION_ID },
      })
    ).rejects.toThrow('db down')
  })
})

describe('workspace members GET', () => {
  test('lists members with private no-store caching', async () => {
    const response = await membersRoute.GET!({
      request: send('GET', membersPath),
      params,
    })
    expect(await snapshot(response)).toEqual({
      body: { members: MEMBERS },
      cacheControl: 'private, no-store',
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
    expect(calls.find((call) => call.name === 'authorizeWorkspace')?.args).toEqual([
      'membership.read',
      WORKSPACE_ID,
    ])
  })

  test('sets the session cookie for a temporary principal', async () => {
    const response = await membersRoute.GET!({
      request: send('GET', membersPath, { principal: 'temporary' }),
      params,
    })
    const snap = await snapshot(response)
    expect(snap.status).toBe(200)
    expect(snap.setCookie).toContain('created-credential')
  })

  test('answers 403 from the desktop origin guard before resolving the principal', async () => {
    const response = await membersRoute.GET!({
      request: send('GET', membersPath, { desktop: true, origin: 'https://evil.test' }),
      params,
    })
    expect(response.status).toBe(403)
    expect(calls.some((call) => call.name === 'resolveWorkspacePrincipal')).toBe(false)
  })

  test('answers 401 without a principal', async () => {
    const response = await membersRoute.GET!({
      request: send('GET', membersPath, { principal: 'none' }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 401 })
  })

  test('answers 404 when membership.read is denied', async () => {
    const response = await membersRoute.GET!({
      request: send('GET', membersPath, { authz: 'deny' }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 404 })
  })

  test('answers 404 and lists no one when the roster read finds no membership', async () => {
    const response = await membersRoute.GET!({
      request: send('GET', membersPath, { fail: { noMembership: true } }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 404 })
  })

  test('reads the roster and the membership in one store call, before the permission check', async () => {
    await membersRoute.GET!({ request: send('GET', membersPath), params })
    const names = calls.map((call) => call.name)
    expect(names.filter((name) => name === 'readWorkspaceRosterForMember')).toHaveLength(1)
    expect(names).not.toContain('listWorkspaceMembersForUser')
    expect(names.indexOf('readWorkspaceRosterForMember')).toBeLessThan(
      names.indexOf('authorizeWorkspace')
    )
  })

  test('lets an unexpected store failure escape as the original error', async () => {
    await expect(
      membersRoute.GET!({
        request: send('GET', membersPath, { fail: { listMembers: new Error('db down') } }),
        params,
      })
    ).rejects.toThrow('db down')
  })
})

describe('retention status GET', () => {
  test('answers the status with private no-store caching and no session cookie', async () => {
    const response = await retentionRoute.GET!({
      request: send('GET', `${retentionPath}${retentionQuery}`, { principal: 'temporary' }),
      params,
    })
    expect(await snapshot(response)).toEqual({
      body: { status: RETENTION_STATUS },
      cacheControl: 'private, no-store',
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
    expect(calls.find((call) => call.name === 'authorizeWorkspace')?.args).toEqual([
      'runtime.invoke',
      WORKSPACE_ID,
    ])
    expect(calls.find((call) => call.name === 'readRetentionStatus')?.args).toEqual([
      DATABASE,
      { category, subjectId: 'subject-1', workspaceId: WORKSPACE_ID },
    ])
  })

  test('answers 403 with no-store from the desktop origin guard before resolving the principal', async () => {
    const response = await retentionRoute.GET!({
      request: send('GET', `${retentionPath}${retentionQuery}`, {
        desktop: true,
        origin: 'https://evil.test',
      }),
      params,
    })
    expect(response.status).toBe(403)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(calls.some((call) => call.name === 'resolveWorkspacePrincipal')).toBe(false)
  })

  test('answers 401 workspace_unavailable without a principal', async () => {
    const response = await retentionRoute.GET!({
      request: send('GET', `${retentionPath}${retentionQuery}`, { principal: 'none' }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 401 })
    expect(calls.some((call) => call.name === 'readRetentionStatus')).toBe(false)
  })

  test('answers 404 when runtime.invoke is denied', async () => {
    const response = await retentionRoute.GET!({
      request: send('GET', `${retentionPath}${retentionQuery}`, { authz: 'deny' }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 404 })
  })

  test.each([
    ['no category', `?subjectId=subject-1`],
    ['an unknown category', `?category=nope&subjectId=subject-1`],
    ['no subject', `?category=${category}`],
    ['a subject with a space', `?category=${category}&subjectId=bad%20subject`],
  ])('answers 400 invalid_request for %s, with no-store and no cookie', async (_label, query) => {
    const response = await retentionRoute.GET!({
      request: send('GET', `${retentionPath}${query}`, { principal: 'temporary' }),
      params,
    })
    expect(await snapshot(response)).toEqual({
      body: { code: 'invalid_request' },
      cacheControl: 'private, no-store',
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 400,
    })
    expect(calls.some((call) => call.name === 'readRetentionStatus')).toBe(false)
  })

  test('answers 400 invalid_request when the status read refuses the input', async () => {
    const response = await retentionRoute.GET!({
      request: send('GET', `${retentionPath}${retentionQuery}`, {
        fail: { readRetention: new actualDb.RetentionCleanupError('invalid_input') },
      }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({
      body: { code: 'invalid_request' },
      cacheControl: 'private, no-store',
      status: 400,
    })
  })

  test('lets any other retention refusal escape as the original error', async () => {
    await expect(
      retentionRoute.GET!({
        request: send('GET', `${retentionPath}${retentionQuery}`, {
          fail: { readRetention: new actualDb.RetentionCleanupError('hold_not_found') },
        }),
        params,
      })
    ).rejects.toThrow('hold_not_found')
  })

  test('lets an unexpected store failure escape as the original error', async () => {
    await expect(
      retentionRoute.GET!({
        request: send('GET', `${retentionPath}${retentionQuery}`, {
          fail: { readRetention: new Error('db down') },
        }),
        params,
      })
    ).rejects.toThrow('db down')
  })
})
