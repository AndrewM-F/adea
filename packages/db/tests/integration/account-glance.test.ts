// The two counts a phone's widget shows (adea#498): the same tasks, and the same reading of them, as
// the Tasks page. Needs DATABASE_URL.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import { accountGlance } from '../../src/account-glance'
import { ensureWorkspaceLead } from '../../src/agents'
import { createDatabase, type DatabaseConnection } from '../../src/connection'
import { createDirectAgentTopic } from '../../src/conversations'
import { createTemporaryUserSession } from '../../src/identity'
import { createLeadTurn } from '../../src/lead-turns'
import { setProjectVisibility } from '../../src/project-sharing'
import { createProject } from '../../src/projects'
import { leadTurnRuntime, tasks } from '../../src/schema'
import { recordLeadJobTasks, type LeadJobObservation } from '../../src/tasks'
import { addWorkspaceMembership, createWorkspaceWithOwner } from '../../src/workspaces'
import { sealedPrompt } from '../fixtures/sealed-body'

const connectionUrl = process.env.DATABASE_URL
const ulid = () =>
  Array.from(
    crypto.getRandomValues(new Uint8Array(26)),
    (byte) => '0123456789ABCDEFGHJK'[byte % 20]
  ).join('')

describe.skipIf(!connectionUrl)('account glance', () => {
  let connection: DatabaseConnection
  beforeAll(() => {
    connection = createDatabase(connectionUrl!)
  })
  afterAll(async () => connection.close())

  const user = async () =>
    (
      await createTemporaryUserSession(connection.db, {
        credentialDigest: `glance-${crypto.randomUUID()}`,
        expiresAt: new Date(Date.now() + 60_000),
      })
    ).principal

  async function fixture() {
    const owner = await user()
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      owner,
      name: 'Glance',
      idempotencyKey: crypto.randomUUID(),
    })
    const lead = await ensureWorkspaceLead(connection.db, workspace.id, owner)
    const topic = await createDirectAgentTopic(connection.db, workspace.id, lead.id, owner, {
      title: 'Main chat',
      idempotencyKey: crypto.randomUUID(),
    })
    const turn = () =>
      createLeadTurn(connection.db, workspace.id, topic.id, owner, {
        ...sealedPrompt('Fix the export'),
        idempotencyKey: crypto.randomUUID(),
      } as never)
    return { owner, workspaceId: workspace.id, topicId: topic.id, turn }
  }
  const task = async (
    f: { owner: { userId: string }; workspaceId: string },
    extra: Partial<typeof tasks.$inferInsert> = {}
  ) =>
    connection.db.insert(tasks).values({
      controlPlaneTaskId: `tsk_${ulid()}`,
      creatorUserId: f.owner.userId,
      lifecycleState: 'in_progress',
      objective: 'o',
      title: 't',
      workspaceId: f.workspaceId,
      ...extra,
    })
  const glance = (principal: Awaited<ReturnType<typeof user>>) =>
    accountGlance(connection.db, principal)

  test('counts nothing for an account without tasks, or for tasks not in progress', async () => {
    const f = await fixture()
    expect(await glance(await user())).toEqual({ needsYou: 0, working: 0 })
    for (const lifecycleState of [
      'created',
      'queued',
      'in_review',
      'completed',
      'cancelled',
    ] as const)
      await task(f, { lifecycleState })
    expect(await glance(f.owner)).toEqual({ needsYou: 0, working: 0 })
    await task(f)
    expect(await glance(f.owner)).toEqual({ needsYou: 0, working: 1 })
  })

  test('a job says itself whether it works or waits', async () => {
    const f = await fixture()
    const { intentId } = (await f.turn()).leadTurn
    const one = `dlg_${ulid()}`
    const record = (state: LeadJobObservation['state']) =>
      recordLeadJobTasks(connection.db, f.workspaceId, f.owner, intentId, [
        { delegationId: one, childExecutionId: `exe_${ulid()}`, role: 'reviewer', state },
      ])
    await record('running')
    expect(await glance(f.owner)).toEqual({ needsYou: 0, working: 1 })
    await record('awaiting_input')
    expect(await glance(f.owner)).toEqual({ needsYou: 1, working: 0 })
    await record('completed')
    expect(await glance(f.owner)).toEqual({ needsYou: 0, working: 0 })
  })

  test("a task follows its conversation's latest turn", async () => {
    const f = await fixture()
    await task(f, { channelId: f.topicId })
    const { intentId } = (await f.turn()).leadTurn
    // Not picked up by any machine: it waits on the person, as the Tasks page says.
    expect(await glance(f.owner)).toEqual({ needsYou: 1, working: 0 })
    await connection.db.insert(leadTurnRuntime).values({
      attemptId: `att_${ulid()}`,
      executionId: `exe_${ulid()}`,
      intentId,
      preparationExpiresAt: new Date(Date.now() + 60_000),
      preparationRef: `prep_${crypto.randomUUID().replaceAll('-', '')}`,
      selectionRef: `msel_${crypto.randomUUID().replaceAll('-', '')}`,
      selectionRevision: 1,
      state: 'prepared',
    })
    expect(await glance(f.owner)).toEqual({ needsYou: 0, working: 1 })
  })

  test('leaves out projects and workspaces the person may not see', async () => {
    const f = await fixture()
    const other = await user()
    const project = await createProject(connection.db, f.workspaceId, f.owner, {
      iconKey: 'research',
      name: 'Private',
    })
    await task(f, { projectId: project.id })
    expect(await glance(other)).toEqual({ needsYou: 0, working: 0 })
    await addWorkspaceMembership(connection.db, f.workspaceId, other, 'member')
    expect(await glance(other)).toEqual({ needsYou: 0, working: 1 })
    await setProjectVisibility(connection.db, f.workspaceId, project.id, f.owner, 'members')
    expect(await glance(other)).toEqual({ needsYou: 0, working: 0 })
    expect(await glance(f.owner)).toEqual({ needsYou: 0, working: 1 })
  })
})
