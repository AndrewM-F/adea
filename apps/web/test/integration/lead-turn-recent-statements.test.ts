import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import {
  channels,
  createDatabase,
  createDirectAgentTopic,
  createLeadTurn,
  createTemporaryUserSession,
  createWorkspaceWithOwner,
  ensureWorkspaceLead,
  markLeadTurnDispatchPending,
  observeLeadTurnRuntime,
  prepareLeadTurnRuntime,
  workspaces,
  type DatabaseConnection,
} from '@adea-ai/db'
import { eq } from 'drizzle-orm'
import { createLeadTurnProduct } from '../../src/server/lead-turn-product.ts'
import type { LeadRuntimeAdapter } from '../../src/server/lead-turn-runtime.ts'
import { sealedMessage } from '../fixtures/sealed-body'

/**
 * The statements a channel's lead-turn list costs. Clients poll it (the Threads panel, Home's
 * approvals, the Virtual map), and every statement counts against the Hyperdrive daily query quota,
 * so the list is read in one proven transaction whatever the number of turns: it used to prove
 * each turn three more times, which made five turns cost over 200 statements a poll.
 *
 *   DATABASE_URL=... bun test --conditions=react-server \
 *     apps/web/test/integration/lead-turn-recent-statements.test.ts
 */
const connectionUrl = process.env.DATABASE_URL
const STATEMENT_BUDGET = 20

describe.skipIf(!connectionUrl)('lead-turn list statement budget', () => {
  let connection: DatabaseConnection
  const statements: string[] = []
  beforeAll(() => {
    connection = createDatabase(connectionUrl!)
    // The driver reads `options.debug` as it sends each statement, BEGIN and COMMIT included.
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

  test('a list of any length costs a fixed handful of statements and reads as each turn alone', async () => {
    const db = connection.db
    const owner = await createTemporaryUserSession(db, {
      credentialDigest: `recent-statements-${crypto.randomUUID()}`,
      expiresAt: new Date(Date.now() + 60_000),
    })
    const { workspace } = await createWorkspaceWithOwner(db, {
      owner: owner.principal,
      name: 'Recent statements',
      idempotencyKey: crypto.randomUUID(),
    })
    const lead = await ensureWorkspaceLead(db, workspace.id, owner.principal)
    const topic = await createDirectAgentTopic(db, workspace.id, lead.id, owner.principal, {
      title: 'Lead DM',
      idempotencyKey: crypto.randomUUID(),
    })
    const product = createLeadTurnProduct(db)
    const userId = owner.principal.userId
    const turn = () =>
      createLeadTurn(db, workspace.id, topic.id, owner.principal, {
        ...sealedMessage('Coordinate this.', 'prompt'),
        idempotencyKey: crypto.randomUUID(),
      })

    await turn()
    const one = await counted(() => product.recent(workspace.id, topic.id, userId, 20))
    expect(one.result).toHaveLength(1)
    for (let index = 0; index < 4; index += 1) await turn()
    const five = await counted(() => product.recent(workspace.id, topic.id, userId, 20))
    expect(five.result).toHaveLength(5)
    expect(five.statements).toBe(one.statements)
    expect(five.statements).toBeLessThanOrEqual(STATEMENT_BUDGET)

    const latest = await counted(() => product.latest(workspace.id, topic.id, userId))
    expect(latest.statements).toBeLessThanOrEqual(STATEMENT_BUDGET)
    expect(latest.result?.intentId).toBe(five.result[0]!.intentId)

    // A poll's status reads the turn once: without an adapter it answers what the snapshot reads, at
    // the snapshot's statements, and the runtime does not read the turn a second time.
    const scope = { workspaceId: workspace.id, intentId: five.result[0]!.intentId, userId }
    const status = await counted(() => product.status(scope))
    const snapshot = await counted(() => product.snapshot(scope))
    expect(status.result).toEqual(snapshot.result)
    expect(status.statements).toBe(snapshot.statements)

    // Each listed turn is exactly what reading it on its own answers.
    for (const listed of five.result)
      expect(listed).toEqual(
        (await product.snapshot({ workspaceId: workspace.id, intentId: listed!.intentId, userId }))!
      )
  })
  /**
   * Through the relay adapter a status poll starts from its own single read of the turn, which in an
   * active direct conversation is one statement and no transaction: a prepared turn and a
   * dispatch-pending turn whose machine has no receipt yet cost that read alone, and a running turn adds only the transaction that records the machine's answer. A turn that needs the
   * full proof (an archived conversation here) costs that one transaction. It used to cost 83
   * statements in six transactions.
   */
  test('a status poll through the relay adapter reads the turn once', async () => {
    const db = connection.db
    const owner = await createTemporaryUserSession(db, {
      credentialDigest: `relay-statements-${crypto.randomUUID()}`,
      expiresAt: new Date(Date.now() + 60_000),
    })
    const { workspace } = await createWorkspaceWithOwner(db, {
      owner: owner.principal,
      name: 'Relay statements',
      idempotencyKey: crypto.randomUUID(),
    })
    const lead = await ensureWorkspaceLead(db, workspace.id, owner.principal)
    const topic = await createDirectAgentTopic(db, workspace.id, lead.id, owner.principal, {
      title: 'Lead DM',
      idempotencyKey: crypto.randomUUID(),
    })
    const admitted = await createLeadTurn(db, workspace.id, topic.id, owner.principal, {
      ...sealedMessage('Coordinate this.', 'prompt'),
      idempotencyKey: crypto.randomUUID(),
    })
    const [canonical] = await db.select().from(workspaces).where(eq(workspaces.id, workspace.id))
    const token = crypto
      .randomUUID()
      .replaceAll('-', '')
      .slice(0, 26)
      .toUpperCase()
      .replace(/[ILOU]/g, '0')
    const intentId = admitted.leadTurn.intentId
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
      dispatchId: `dispatch_${crypto.randomUUID().replaceAll('-', '')}`,
      executionId: pin.executionId,
      attemptId: pin.attemptId,
      runtimeSessionId: `ses_${token}`,
    }
    const calls: string[] = []
    const adapter = {
      async lookup() {
        calls.push('lookup')
        return {
          schemaVersion: 'pi-lead-lookup/v1',
          workspaceId: pin.workspaceId,
          intentId,
          receipt: null,
        }
      },
      async status() {
        calls.push('status')
        return { ...binding, state: 'running', status: { observedAt: new Date().toISOString() } }
      },
      async dispatch() {
        throw new Error('not dispatched here')
      },
      async progress() {
        throw new Error('not read here')
      },
      async cancel() {
        throw new Error('not cancelled here')
      },
    } satisfies LeadRuntimeAdapter
    const relay = createLeadTurnProduct(db, { adapter })
    const scope = { workspaceId: workspace.id, intentId, userId: owner.principal.userId }

    // Prepared: the machine is asked whether the turn started after all. It has no receipt, so
    // nothing is recorded and the poll is the snapshot read.
    await prepareLeadTurnRuntime(db, workspace.id, intentId, owner.principal, pin)
    const preparedSnapshot = await counted(() => relay.snapshot(scope))
    const prepared = await counted(() => relay.status(scope))
    expect(prepared.result).toEqual(preparedSnapshot.result)
    expect(preparedSnapshot.statements).toBe(1)
    expect(prepared.statements).toBe(1)
    expect(prepared.transactions).toBe(0)
    expect(calls).toEqual(['lookup'])

    // Dispatch pending with no receipt yet: the machine is asked, nothing is recorded, and the
    // poll still costs the one read.
    await markLeadTurnDispatchPending(db, workspace.id, intentId, owner.principal, pin)
    calls.length = 0
    const pendingSnapshot = await counted(() => relay.snapshot(scope))
    const pending = await counted(() => relay.status(scope))
    expect(calls).toEqual(['lookup'])
    expect(pending.result).toEqual(pendingSnapshot.result)
    expect(pending.result?.state).toBe('dispatch_pending')
    expect(pendingSnapshot.statements).toBe(1)
    expect(pending.statements).toBe(1)
    expect(pending.transactions).toBe(0)

    // The same turn in an archived conversation takes the full proof: one transaction, read once.
    const setLifecycle = (lifecycleState: 'active' | 'archived') =>
      db.update(channels).set({ lifecycleState }).where(eq(channels.id, topic.id))
    await setLifecycle('archived')
    calls.length = 0
    const archivedSnapshot = await counted(() => relay.snapshot(scope))
    const archived = await counted(() => relay.status(scope))
    expect(calls).toEqual(['lookup'])
    expect(archived.result).toEqual(archivedSnapshot.result)
    expect(archived.result?.state).toBe('dispatch_pending')
    expect(archived.statements).toBe(archivedSnapshot.statements)
    expect(archived.transactions).toBe(1)
    expect(archived.statements).toBeLessThanOrEqual(STATEMENT_BUDGET)
    await setLifecycle('active')

    // Running: the poll records the machine's answer, which costs that write's transaction only.
    await observeLeadTurnRuntime(db, workspace.id, intentId, owner.principal, {
      ...binding,
      state: 'starting',
      observedAt: new Date(Date.now() - 1_000).toISOString(),
    })
    calls.length = 0
    const running = await counted(() => relay.status(scope))
    expect(calls).toEqual(['status'])
    expect(running.result?.state).toBe('running')
    const after = await relay.snapshot(scope)
    expect(running.result).toEqual(after)
    expect(running.transactions).toBe(0)
    expect(running.statements).toBeLessThanOrEqual(1 + STATEMENT_BUDGET)
  })
})
