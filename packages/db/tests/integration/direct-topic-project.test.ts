import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { ensureWorkspaceLead } from '../../src/agents'
import { createDatabase, type DatabaseConnection } from '../../src/connection'
import { createDirectAgentTopic, listChannelsForUser } from '../../src/conversations'
import { createTemporaryUserSession } from '../../src/identity'
import { createLeadTurn } from '../../src/lead-turns'
import { readCurrentLeadTurnProduct } from '../../src/lead-turn-product'
import { archiveProject, createProject } from '../../src/projects'
import { channels, workspaces } from '../../src/schema'
import { createWorkspaceWithOwner } from '../../src/workspaces'
import { sealedPrompt } from '../fixtures/sealed-body'

const connectionUrl = process.env.DATABASE_URL
describe.skipIf(!connectionUrl)('a new topic in a project', () => {
  let connection: DatabaseConnection
  beforeAll(() => {
    connection = createDatabase(connectionUrl!)
  })
  afterAll(async () => connection.close())

  async function fixture(name: string) {
    const owner = await createTemporaryUserSession(connection.db, {
      credentialDigest: `topic-project-${crypto.randomUUID()}`,
      expiresAt: new Date(Date.now() + 60_000),
    })
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      owner: owner.principal,
      name,
      idempotencyKey: crypto.randomUUID(),
    })
    const lead = await ensureWorkspaceLead(connection.db, workspace.id, owner.principal)
    const project = await createProject(connection.db, workspace.id, owner.principal, {
      iconKey: 'engineering',
      name: `${name} project`,
    })
    return { owner, workspace, lead, project }
  }

  test('is stored on the conversation like other project-linked records, and runs lead turns', async () => {
    const f = await fixture('Topic in project')
    const topic = await createDirectAgentTopic(
      connection.db,
      f.workspace.id,
      f.lead.id,
      f.owner.principal,
      { idempotencyKey: crypto.randomUUID(), projectId: f.project.id, title: 'Plan the launch' }
    )
    expect(topic).toMatchObject({ kind: 'direct_agent', agentId: f.lead.id })
    const [row] = await connection.db.select().from(channels).where(eq(channels.id, topic.id))
    expect(row?.projectId).toBe(f.project.id)
    expect(
      (await listChannelsForUser(connection.db, f.workspace.id, f.owner.principal)).some(
        (channel) => channel.id === topic.id
      )
    ).toBe(true)
    const admitted = await createLeadTurn(
      connection.db,
      f.workspace.id,
      topic.id,
      f.owner.principal,
      { ...sealedPrompt('Start'), idempotencyKey: crypto.randomUUID() }
    )
    expect(admitted.leadTurn.state).toBe('blocked')
    // The lead turn's product evidence carries the conversation's project for Adea's records.
    const [mapped] = await connection.db
      .select({ id: workspaces.controlPlaneWorkspaceId })
      .from(workspaces)
      .where(eq(workspaces.id, f.workspace.id))
    const product = await readCurrentLeadTurnProduct(
      connection.db,
      mapped!.id,
      admitted.leadTurn.intentId
    )
    expect(product?.conversationProjectId).toBe(f.project.id)
    const loose = await createDirectAgentTopic(
      connection.db,
      f.workspace.id,
      f.lead.id,
      f.owner.principal,
      { idempotencyKey: crypto.randomUUID(), title: 'Loose' }
    )
    const outside = await createLeadTurn(
      connection.db,
      f.workspace.id,
      loose.id,
      f.owner.principal,
      {
        ...sealedPrompt('Start'),
        idempotencyKey: crypto.randomUUID(),
      }
    )
    expect(
      (await readCurrentLeadTurnProduct(connection.db, mapped!.id, outside.leadTurn.intentId))
        ?.conversationProjectId
    ).toBeNull()
  })

  test('without a project starts outside any project, with the same retry identity as before', async () => {
    const f = await fixture('Topic outside project')
    const input = { idempotencyKey: crypto.randomUUID(), title: 'Loose' }
    const first = await createDirectAgentTopic(
      connection.db,
      f.workspace.id,
      f.lead.id,
      f.owner.principal,
      input
    )
    const [row] = await connection.db.select().from(channels).where(eq(channels.id, first.id))
    expect(row?.projectId).toBeNull()
    expect(
      (
        await createDirectAgentTopic(
          connection.db,
          f.workspace.id,
          f.lead.id,
          f.owner.principal,
          input
        )
      ).id
    ).toBe(first.id)
    // The same request key with a project is another request, never a silent move.
    await expect(
      createDirectAgentTopic(connection.db, f.workspace.id, f.lead.id, f.owner.principal, {
        ...input,
        projectId: f.project.id,
      })
    ).rejects.toThrow('Channel idempotency conflict')
  })

  test('refuses an archived project, another workspace’s project and an unknown one', async () => {
    const f = await fixture('Topic project refusals')
    const other = await fixture('Other workspace')
    const archived = await createProject(connection.db, f.workspace.id, f.owner.principal, {
      iconKey: 'engineering',
      name: 'Archived',
    })
    await archiveProject(connection.db, f.workspace.id, archived.id, f.owner.principal)
    for (const projectId of [archived.id, other.project.id, crypto.randomUUID()])
      await expect(
        createDirectAgentTopic(connection.db, f.workspace.id, f.lead.id, f.owner.principal, {
          idempotencyKey: crypto.randomUUID(),
          projectId,
          title: 'Nope',
        })
      ).rejects.toThrow('Project unavailable')
    const rows = await connection.db
      .select()
      .from(channels)
      .where(eq(channels.workspaceId, f.workspace.id))
    expect(rows.every((row) => row.title !== 'Nope')).toBe(true)
  })
})
