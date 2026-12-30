// A cookie-authenticated event stream reauthorizes every 30s. Its principal lookup already joins
// the caller's membership, so it can also check for waiting events in the same statement instead
// of following it with `findWorkspaceMembershipAndEvents`. These tests resolve the real cookie and
// guest principals over a recording database and pin the one statement and its semantics.
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { Effect } from 'effect'

const WORKSPACE_ID = '00000000-0000-4000-8000-0000000000aa'
const USER_ID = '00000000-0000-4000-8000-0000000000a1'
const CONTROL_PLANE_ID = 'wsp_01JABCDEF0123456789ABCDEFG'
const TEMPORARY_CREDENTIAL = `adea_tmp_${'c'.repeat(43)}`
const ACCOUNT_SESSION = {
  identity: { provider: 'better-auth', subject: 'account-1' },
  profile: { email: 'owner@example.test' },
  session: { expiresAt: new Date(Date.now() + 3_600_000).toISOString(), id: 'session-1' },
}

let durableSession: typeof ACCOUNT_SESSION | null = null
let eventsWaiting = false
let member = true
const statements: string[] = []

mock.module('server-only', () => ({}))
mock.module('@tanstack/solid-router', () => ({
  createFileRoute: (path: string) => (options: unknown) => ({ path, options }),
}))
mock.module('@tanstack/solid-start/server', () => ({
  getRequest: () => undefined,
  setCookie: () => undefined,
}))
const { createDatabase } = await import('@adea-ai/db')
const actualAuthServer = await import('@adea-ai/auth/server')
mock.module('@adea-ai/auth/server', () => ({
  ...actualAuthServer,
  createBetterAuthService: () => ({ auth: {}, close: async () => {} }),
  createBetterAuthContextAdapter: () => ({
    getSession: async () => durableSession,
    refreshSession: async () => durableSession,
  }),
}))
const { resolveWorkspacePrincipal } = await import('../src/server/workspace-principal')

const connection = createDatabase('postgresql://app:secret@db.example.com:5432/agent_hq')
;(connection.client as { unsafe: unknown }).unsafe = (query: string) => {
  const sql = String(query)
  statements.push(sql)
  const access = [
    member ? CONTROL_PLANE_ID : null,
    null,
    member ? WORKSPACE_ID : null,
    member ? 'member' : null,
    member ? USER_ID : null,
    member ? WORKSPACE_ID : null,
  ]
  const events = sql.includes('workspace_events') ? [eventsWaiting] : []
  // The temporary-session lookup selects no display name; the account lookup does.
  const row = sql.includes('"app"."temporary_user_sessions"')
    ? [...access, false, USER_ID, ...events]
    : [...access, false, 'Owner', USER_ID, ...events]
  const rows = [row]
  return Object.assign(Promise.resolve(rows), { values: () => Promise.resolve(rows) })
}

afterAll(() => connection.close())

const dependencies = {
  database: () => connection.db,
  authConnectionString: () => undefined,
  environment: process.env,
  now: () => Date.now(),
  takeGuestCreation: () => Effect.die(new Error('no guest is created here')),
}

const cookieRequest = (cookie = 'better-auth.session_token=durable') =>
  new Request(`https://octy.ink/api/v1/workspaces/${WORKSPACE_ID}/events`, {
    headers: { cookie },
  })

beforeEach(() => {
  statements.length = 0
  durableSession = ACCOUNT_SESSION
  eventsWaiting = false
  member = true
})

describe('cookie principal workspace access with waiting events', () => {
  test('a member with waiting events is resolved in one combined statement', async () => {
    eventsWaiting = true
    const resolution = await resolveWorkspacePrincipal(cookieRequest(), {
      dependencies,
      workspaceEventsAfter: 7,
    })
    expect(resolution?.principal).toEqual({ kind: 'user', userId: USER_ID })
    expect(resolution?.workspaceAccess).toEqual({
      membership: { role: 'member', userId: USER_ID, workspaceId: WORKSPACE_ID },
      scope: { workspaceId: CONTROL_PLANE_ID },
      eventsWaiting: true,
    })
    expect(statements).toHaveLength(1)
    expect(statements[0]).toMatch(/exists \(select 1 from "app"\."workspace_events"/)
  })

  test('a member with no waiting events reports false in the same single statement', async () => {
    const resolution = await resolveWorkspacePrincipal(cookieRequest(), {
      dependencies,
      workspaceEventsAfter: 7,
    })
    expect(resolution?.workspaceAccess).toMatchObject({
      eventsWaiting: false,
      membership: { role: 'member', userId: USER_ID },
      scope: { workspaceId: CONTROL_PLANE_ID },
    })
    expect(statements).toHaveLength(1)
  })

  test('a non-member gets no membership, scope or waiting events from the same statement', async () => {
    member = false
    eventsWaiting = true
    const resolution = await resolveWorkspacePrincipal(cookieRequest(), {
      dependencies,
      workspaceEventsAfter: 7,
    })
    expect(resolution?.principal).toEqual({ kind: 'user', userId: USER_ID })
    expect(resolution?.workspaceAccess).toEqual({
      membership: null,
      scope: null,
      eventsWaiting: false,
    })
    expect(statements).toHaveLength(1)
  })

  test('an expired or missing durable session resolves to no principal and reads nothing', async () => {
    durableSession = null
    expect(
      await resolveWorkspacePrincipal(cookieRequest(), {
        dependencies,
        workspaceEventsAfter: 7,
      })
    ).toBeNull()
    expect(statements).toEqual([])
  })

  test('a guest cookie combines its membership and waiting events in one statement', async () => {
    durableSession = null
    eventsWaiting = true
    const resolution = await resolveWorkspacePrincipal(
      new Request(`https://octy.ink/api/v1/workspaces/${WORKSPACE_ID}/events`, {
        headers: { cookie: `agent_hq_temporary_session=${TEMPORARY_CREDENTIAL}` },
      }),
      { dependencies, workspaceEventsAfter: 3 }
    )
    expect(resolution).toMatchObject({
      principal: { kind: 'user', userId: USER_ID },
      temporary: true,
      workspaceAccess: {
        membership: { role: 'member', userId: USER_ID, workspaceId: WORKSPACE_ID },
        scope: { workspaceId: CONTROL_PLANE_ID },
        eventsWaiting: true,
      },
    })
    expect(statements).toHaveLength(1)
    expect(statements[0]).toMatch(/exists \(select 1 from "app"\."workspace_events"/)
  })

  test('without workspaceEventsAfter the principal statement reads no event log', async () => {
    const resolution = await resolveWorkspacePrincipal(cookieRequest(), { dependencies })
    expect(resolution?.workspaceAccess).toBeUndefined()
    expect(statements).toHaveLength(1)
    expect(statements[0]).not.toContain('workspace_events')
  })
})
