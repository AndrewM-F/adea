import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import {
  createDatabase,
  createDirectAgentTopic,
  createLeadTurn,
  createTemporaryUserSession,
  createWorkspaceWithOwner,
  ensureWorkspaceLead,
  type DatabaseConnection,
} from '@adea-ai/db'
import { createLeadTurnProduct } from '../../src/server/lead-turn-product.ts'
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
    return { result, statements: statements.length }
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
})
