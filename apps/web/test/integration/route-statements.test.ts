// Statements a navigation route sends, counted on the database client the route itself uses.
//
// Coverage class: real route modules and handlers, real @adea-ai/db readers, a real database.
// Two seams are injected:
//   - `@tanstack/solid-router` is replaced with an identity `createFileRoute`, so the route
//     modules load under bun; the handlers are the production functions.
//   - `resolveWorkspacePrincipal` reads the caller from an `x-test-user-id` header, and
//     `applicationDatabase` returns one counting client, so every statement the handler sends
//     (authorization included) is seen. Session resolution is covered elsewhere.
//
// Lane: bun test --conditions=react-server apps/web/test/integration/route-statements.test.ts
// (DATABASE_URL). Skipped without a database.

import { withNativeAuthorityPorts } from '../helpers/native-authority-ports'
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { is, Relations } from 'drizzle-orm'
import { PgTable } from 'drizzle-orm/pg-core'
import { drizzle } from 'drizzle-orm/postgres-js'
import { Effect } from 'effect'

import * as database from '@adea-ai/db'
import {
  createDatabase,
  createMessage,
  createProjectChannel,
  createProject,
  createTemporaryUserSession,
  createWorkspaceWithOwner,
  type DatabaseConnection,
  type UserPrincipalRef,
} from '@adea-ai/db'

import { requestDatabaseLayer } from '../../src/server/effect/database'
import { sealedMessage } from '../fixtures/sealed-body'

const connectionUrl = process.env.DATABASE_URL

// The web app reaches Postgres only through @adea-ai/db, so the driver is resolved from there,
// and the counting client gets the same schema (every table and relation the package exports).
const dbPackage = dirname(fileURLToPath(import.meta.resolve('@adea-ai/db')))
const { default: postgres } = (await import(
  Bun.resolveSync('postgres', dbPackage)
)) as typeof import('postgres')
const schema = Object.fromEntries(
  Object.entries(database).filter(([, value]) => is(value, PgTable) || is(value, Relations))
)

const statements: string[] = []
const client = connectionUrl
  ? postgres(connectionUrl, {
      // postgres.js may discover types lazily on the first parameterized query; that is connection setup.
      debug: (_connection, query) => {
        if (!query.includes('from pg_catalog.pg_type')) statements.push(query)
      },
      max: 1,
      prepare: false,
    })
  : undefined
const counted = client ? drizzle(client, { schema }) : undefined

mock.module('@tanstack/solid-router', () => ({
  createFileRoute: () => (options: unknown) => options,
}))
mock.module(
  '../../src/server/workspace-principal',
  withNativeAuthorityPorts(() => ({
    resolveWorkspacePrincipal: async (request: Request) => {
      const userId = request.headers.get('x-test-user-id')
      if (!userId) return null
      return {
        clearTemporaryCredential: false,
        principal: { kind: 'user' as const, userId },
        sessionRotated: false,
        temporary: true,
      }
    },
  }))
)
mock.module('../../src/server/database', () => ({
  applicationDatabase: () => counted,
  provideRequestDatabase: <A, E, R>(program: Effect.Effect<A, E, R>) =>
    Effect.provide(
      program,
      requestDatabaseLayer(() => counted as never)
    ),
}))

type Handler = (input: { request: Request; params: Record<string, string> }) => Promise<Response>
type RouteModule = { Route: { server: { handlers: Record<'GET', Handler> } } }

describe.skipIf(!connectionUrl)('navigation route statements', () => {
  let connection: DatabaseConnection
  let owner: UserPrincipalRef
  let workspaceId: string
  let channelId: string
  let messageId: string

  beforeAll(async () => {
    connection = createDatabase(connectionUrl!)
    owner = (
      await createTemporaryUserSession(connection.db, {
        credentialDigest: `route-statements-${randomUUID()}`,
        expiresAt: new Date(Date.now() + 600_000),
      })
    ).principal
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: `route-statements-${randomUUID()}`,
      name: 'Route statements',
      owner,
    })
    workspaceId = workspace.id
    const project = await createProject(connection.db, workspaceId, owner, {
      iconKey: 'box',
      name: 'Route statements project',
    })
    const channel = await createProjectChannel(connection.db, workspaceId, project.id, owner, {
      idempotencyKey: 'route-statements',
      title: 'Route statements',
    })
    channelId = channel.id
    for (let index = 0; index < 3; index += 1) {
      const message = await createMessage(connection.db, workspaceId, channelId, owner, {
        ...sealedMessage(`message ${index}`),
        idempotencyKey: randomUUID(),
        sender: owner,
      })
      messageId = message.id
    }
    // Connection setup (type discovery) is not part of any route's cost.
    await client!`select 1`
  })
  afterAll(async () => {
    await client?.end({ timeout: 5 })
    await connection?.close()
  })

  async function get(route: RouteModule, url: string, params: Record<string, string>) {
    statements.length = 0
    const response = await route.Route.server.handlers.GET({
      params,
      request: new Request(`https://adea.test${url}`, {
        headers: { 'x-test-user-id': owner.userId },
      }),
    })
    return { body: await response.json(), statements: [...statements], status: response.status }
  }

  test('a message reads in one snapshot', async () => {
    const route =
      (await import('../../src/start/routes/api/v1/workspaces/$workspaceId/messages/$messageId')) as unknown as RouteModule
    const read = await get(route, `/api/v1/workspaces/${workspaceId}/messages/${messageId}`, {
      messageId,
      workspaceId,
    })
    expect(read.status).toBe(200)
    expect(read.body.message).toMatchObject({ channelId, id: messageId })
    // The message reader authorizes the channel itself; loading the channel first was a second
    // snapshot (and, for a group, a third) that answered the same question.
    expect(read.statements.filter((statement) => statement.startsWith('begin'))).toHaveLength(1)
    // The authorization's membership read, then begin, isolation, membership with the message, the
    // project scope, the channel, its mentions and artifact references in one union, commit. JIT is
    // off on the runtime role, not per read.
    expect(read.statements).toHaveLength(8)
    expect(read.statements).not.toContain('set local jit = off')
  })

  test('a message page reads in one snapshot', async () => {
    const route =
      (await import('../../src/start/routes/api/v1/workspaces/$workspaceId/channels/$channelId/messages')) as unknown as RouteModule
    const page = await get(
      route,
      `/api/v1/workspaces/${workspaceId}/channels/${channelId}/messages?tail=true&limit=50`,
      { channelId, workspaceId }
    )
    expect(page.status).toBe(200)
    expect(page.body.messages).toHaveLength(3)
    expect(page.statements.filter((statement) => statement.startsWith('begin'))).toHaveLength(1)
  })
})
