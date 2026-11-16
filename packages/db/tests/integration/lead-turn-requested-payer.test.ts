import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { eq, sql } from 'drizzle-orm'
import { ensureWorkspaceLead } from '../../src/agents'
import { createDatabase, type DatabaseConnection } from '../../src/connection'
import { createDirectAgentTopic } from '../../src/conversations'
import { createTemporaryUserSession } from '../../src/identity'
import { resolveLeadTurnAuthority } from '../../src/lead-turn-runtime'
import { createLeadTurn } from '../../src/lead-turns'
import { messages } from '../../src/schema'
import { leadTurnIntents } from '../../src/schema/lead-turns'
import { createWorkspaceWithOwner } from '../../src/workspaces'
import { sealedPrompt } from '../fixtures/sealed-body'

const connectionUrl = process.env.DATABASE_URL
describe.skipIf(!connectionUrl)('a payer requested for a lead turn', () => {
  let connection: DatabaseConnection
  beforeAll(() => {
    connection = createDatabase(connectionUrl!)
  })
  afterAll(async () => connection.close())

  async function fixture() {
    const owner = await createTemporaryUserSession(connection.db, {
      credentialDigest: `lead-payer-${crypto.randomUUID()}`,
      expiresAt: new Date(Date.now() + 60_000),
    })
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      owner: owner.principal,
      name: 'Lead payer',
      idempotencyKey: crypto.randomUUID(),
    })
    const lead = await ensureWorkspaceLead(connection.db, workspace.id, owner.principal)
    const topic = await createDirectAgentTopic(
      connection.db,
      workspace.id,
      lead.id,
      owner.principal,
      { title: 'Payer topic', idempotencyKey: crypto.randomUUID() }
    )
    const admit = (input: Record<string, unknown>) =>
      createLeadTurn(connection.db, workspace.id, topic.id, owner.principal, {
        ...sealedPrompt('Pay with my key'),
        idempotencyKey: crypto.randomUUID(),
        ...input,
      } as never)
    const authority = (intentId: string) =>
      resolveLeadTurnAuthority(connection.db, workspace.id, intentId, owner.principal)
    return { owner, workspace, topic, admit, authority }
  }

  test('is kept on the immutable intent and handed to the runtime authority', async () => {
    const f = await fixture()
    const paid = await f.admit({ requestedPayer: { fundingSource: 'byo_api' } })
    const open = await f.admit({})
    const [stored] = await connection.db
      .select()
      .from(leadTurnIntents)
      .where(eq(leadTurnIntents.id, paid.leadTurn.intentId))
    expect(stored?.requestedFundingSource).toBe('byo_api')
    expect((await f.authority(paid.leadTurn.intentId)).requestedFundingSource).toBe('byo_api')
    expect((await f.authority(open.leadTurn.intentId)).requestedFundingSource).toBeNull()
  })

  test('is part of the message identity: a retry with another payer conflicts', async () => {
    const f = await fixture()
    const input = {
      ...sealedPrompt('Pay with my key'),
      idempotencyKey: crypto.randomUUID(),
      requestedPayer: { fundingSource: 'byo_api' },
    }
    const first = await f.admit(input)
    expect((await f.admit(input)).leadTurn).toEqual(first.leadTurn)
    for (const changed of [{ requestedPayer: { fundingSource: 'hq_managed' } }, {}]) {
      const { requestedPayer: _payer, ...rest } = input
      await expect(f.admit({ ...rest, ...changed })).rejects.toThrow('model selection conflict')
    }
    expect(
      await connection.db.select().from(messages).where(eq(messages.channelId, f.topic.id))
    ).toHaveLength(1)
  })

  test('takes only the strict funding-source shape, and the column only the known sources', async () => {
    const f = await fixture()
    for (const requestedPayer of [
      { fundingSource: 'card' },
      { fundingSource: 'byo_api', ownerRef: 'caller-owner' },
      'byo_api',
      null,
    ])
      await expect(f.admit({ requestedPayer })).rejects.toThrow('Invalid requested payer')
    const admitted = await f.admit({})
    await expect(
      Promise.resolve(
        connection.db.execute(
          sql`update app.lead_turn_intents set requested_funding_source = 'card' where id = ${admitted.leadTurn.intentId}`
        )
      )
    ).rejects.toMatchObject({ cause: { code: '23514' } })
  })
})
