import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createAgent, ensureWorkspaceLead } from '../../src/agents'
import { createDatabase, type DatabaseConnection } from '../../src/connection'
import { createDirectAgentTopic } from '../../src/conversations'
import { createTemporaryUserSession } from '../../src/identity'
import {
  createLeadTurn,
  getLatestLeadTurnForChannel,
  listRecentLeadTurnsForChannel,
} from '../../src/lead-turns'
import { createWorkspaceWithOwner } from '../../src/workspaces'
import { sealedPrompt } from '../fixtures/sealed-body'

// The Agent view's threads panel lists the turns each conversation started, newest first.
const databaseUrl = process.env.DATABASE_URL
describe.skipIf(!databaseUrl)('recent lead turns in a channel', () => {
  let connection: DatabaseConnection
  beforeAll(() => {
    connection = createDatabase(databaseUrl!)
  })
  afterAll(() => connection.close())

  const session = () =>
    createTemporaryUserSession(connection.db, {
      credentialDigest: crypto.randomUUID(),
      expiresAt: new Date(Date.now() + 60_000),
    })

  test('a member reads the newest turns first, bounded by the limit; an outsider reads none', async () => {
    const owner = await session()
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      name: 'Recent lead turns',
      owner: owner.principal,
      idempotencyKey: crypto.randomUUID(),
    })
    const lead = await ensureWorkspaceLead(connection.db, workspace.id, owner.principal)
    const topic = await createDirectAgentTopic(
      connection.db,
      workspace.id,
      lead.id,
      owner.principal,
      { title: 'Recent', idempotencyKey: crypto.randomUUID() }
    )
    const intents: string[] = []
    for (const text of ['first', 'second', 'third']) {
      const admitted = await createLeadTurn(
        connection.db,
        workspace.id,
        topic.id,
        owner.principal,
        { ...sealedPrompt(text), idempotencyKey: crypto.randomUUID() }
      )
      intents.push(admitted.leadTurn.intentId)
    }

    const recent = await listRecentLeadTurnsForChannel(
      connection.db,
      workspace.id,
      topic.id,
      owner.principal,
      2
    )
    expect(recent.map((turn) => turn.intentId)).toEqual([intents[2], intents[1]])
    expect(
      (
        await listRecentLeadTurnsForChannel(
          connection.db,
          workspace.id,
          topic.id,
          owner.principal,
          20
        )
      ).map((turn) => turn.intentId)
    ).toEqual(intents.toReversed())
    expect(
      (await getLatestLeadTurnForChannel(connection.db, workspace.id, topic.id, owner.principal))
        ?.intentId
    ).toBe(intents[2])

    for (const limit of [0, 21, 1.5])
      await expect(
        listRecentLeadTurnsForChannel(connection.db, workspace.id, topic.id, owner.principal, limit)
      ).rejects.toThrow('LEAD_TURN_LIMIT_INVALID')
    const outsider = await session()
    await expect(
      listRecentLeadTurnsForChannel(connection.db, workspace.id, topic.id, outsider.principal, 20)
    ).rejects.toThrow()
  })

  // Only the workspace lead takes lead turns, so a conversation with any other agent has none to
  // list. Its owner reads an empty panel instead of an error; an outsider is still refused.
  test('a conversation with an agent other than the lead lists no turns to its owner', async () => {
    const owner = await session()
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      name: 'No lead turns',
      owner: owner.principal,
      idempotencyKey: crypto.randomUUID(),
    })
    const agent = await createAgent(connection.db, workspace.id, owner.principal, {
      name: 'Grace',
      profileId: 'compiler-engineer',
      profileVersion: '1.0.0',
    })
    const topic = await createDirectAgentTopic(
      connection.db,
      workspace.id,
      agent.id,
      owner.principal,
      { title: 'Not the lead', idempotencyKey: crypto.randomUUID() }
    )
    expect(
      await listRecentLeadTurnsForChannel(
        connection.db,
        workspace.id,
        topic.id,
        owner.principal,
        20
      )
    ).toEqual([])
    const outsider = await session()
    await expect(
      listRecentLeadTurnsForChannel(connection.db, workspace.id, topic.id, outsider.principal, 20)
    ).rejects.toThrow()
  })
})
