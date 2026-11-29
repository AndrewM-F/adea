// adea#292: the workspace members route was the second largest source of Worker CPU-limit errors.
// It read the asking principal's membership for the `membership.read` check, then the roster in a
// second statement. These tests run the real route, resolver and authorization with only the
// storage below them replaced, and count the reads one request makes: one statement for the
// roster and the membership together, and no separate membership or roster read. They also pin
// that the check still decides from that membership: a caller with none is refused and sees no
// member, and a member of a workspace whose deletion is requested may still read the roster.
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
const USER = { kind: 'user' as const, userId: 'user-real' }
const CREDENTIAL = `adea_tmp_${'A'.repeat(43)}`
const DESKTOP_SESSION_ID = '00000000-0000-4000-8000-0000000000d1'
const FAKE_DATABASE = { label: 'request-database' } as unknown as AgentHqDatabase
const MEMBERS = [
  { displayName: 'Ada', role: 'owner', userId: USER.userId },
  { displayName: 'Grace', role: 'member', userId: 'user-other' },
]

const state = {
  rosterReads: 0,
  separateReads: 0,
  deletionPending: false,
  role: 'owner' as 'owner' | 'admin' | 'member' | null,
  databases: [] as unknown[],
  // adea#292 round 4: the desktop session read together with the roster.
  desktopReads: 0,
  desktopSessionUser: USER.userId as string | null,
  sessionLookups: 0,
}

const roster = () =>
  state.role
    ? {
        membership: {
          role: state.role,
          userId: USER.userId,
          workspaceId: WORKSPACE_ID,
          ...(state.deletionPending ? { deletionPending: true } : {}),
        },
        members: MEMBERS,
      }
    : { membership: null, members: [] }

const actualDb = await import('@adea-ai/db')
mock.module('@adea-ai/db', () => ({
  ...actualDb,
  resolveTemporaryUserSession: async () => USER,
  readWorkspaceRosterForMember: async (database: unknown) => {
    state.rosterReads += 1
    state.databases.push(database)
    return roster()
  },
  resolveDesktopSessionRecord: async () => {
    state.sessionLookups += 1
    return null
  },
  resolveDesktopSessionWithRoster: async (
    database: unknown,
    _lookup: unknown,
    workspaceId: string
  ) => {
    state.desktopReads += 1
    state.databases.push(database)
    expect(workspaceId).toBe(WORKSPACE_ID)
    return state.desktopSessionUser
      ? {
          data: roster(),
          session: {
            email: 'person@example.test',
            userId: state.desktopSessionUser,
            sessionId: DESKTOP_SESSION_ID,
          },
        }
      : { data: { membership: null, members: [] }, session: null }
  },
  findWorkspaceMembership: async () => {
    state.separateReads += 1
    return state.role ? { role: state.role, userId: USER.userId, workspaceId: WORKSPACE_ID } : null
  },
  listWorkspaceMembersForUser: async () => {
    state.separateReads += 1
    return MEMBERS
  },
  recordWorkspaceAuthorizationDecision: async () => undefined,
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

const { memberListProgram } = await import('../src/server/membership-route-programs')
const { runRequest } = await import('../src/server/effect/boundary')
const { membershipRouteMapping } = await import('../src/server/membership-request')

const members = (request: Request) =>
  runRequest(memberListProgram(request, WORKSPACE_ID), {
    request,
    mapping: membershipRouteMapping(request),
  })

const guest = () =>
  new Request(`https://adea.test/api/v1/workspaces/${WORKSPACE_ID}/members`, {
    headers: { authorization: `Temporary ${CREDENTIAL}` },
  })

const desktop = (workspaceId = WORKSPACE_ID) =>
  new Request(`https://adea.test/api/v1/workspaces/${workspaceId}/members`, {
    headers: {
      authorization: `Desktop ${'d'.repeat(43)}`,
      origin: 'http://127.0.0.1:1420',
      'x-adea-desktop-session': DESKTOP_SESSION_ID,
    },
  })

beforeEach(() => {
  state.desktopReads = 0
  state.desktopSessionUser = USER.userId
  state.sessionLookups = 0
  state.rosterReads = 0
  state.separateReads = 0
  state.deletionPending = false
  state.role = 'owner'
  state.databases.length = 0
})

describe('the workspace members route reads the roster and membership in one statement', () => {
  test('a member gets the roster from one read', async () => {
    const response = await members(guest())
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ members: MEMBERS })
    // Was 2: a membership read for `membership.read`, then the roster.
    expect(state.rosterReads).toBe(1)
    expect(state.separateReads).toBe(0)
    // The read goes through the request's own client.
    expect(state.databases).toEqual([FAKE_DATABASE])
  })

  test('a plain member reads the roster too', async () => {
    state.role = 'member'
    const response = await members(guest())
    expect(response.status).toBe(200)
    expect(state.rosterReads).toBe(1)
    expect(state.separateReads).toBe(0)
  })

  test('a caller with no membership is refused and sees no member', async () => {
    state.role = null
    const response = await members(guest())
    expect(response.status).toBe(404)
    expect(JSON.stringify(await response.json())).not.toContain('Grace')
    expect(state.rosterReads).toBe(1)
    expect(state.separateReads).toBe(0)
  })

  test('a member of a workspace whose deletion is requested may still read the roster', async () => {
    state.deletionPending = true
    const response = await members(guest())
    // `membership.read` stays allowed while deletion is pending, as it was with the separate read.
    expect(response.status).toBe(200)
    expect(state.rosterReads).toBe(1)
    expect(state.separateReads).toBe(0)
  })
})

describe('a desktop session is resolved in the same statement as the roster', () => {
  test('a member gets the roster from one statement in all', async () => {
    const response = await members(desktop())
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ members: MEMBERS })
    // Was 2: the session lookup, then the roster.
    expect(state.desktopReads).toBe(1)
    expect(state.sessionLookups).toBe(0)
    expect(state.rosterReads).toBe(0)
    expect(state.separateReads).toBe(0)
    expect(state.databases).toEqual([FAKE_DATABASE])
  })

  test('a live session with no membership is refused and sees no member', async () => {
    state.role = null
    const response = await members(desktop())
    expect(response.status).toBe(404)
    expect(JSON.stringify(await response.json())).not.toContain('Grace')
    expect(state.desktopReads).toBe(1)
    expect(state.rosterReads).toBe(0)
  })

  test('a refused session is 401 and nothing else is read', async () => {
    state.desktopSessionUser = null
    const response = await members(desktop())
    expect(response.status).toBe(401)
    expect(state.desktopReads).toBe(1)
    expect(state.sessionLookups).toBe(0)
    expect(state.rosterReads).toBe(0)
  })

  test('the allowlist still refuses a live session, and its rows are not used', async () => {
    process.env.ADEA_ALLOWED_EMAILS = 'someone.else@example.test'
    try {
      const response = await members(desktop())
      expect(response.status).toBe(401)
      expect(state.desktopReads).toBe(1)
      expect(state.rosterReads).toBe(0)
    } finally {
      delete process.env.ADEA_ALLOWED_EMAILS
    }
  })

  test('a malformed workspace id keeps the separate session lookup', async () => {
    const request = desktop('not-a-uuid')
    await runRequest(memberListProgram(request, 'not-a-uuid'), {
      request,
      mapping: membershipRouteMapping(request),
    })
    expect(state.desktopReads).toBe(0)
    expect(state.sessionLookups).toBe(1)
  })
})
