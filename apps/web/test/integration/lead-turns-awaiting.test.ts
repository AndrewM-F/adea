import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import {
  addWorkspaceMembership,
  createDatabase,
  createDirectAgentTopic,
  createLeadTurn,
  createTemporaryUserSession,
  createWorkspaceWithOwner,
  ensureWorkspaceLead,
  listAwaitingLeadTurnsForUser,
  markLeadTurnDispatchPending,
  observeLeadTurnRuntime,
  prepareLeadTurnRuntime,
  workspaces,
  type DatabaseConnection,
} from '@adea-ai/db'
import type { UserPrincipalRef } from '@adea-ai/types'
import { eq } from 'drizzle-orm'
import { sealedMessage } from '../fixtures/sealed-body'

/**
 * Home's lead sweep reads the turns that wait on the owner across the workspace in one
 * transaction, instead of one lead-turn list read per conversation (up to twenty a minute).
 *
 *   DATABASE_URL=... bun test --conditions=react-server \
 *     apps/web/test/integration/lead-turns-awaiting.test.ts
 */
const connectionUrl = process.env.DATABASE_URL

describe.skipIf(!connectionUrl)('awaiting lead turns across a workspace', () => {
  let connection: DatabaseConnection
  const statements: string[] = []
  beforeAll(() => {
    connection = createDatabase(connectionUrl!)
    ;(connection.client.options as unknown as { debug: unknown }).debug = (
      _connection: unknown,
      statement: string
    ) => statements.push(statement)
  })
  afterAll(async () => connection.close())

  async function counted<T>(run: () => Promise<T>) {
    statements.length = 0
    const result = await run()
    const transactions = statements.filter((statement) => /^\s*begin\b/i.test(statement)).length
    return { result, statements: statements.length, transactions }
  }

  test('each conversation reports its latest turn only while it waits, to a reader who may see it', async () => {
    const db = connection.db
    const session = async (name: string) =>
      createTemporaryUserSession(db, {
        credentialDigest: `awaiting-${name}-${crypto.randomUUID()}`,
        expiresAt: new Date(Date.now() + 60_000),
      })
    const owner = await session('owner')
    const { workspace } = await createWorkspaceWithOwner(db, {
      owner: owner.principal,
      name: 'Awaiting turns',
      idempotencyKey: crypto.randomUUID(),
    })
    const member = await session('member')
    await addWorkspaceMembership(db, workspace.id, member.principal, 'member')
    const lead = await ensureWorkspaceLead(db, workspace.id, owner.principal)
    const [canonical] = await db.select().from(workspaces).where(eq(workspaces.id, workspace.id))
    const conversation = async (title: string, principal: UserPrincipalRef) =>
      createDirectAgentTopic(db, workspace.id, lead.id, principal, {
        title,
        idempotencyKey: crypto.randomUUID(),
      })
    const turn = async (
      channelId: string,
      principal: UserPrincipalRef,
      state?: 'awaiting_input' | 'running'
    ) => {
      const admitted = await createLeadTurn(db, workspace.id, channelId, principal, {
        ...sealedMessage('Coordinate this.', 'prompt'),
        idempotencyKey: crypto.randomUUID(),
      })
      const intentId = admitted.leadTurn.intentId
      if (!state) return { intentId, messageId: admitted.leadTurn.messageId, dispatchId: '' }
      const token = crypto
        .randomUUID()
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
      const dispatchId = `dispatch_${crypto.randomUUID().replaceAll('-', '')}`
      await prepareLeadTurnRuntime(db, workspace.id, intentId, principal, pin)
      await markLeadTurnDispatchPending(db, workspace.id, intentId, principal, pin)
      await observeLeadTurnRuntime(db, workspace.id, intentId, principal, {
        schemaVersion: 'pi-lead-dispatch/v1',
        intentId,
        dispatchId,
        executionId: pin.executionId,
        attemptId: pin.attemptId,
        runtimeSessionId: `ses_${token}`,
        state,
        observedAt: new Date().toISOString(),
      })
      return { intentId, messageId: admitted.leadTurn.messageId, dispatchId }
    }

    const waiting = await conversation('Waiting', owner.principal)
    const running = await conversation('Running', owner.principal)
    const superseded = await conversation('Superseded', owner.principal)
    const queued = await conversation('Queued behind', owner.principal)
    const quiet = await conversation('Quiet', owner.principal)

    const owners = () =>
      counted(() => listAwaitingLeadTurnsForUser(db, workspace.id, owner.principal))
    // Nothing waits: one statement and no transaction, however many conversations there are.
    await turn(quiet.id, owner.principal)
    const none = await owners()
    expect(none.result).toEqual([])
    expect(none.transactions).toBe(0)
    expect(none.statements).toBe(1)

    const awaited = await turn(waiting.id, owner.principal, 'awaiting_input')
    await turn(running.id, owner.principal, 'running')
    await turn(superseded.id, owner.principal, 'awaiting_input')
    await turn(superseded.id, owner.principal, 'running')
    // A message its machine has not taken yet, held behind the turn that waits, does not hide it.
    const asked = await turn(queued.id, owner.principal, 'awaiting_input')
    await turn(queued.id, owner.principal)

    const some = await owners()
    const listed = (channelId: string, { intentId, messageId, dispatchId }: typeof awaited) => ({
      channelId,
      intentId,
      messageId,
      dispatchId,
    })
    expect(some.result.toSorted((a, b) => a.channelId.localeCompare(b.channelId))).toEqual(
      [listed(waiting.id, awaited), listed(queued.id, asked)].toSorted((a, b) =>
        a.channelId.localeCompare(b.channelId)
      )
    )
    expect(some.transactions).toBe(1)

    // The owner's direct conversations are theirs alone: another member is told of none of them.
    expect(await listAwaitingLeadTurnsForUser(db, workspace.id, member.principal)).toEqual([])

    // A stranger to the workspace is refused outright.
    const stranger = await session('stranger')
    await expect(
      listAwaitingLeadTurnsForUser(db, workspace.id, stranger.principal)
    ).rejects.toThrow()
  })
})
