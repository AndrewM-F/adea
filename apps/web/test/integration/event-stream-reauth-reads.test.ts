// Cookie reauthorization of an open workspace event stream reads the caller's membership and
// whether events are waiting in the same statement as the principal lookup, mirroring the desktop
// session read. These tests run the production route with the real principal resolver and
// authorization over a recording fake database, so they count the statements a 30s recheck sends
// and pin member, non-member, waiting-events and expired-session behavior.
//
// No database is needed. Lane: apps/web/test/integration (react-server condition):
//   bun test --conditions=react-server --conditions=development apps/web/test/integration/event-stream-reauth-reads.test.ts

import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'

const WORKSPACE_ID = '00000000-0000-4000-8000-0000000000aa'
const USER_ID = '00000000-0000-4000-8000-0000000000a1'
const CONTROL_PLANE_ID = 'wsp_01JABCDEF0123456789ABCDEFG'
const ACCOUNT_SESSION = {
  identity: { provider: 'better-auth', subject: 'account-1' },
  profile: { email: 'owner@example.test' },
  session: { expiresAt: new Date(Date.now() + 3_600_000).toISOString(), id: 'session-1' },
}

let authSession: typeof ACCOUNT_SESSION | null = null
let member = true
let eventsWaiting = false
const statements: string[] = []
let fallbackCalls = 0
let pollCalls = 0

const actualDb = await import('@adea-ai/db')
const connection = actualDb.createDatabase('postgresql://app:secret@db.example.com:5432/agent_hq')
;(connection.client as { unsafe: unknown }).unsafe = (query: string) => {
  const sql = String(query)
  statements.push(sql)
  if (sql.includes('"app"."authorization_audit_records"')) {
    const rows: unknown[][] = []
    return Object.assign(Promise.resolve(rows), { values: () => Promise.resolve(rows) })
  }
  if (!sql.includes('"app"."auth_identities"')) {
    throw new Error(`unexpected statement: ${sql.slice(0, 160)}`)
  }
  const access = [
    member ? CONTROL_PLANE_ID : null,
    null,
    member ? WORKSPACE_ID : null,
    member ? 'member' : null,
    member ? USER_ID : null,
    member ? WORKSPACE_ID : null,
  ]
  const events = sql.includes('workspace_events') ? [eventsWaiting] : []
  const rows = [[...access, false, 'Owner', USER_ID, ...events]]
  return Object.assign(Promise.resolve(rows), { values: () => Promise.resolve(rows) })
}

mock.module('server-only', () => ({}))
mock.module('@tanstack/solid-router', () => ({
  createFileRoute: (path: string) => (options: unknown) => ({ path, options }),
}))
mock.module('@tanstack/solid-start/server', () => ({
  getRequest: () => undefined,
  setCookie: () => undefined,
}))
const actualAuthServer = await import('@adea-ai/auth/server')
mock.module('@adea-ai/auth/server', () => ({
  ...actualAuthServer,
  createBetterAuthService: () => ({ auth: {}, close: async () => {} }),
  createBetterAuthContextAdapter: () => ({
    getSession: async () => authSession,
    refreshSession: async () => authSession,
  }),
}))
mock.module('@adea-ai/db', () => ({
  ...actualDb,
  createDatabase: () => ({ db: connection.db, close: async () => {} }),
  workspaceEventWindow: async () => ({ earliest: null, latest: 0 }),
  listWorkspaceEventsAfter: async () => [],
  prepareWorkspaceEventsAfter: () => async () => {
    pollCalls += 1
    return []
  },
  classifyWorkspaceEventsForUser: async () => [],
  markEventDispatchesNotified: async () => {},
  findWorkspaceMembershipAndEvents: async () => {
    fallbackCalls += 1
    return { eventsWaiting: false, membership: null }
  },
}))
const realStream = await import('../../src/server/workspace-event-stream')
mock.module('../../src/server/workspace-event-stream', () => ({
  ...realStream,
  STREAM_POLL_MS: 60_000,
  STREAM_IDLE_POLL_MAX_MS: 60_000,
  STREAM_HEARTBEAT_MS: 60_000,
  STREAM_REAUTHORIZE_MS: 60,
}))

const { captureWaitUntil } = await import('../../src/server/background-task')
const route =
  (await import('../../src/start/routes/api/v1/workspaces/$workspaceId/events')) as unknown as {
    Route: {
      options: {
        server: {
          handlers: {
            GET: (context: {
              request: Request
              params: Record<string, string>
            }) => Promise<Response>
          }
        }
      }
    }
  }

type Stream = {
  abort: AbortController
  text: () => string
  done: Promise<void>
}
const open: Stream[] = []
const realSetTimeout = globalThis.setTimeout
const realNow = Date.now.bind(Date)

async function until(condition: () => boolean, label: string, timeoutMs = 2_000) {
  const deadline = realNow() + timeoutMs
  while (!condition()) {
    if (realNow() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => realSetTimeout(resolve, 2))
  }
}
const settle = () => new Promise((resolve) => realSetTimeout(resolve, 25))

async function connect(): Promise<Stream> {
  const abort = new AbortController()
  const response = await route.Route.options.server.handlers.GET({
    request: new Request(`https://adea.test/api/v1/workspaces/${WORKSPACE_ID}/events`, {
      headers: { cookie: 'better-auth.session_token=durable' },
      signal: abort.signal,
    }),
    params: { workspaceId: WORKSPACE_ID },
  })
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  let received = ''
  const done = (async () => {
    try {
      for (;;) {
        const chunk = await reader.read()
        if (chunk.done) return
        received += decoder.decode(chunk.value)
      }
    } catch {
      // Cancelled by the test.
    }
  })()
  const stream = { abort, text: () => received, done }
  open.push(stream)
  return stream
}

// The test runner may give one process several files, and the next one needs the real values.
const { DATABASE_URL, AUTH_SECRET } = process.env
afterAll(async () => {
  for (const [name, value] of Object.entries({ DATABASE_URL, AUTH_SECRET }))
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  await connection.close()
})

beforeEach(() => {
  process.env.DATABASE_URL = 'postgresql://app:secret@127.0.0.1:1/adea'
  process.env.AUTH_SECRET = 'x'.repeat(48)
  statements.length = 0
  fallbackCalls = 0
  pollCalls = 0
  member = true
  eventsWaiting = false
  authSession = ACCOUNT_SESSION
  captureWaitUntil(() => undefined)
})

afterEach(async () => {
  for (const stream of open.splice(0)) {
    stream.abort.abort()
    await stream.done
  }
  captureWaitUntil(undefined)
  await settle()
})

const combinedReads = () =>
  statements.filter(
    (sql) => sql.includes('"app"."auth_identities"') && sql.includes('"app"."workspace_events"')
  ).length
const fallbackReads = () =>
  statements.filter(
    (sql) =>
      sql.includes('"app"."workspace_memberships"') &&
      sql.includes('"app"."workspace_events"') &&
      !sql.includes('"app"."auth_identities"')
  ).length

describe('cookie stream reauthorization query count', () => {
  test('a member recheck reads membership and waiting events in one statement and polls at once', async () => {
    eventsWaiting = true
    const stream = await connect()
    await until(() => combinedReads() === 1, 'the combined reauthorization read')
    await until(() => pollCalls >= 1, 'the immediate poll after waiting events')

    expect(statements.filter((sql) => sql.includes('"app"."auth_identities"'))).toHaveLength(2)
    expect(combinedReads()).toBe(1)
    expect(fallbackReads()).toBe(0)
    expect(fallbackCalls).toBe(0)
    expect(stream.text()).toContain('event: workspace.position')
    expect(stream.text()).not.toContain('stream_unavailable')
  })

  test('a member with no waiting events rechecks in one statement and does not poll early', async () => {
    eventsWaiting = false
    const stream = await connect()
    await until(() => combinedReads() === 1, 'the combined reauthorization read')
    await settle()

    expect(statements.filter((sql) => sql.includes('"app"."auth_identities"'))).toHaveLength(2)
    expect(combinedReads()).toBe(1)
    expect(fallbackReads()).toBe(0)
    expect(fallbackCalls).toBe(0)
    expect(pollCalls).toBe(0)
    expect(stream.text()).not.toContain('stream_unavailable')
  })

  test('a revoked membership ends the stream at the recheck without a second membership query', async () => {
    const stream = await connect()
    member = false
    await until(() => stream.text().includes('"reason":"membership-revoked"'), 'membership-revoked')
    await stream.done

    expect(statements.filter((sql) => sql.includes('"app"."auth_identities"'))).toHaveLength(2)
    expect(combinedReads()).toBe(1)
    expect(fallbackReads()).toBe(0)
    expect(fallbackCalls).toBe(0)
    expect(stream.text()).not.toContain('"reason":"session-revoked"')
  })

  test('an expired or missing session ends the stream at the recheck with no membership query', async () => {
    const stream = await connect()
    authSession = null
    await until(() => stream.text().includes('"reason":"session-revoked"'), 'session-revoked')
    await stream.done

    expect(statements.filter((sql) => sql.includes('"app"."auth_identities"'))).toHaveLength(1)
    expect(combinedReads()).toBe(0)
    expect(fallbackReads()).toBe(0)
    expect(fallbackCalls).toBe(0)
    expect(stream.text()).not.toContain('"reason":"membership-revoked"')
  })
})
