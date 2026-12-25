// Statements an open group conversation reads the database with, beside a direct chat: the list of
// its turns, and the status of a running one, as the routes and the lead-turn product read them.
//
// The signed-in person and the counting client are injected as in route-statements.test.ts; the
// route, the readers and the database are the production ones. A machine's answers are scripted.
//
//   DATABASE_URL=... bun test --conditions=react-server --conditions=development \
//     apps/web/test/integration/group-chat-statements.test.ts
import { withNativeAuthorityPorts } from '../helpers/native-authority-ports'
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { eq, inArray, is, Relations } from 'drizzle-orm'
import { PgTable } from 'drizzle-orm/pg-core'
import { drizzle } from 'drizzle-orm/postgres-js'
import { Effect } from 'effect'

import * as database from '@adea-ai/db'
import {
  addressGroupTurn,
  addWorkspaceMembership,
  createDatabase,
  createDirectAgentTopic,
  createGroupChannelWithGrants,
  createLeadTurn,
  createTemporaryUserSession,
  createWorkspaceWithOwner,
  ensureWorkspaceLead,
  groupCreationCandidatesFromGrants,
  leadTurnRuntime,
  markLeadTurnDispatchPending,
  observeLeadTurnRuntime,
  postGroupChannelMessage,
  prepareLeadTurnRuntime,
  workspaces,
  type DatabaseConnection,
  type UserPrincipalRef,
} from '@adea-ai/db'

import { createLeadTurnProduct } from '../../src/server/lead-turn-product.ts'
import type { LeadRuntimeAdapter } from '../../src/server/lead-turn-runtime.ts'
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

const ISSUED = '2026-10-01T00:00:00.000Z'

const count = async <T>(run: () => Promise<T>) => {
  statements.length = 0
  const result = await run()
  return { result, statements: [...statements] }
}

describe.skipIf(!connectionUrl)('what an open chat reads', () => {
  let connection: DatabaseConnection
  beforeAll(async () => {
    connection = createDatabase(connectionUrl!)
    // Connection setup (type discovery) is not part of any read's cost.
    await client!`select 1`
  })
  afterAll(async () => {
    await client?.end({ timeout: 5 })
    await connection?.close()
  })

  const user = async () =>
    (
      await createTemporaryUserSession(connection.db, {
        credentialDigest: randomUUID(),
        expiresAt: new Date(Date.now() + 600_000),
      })
    ).principal

  /** A direct chat and a group with the same lead, each with one running turn. */
  async function fixture() {
    const { db } = connection
    const owner = await user()
    const member = await user()
    const { workspace } = await createWorkspaceWithOwner(db, {
      idempotencyKey: randomUUID(),
      name: 'Chat statements',
      owner,
    })
    await addWorkspaceMembership(db, workspace.id, member, 'member')
    const lead = await ensureWorkspaceLead(db, workspace.id, owner)
    const [canonical] = await db.select().from(workspaces).where(eq(workspaces.id, workspace.id))
    const groupId = randomUUID()
    const audience = (participant: UserPrincipalRef, grantId: string) => ({
      expiresAt: null,
      grantId,
      groupId,
      issuedAt: ISSUED,
      participant,
      revision: 1,
      revokedAt: null,
    })
    await createGroupChannelWithGrants(db, workspace.id, owner, {
      candidates: groupCreationCandidatesFromGrants(workspace.id, {
        audienceGrants: [audience(owner, 'gra_owner'), audience(member, 'gra_member')],
        enlistmentGrants: [
          {
            agent: { agentId: lead.id, workspaceId: workspace.id },
            expiresAt: null,
            grantId: 'gra_lead',
            groupId,
            issuedAt: ISSUED,
            revision: 1,
            revokedAt: null,
          },
        ],
      }),
      channelId: groupId,
      idempotencyKey: randomUUID(),
      now: new Date().toISOString(),
      title: 'Group',
    })
    const ask = async () => {
      const posted = await postGroupChannelMessage(db, workspace.id, groupId, owner, owner, {
        message: {
          ...sealedMessage('lead, please answer', 'prompt'),
          idempotencyKey: randomUUID(),
        },
        mode: 'direct',
      })
      const asked = await addressGroupTurn(db, workspace.id, groupId, owner, {
        agentId: lead.id,
        dispatchRevision: 1,
        triggerMessageId: posted.id,
      })
      return asked.turn.leadTurnIntentId!
    }
    const direct = await createDirectAgentTopic(db, workspace.id, lead.id, owner, {
      title: 'Lead DM',
      idempotencyKey: randomUUID(),
    })
    const sent = await createLeadTurn(db, workspace.id, direct.id, owner, {
      ...sealedMessage('Coordinate this.', 'prompt'),
      idempotencyKey: randomUUID(),
    })
    /** Prepares, dispatches and starts a turn; answers what its machine reports from then on. */
    const start = async (intentId: string) => {
      const token = randomUUID()
        .replaceAll('-', '')
        .slice(0, 26)
        .toUpperCase()
        .replace(/[ILOU]/g, '0')
      const pin = {
        workspaceId: canonical!.controlPlaneWorkspaceId,
        intentId,
        executionId: `exe_${token}`,
        attemptId: `att_${token}`,
        selectionRef: `msel_${'a'.repeat(32)}`,
        selectionRevision: 1,
        preparationRef: `prep_${'b'.repeat(32)}`,
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
      }
      const binding = {
        schemaVersion: 'pi-lead-dispatch/v1' as const,
        intentId,
        dispatchId: `dispatch_${randomUUID().replaceAll('-', '')}`,
        executionId: pin.executionId,
        attemptId: pin.attemptId,
        runtimeSessionId: `ses_${token}`,
      }
      await prepareLeadTurnRuntime(db, workspace.id, intentId, owner, pin)
      await markLeadTurnDispatchPending(db, workspace.id, intentId, owner, pin)
      await observeLeadTurnRuntime(db, workspace.id, intentId, owner, {
        ...binding,
        state: 'running',
        observedAt: new Date(Date.now() - 1_000).toISOString(),
      })
      return binding
    }
    return {
      ask,
      directId: direct.id,
      directIntent: sent.leadTurn.intentId,
      groupId,
      owner,
      member,
      start,
      workspaceId: workspace.id,
    }
  }

  /**
   * On the Free plan the whole account has 100,000 queries a day, and one open group with a running
   * turn once spent 60,000 of them in fifteen minutes: 45 statements for the turns and up to 52 for
   * the turn's status, every few seconds.
   */
  test('an open group costs a handful of statements a read, near a direct chat', async () => {
    const f = await fixture()
    const groupIntent = await f.ask()
    const bindings = new Map([
      [groupIntent, await f.start(groupIntent)],
      [f.directIntent, await f.start(f.directIntent)],
    ])
    const adapter = {
      status: async (authority: { intentId: string }) => ({
        ...bindings.get(authority.intentId)!,
        state: 'running',
        status: { observedAt: new Date().toISOString() },
      }),
    } as unknown as LeadRuntimeAdapter
    const relay = createLeadTurnProduct(counted as never, { adapter })
    const poll = (intentId: string) =>
      count(() => relay.status({ workspaceId: f.workspaceId, intentId, userId: f.owner.userId }))

    const direct = await poll(f.directIntent)
    expect(direct.result?.state).toBe('running')
    expect(direct.statements).toHaveLength(1)
    // The direct attempt, the turn with its reader, and the reader's place in the group.
    const group = await poll(groupIntent)
    expect(group.result?.state).toBe('running')
    expect(group.statements).toHaveLength(3)

    // Every thirty seconds a running turn's new time is recorded, proved by the statement itself.
    await connection.db
      .update(leadTurnRuntime)
      .set({ observedAt: new Date(Date.now() - 31_000) })
      .where(inArray(leadTurnRuntime.intentId, [groupIntent, f.directIntent]))
    expect((await poll(f.directIntent)).statements).toHaveLength(2)
    expect((await poll(groupIntent)).statements).toHaveLength(4)

    const list =
      (await import('../../src/start/routes/api/v1/workspaces/$workspaceId/channels/$channelId/turns')) as unknown as RouteModule
    const turns = await count(() =>
      list.Route.server.handlers.GET({
        params: { channelId: f.groupId, workspaceId: f.workspaceId },
        request: new Request(
          `https://adea.test/api/v1/workspaces/${f.workspaceId}/channels/${f.groupId}/turns?limit=200`,
          { headers: { 'x-test-user-id': f.owner.userId } }
        ),
      })
    )
    expect(turns.result.status).toBe(200)
    expect(((await turns.result.json()) as { turns: unknown[] }).turns).toHaveLength(1)
    expect(turns.statements.length).toBeLessThanOrEqual(14)
  }, 60_000)
})
