// adea#292: the relay session-approvals route was the largest source of Worker CPU-limit errors.
// A workspace manager's primary device polls it with `?members=all`, which made two permission
// checks, and each read the same membership row; every relay request then read the workspace row
// again for its Control Plane scope. These tests run the real route, resolver and authorization
// with only the storage below them replaced, and count the reads one request makes: one statement
// for the membership and the scope together, and no separate membership or scope read. They also
// pin that the second check still decides from that row: a member who may read but not manage is
// refused the full list, and a missing membership is refused outright.
import { beforeEach, describe, expect, mock, test } from 'bun:test'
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
const DESKTOP_ORIGIN = 'http://127.0.0.1:1420'
const DESKTOP_SESSION_ID = '00000000-0000-4000-8000-0000000000d1'
const FAKE_DATABASE = { label: 'request-database' } as unknown as AgentHqDatabase

const state = {
  membershipReads: 0,
  separateReads: 0,
  deletionPending: false,
  role: 'owner' as 'owner' | 'admin' | 'member' | null,
  relayPaths: [] as string[],
  // adea#292 round 4: the desktop session read together with the membership and scope.
  desktopReads: 0,
  desktopSessionUser: USER.userId as string | null,
  sessionLookups: 0,
}

const membershipAndScope = () =>
  state.role
    ? {
        membership: {
          role: state.role,
          userId: USER.userId,
          workspaceId: WORKSPACE_ID,
          ...(state.deletionPending ? { deletionPending: true } : {}),
        },
        scope: state.deletionPending ? null : { workspaceId: CP_WORKSPACE },
      }
    : { membership: null, scope: null }

const actualDb = await import('@adea-ai/db')
mock.module('@adea-ai/db', () => ({
  ...actualDb,
  resolveTemporaryUserSession: async () => USER,
  findWorkspaceMembershipAndScope: async () => {
    state.membershipReads += 1
    return membershipAndScope()
  },
  resolveDesktopSessionRecord: async () => {
    state.sessionLookups += 1
    return null
  },
  resolveDesktopSessionWithMembershipAndScope: async (
    _database: unknown,
    _lookup: unknown,
    workspaceId: string
  ) => {
    state.desktopReads += 1
    expect(workspaceId).toBe(WORKSPACE_ID)
    return state.desktopSessionUser
      ? {
          data: membershipAndScope(),
          session: {
            email: 'person@example.test',
            userId: state.desktopSessionUser,
            sessionId: DESKTOP_SESSION_ID,
          },
        }
      : { data: { membership: null, scope: null }, session: null }
  },
  findWorkspaceMembership: async () => {
    state.separateReads += 1
    return state.role ? { role: state.role, userId: USER.userId, workspaceId: WORKSPACE_ID } : null
  },
  recordWorkspaceAuthorizationDecision: async () => undefined,
  controlPlaneScopeIds: async () => {
    state.separateReads += 1
    return { workspaceId: CP_WORKSPACE }
  },
}))

const actualDatabase = await import('../src/server/database')
mock.module('../src/server/database', () => ({
  ...actualDatabase,
  provideRequestDatabase: <A, E, R>(program: Effect.Effect<A, E, R>) =>
    Effect.provide(
      program,
      requestDatabaseLayer(() => FAKE_DATABASE)
    ),
}))

const { handlePiDeviceRelaySessionApprovals, handlePiDeviceRelaySessionApproval } =
  await import('../src/server/pi-device-relay-routes')

const namespace = {
  idFromName: (name: string) => name,
  get: () => ({
    fetch: async (request: Request) => {
      const url = new URL(request.url)
      state.relayPaths.push(`${request.method} ${url.pathname}${url.search}`)
      if (request.method === 'DELETE') return new Response(null, { status: 204 })
      return Response.json({ approvals: [] })
    },
  }),
}

const guest = (path: string, method = 'GET') =>
  new Request(`https://adea.test${path}`, {
    method,
    headers: { authorization: `Temporary ${CREDENTIAL}` },
  })

const approvals = `/api/v1/workspaces/${WORKSPACE_ID}/relay/session-approvals`
const REQUEST_ID = 'b'.repeat(32)

const desktop = (path: string, method = 'GET') =>
  new Request(`https://adea.test${path}`, {
    method,
    headers: {
      authorization: `Desktop ${'d'.repeat(43)}`,
      origin: DESKTOP_ORIGIN,
      'x-adea-desktop-session': DESKTOP_SESSION_ID,
    },
  })

beforeEach(() => {
  state.desktopReads = 0
  state.desktopSessionUser = USER.userId
  state.sessionLookups = 0
  state.membershipReads = 0
  state.separateReads = 0
  state.deletionPending = false
  state.role = 'owner'
  state.relayPaths.length = 0
})

describe('relay session approvals read the membership and scope in one statement per request', () => {
  test("a manager's full list makes one membership read for both checks", async () => {
    const response = await handlePiDeviceRelaySessionApprovals(
      guest(`${approvals}?members=all`),
      { workspaceId: WORKSPACE_ID },
      { namespace }
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ approvals: [] })
    // Was 3: `workspace.read` and `workspace.update` each read the membership row, and the
    // Control Plane scope read the workspace row again.
    expect(state.membershipReads).toBe(1)
    expect(state.separateReads).toBe(0)
    expect(state.relayPaths).toEqual(['GET /session-approvals?all=1'])
  })

  test("a member's own list makes one membership read", async () => {
    state.role = 'member'
    const response = await handlePiDeviceRelaySessionApprovals(
      guest(approvals),
      { workspaceId: WORKSPACE_ID },
      { namespace }
    )
    expect(response.status).toBe(200)
    expect(state.membershipReads).toBe(1)
    expect(state.separateReads).toBe(0)
    expect(state.relayPaths).toEqual([
      `GET /session-approvals?principal=${encodeURIComponent(`user:${USER.userId}`)}`,
    ])
  })

  test('a member who cannot manage is still refused the full list, from the same read', async () => {
    state.role = 'member'
    const response = await handlePiDeviceRelaySessionApprovals(
      guest(`${approvals}?members=all`),
      { workspaceId: WORKSPACE_ID },
      { namespace }
    )
    expect(response.status).toBe(404)
    expect(state.membershipReads).toBe(1)
    expect(state.separateReads).toBe(0)
    expect(state.relayPaths).toEqual([])
  })

  test('a caller with no membership is refused before the relay is asked', async () => {
    state.role = null
    const response = await handlePiDeviceRelaySessionApprovals(
      guest(`${approvals}?members=all`),
      { workspaceId: WORKSPACE_ID },
      { namespace }
    )
    expect(response.status).toBe(404)
    expect(state.membershipReads).toBe(1)
    expect(state.separateReads).toBe(0)
    expect(state.relayPaths).toEqual([])
  })

  test('a workspace whose deletion is requested has no scope, so the relay is never asked', async () => {
    state.deletionPending = true
    const response = await handlePiDeviceRelaySessionApprovals(
      guest(approvals),
      { workspaceId: WORKSPACE_ID },
      { namespace }
    )
    // `workspace.read` still allows a deletion-pending member; the missing scope refuses it.
    expect(response.status).toBe(404)
    expect(state.membershipReads).toBe(1)
    expect(state.separateReads).toBe(0)
    expect(state.relayPaths).toEqual([])
  })

  test("a manager closing another member's request makes one membership read", async () => {
    const other = 'user:00000000-0000-4000-8000-0000000000cc'
    const response = await handlePiDeviceRelaySessionApproval(
      guest(`${approvals}/${REQUEST_ID}?principal=${encodeURIComponent(other)}`, 'DELETE'),
      { workspaceId: WORKSPACE_ID, requestId: REQUEST_ID },
      { namespace }
    )
    expect(response.status).toBe(200)
    expect(state.membershipReads).toBe(1)
    expect(state.separateReads).toBe(0)
    expect(state.relayPaths).toHaveLength(1)
  })

  test("a member is still refused closing another member's request", async () => {
    state.role = 'member'
    const other = 'user:00000000-0000-4000-8000-0000000000cc'
    const response = await handlePiDeviceRelaySessionApproval(
      guest(`${approvals}/${REQUEST_ID}?principal=${encodeURIComponent(other)}`, 'DELETE'),
      { workspaceId: WORKSPACE_ID, requestId: REQUEST_ID },
      { namespace }
    )
    expect(response.status).toBe(404)
    expect(state.membershipReads).toBe(1)
    expect(state.separateReads).toBe(0)
    expect(state.relayPaths).toEqual([])
  })
})

describe('a desktop session is resolved in the same statement as the membership and scope', () => {
  test("a manager's full list is one statement in all", async () => {
    const response = await handlePiDeviceRelaySessionApprovals(
      desktop(`${approvals}?members=all`),
      { workspaceId: WORKSPACE_ID },
      { namespace }
    )
    expect(response.status).toBe(200)
    // Was 2: the session lookup, then the membership and scope.
    expect(state.desktopReads).toBe(1)
    expect(state.sessionLookups).toBe(0)
    expect(state.membershipReads).toBe(0)
    expect(state.separateReads).toBe(0)
    expect(state.relayPaths).toEqual(['GET /session-approvals?all=1'])
  })

  test('a member who cannot manage is still refused the full list, from the same row', async () => {
    state.role = 'member'
    const response = await handlePiDeviceRelaySessionApprovals(
      desktop(`${approvals}?members=all`),
      { workspaceId: WORKSPACE_ID },
      { namespace }
    )
    expect(response.status).toBe(404)
    expect(state.desktopReads).toBe(1)
    expect(state.membershipReads).toBe(0)
    expect(state.relayPaths).toEqual([])
  })

  test('a refused session is 401 and nothing else is read', async () => {
    state.desktopSessionUser = null
    const response = await handlePiDeviceRelaySessionApprovals(
      desktop(approvals),
      { workspaceId: WORKSPACE_ID },
      { namespace }
    )
    expect(response.status).toBe(401)
    expect(state.desktopReads).toBe(1)
    expect(state.sessionLookups).toBe(0)
    expect(state.membershipReads).toBe(0)
    expect(state.relayPaths).toEqual([])
  })

  test('the allowlist still refuses a live session, and its row is not used', async () => {
    process.env.ADEA_ALLOWED_EMAILS = 'someone.else@example.test'
    try {
      const response = await handlePiDeviceRelaySessionApprovals(
        desktop(approvals),
        { workspaceId: WORKSPACE_ID },
        { namespace }
      )
      expect(response.status).toBe(401)
      expect(state.desktopReads).toBe(1)
      expect(state.membershipReads).toBe(0)
      expect(state.relayPaths).toEqual([])
    } finally {
      delete process.env.ADEA_ALLOWED_EMAILS
    }
  })

  test('an untrusted origin is refused before any read', async () => {
    const request = new Request(`https://adea.test${approvals}`, {
      headers: {
        authorization: `Desktop ${'d'.repeat(43)}`,
        origin: 'https://evil.example.test',
        'x-adea-desktop-session': DESKTOP_SESSION_ID,
      },
    })
    const response = await handlePiDeviceRelaySessionApprovals(
      request,
      { workspaceId: WORKSPACE_ID },
      { namespace }
    )
    expect(response.status).toBeGreaterThanOrEqual(400)
    expect(state.desktopReads).toBe(0)
    expect(state.membershipReads).toBe(0)
    expect(state.relayPaths).toEqual([])
  })
})
