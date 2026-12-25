import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'

import { ensureWorkspaceLead } from '../../src/agents'
import { createDatabase, type DatabaseConnection } from '../../src/connection'
import {
  createDirectAgentTopic,
  createMessage,
  createRuntimeResultMessage,
} from '../../src/conversations'
import { createTemporaryUserSession } from '../../src/identity'
import { createLeadTurn } from '../../src/lead-turns'
import { tasks } from '../../src/schema'
import {
  completeTask,
  createTask,
  getTaskForUser,
  listTasksForUser,
  recordLeadJobTasks,
  reviewTask,
  setTaskConversationReferences,
  setTaskFollowUp,
  startTask,
  type LeadJobObservation,
} from '../../src/tasks'
import { createWorkspaceWithOwner } from '../../src/workspaces'
import { sealedBody, sealedPrompt } from '../fixtures/sealed-body'

const connectionUrl = process.env.DATABASE_URL
const write = (expectedVersion?: number) => ({
  expectedVersion,
  idempotencyKey: crypto.randomUUID(),
  requestId: crypto.randomUUID(),
})

describe.skipIf(!connectionUrl)('a message in a task conversation', () => {
  let connection: DatabaseConnection
  beforeAll(() => {
    connection = createDatabase(connectionUrl!)
  })
  afterAll(async () => connection.close())

  /** A workspace whose lead conversation can hold tasks waiting for review. */
  async function fixture() {
    const { principal } = await createTemporaryUserSession(connection.db, {
      credentialDigest: `task-reopen-${crypto.randomUUID()}`,
      expiresAt: new Date(Date.now() + 60_000),
    })
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: crypto.randomUUID(),
      name: 'Reopen',
      owner: principal,
    })
    const lead = await ensureWorkspaceLead(connection.db, workspace.id, principal)
    const topic = await createDirectAgentTopic(connection.db, workspace.id, lead.id, principal, {
      idempotencyKey: crypto.randomUUID(),
      title: 'Task chat',
    })
    const inReview = async (title = 'Back up the bot') => {
      const { id } = await createTask(
        connection.db,
        workspace.id,
        principal,
        { objective: title, title },
        write()
      )
      await setTaskConversationReferences(
        connection.db,
        workspace.id,
        id,
        principal,
        { channelId: topic.id },
        write(1)
      )
      await startTask(connection.db, workspace.id, id, principal, write(2))
      return reviewTask(connection.db, workspace.id, id, principal, write(3))
    }
    const read = async (taskId: string) =>
      (await getTaskForUser(connection.db, workspace.id, taskId, principal))!
    const body = sealedBody('One more change')
    const say = (idempotencyKey: string = crypto.randomUUID()) =>
      createMessage(connection.db, workspace.id, topic.id, principal, {
        ...body,
        idempotencyKey,
        sender: principal,
      })
    return { inReview, lead, principal, read, say, topic, workspaceId: workspace.id }
  }

  test("a follow-up's own message leaves its task in review for the fire to claim", async () => {
    const f = await fixture()
    const task = await f.inReview()
    const scheduled = await setTaskFollowUp(
      connection.db,
      f.workspaceId,
      task.id,
      f.principal,
      { op: 'schedule', title: 'Check the backup', dueAt: new Date().toISOString() },
      write(task.version)
    )
    const followUpId = scheduled.followUps![0]!.id
    const { leadTurn } = await createLeadTurn(
      connection.db,
      f.workspaceId,
      f.topic.id,
      f.principal,
      {
        ...sealedPrompt('Check the backup'),
        idempotencyKey: `task-follow-up:${followUpId}`,
      } as never
    )
    expect(await f.read(task.id)).toMatchObject({
      lifecycleState: 'in_review',
      version: scheduled.version,
    })
    const fired = await setTaskFollowUp(
      connection.db,
      f.workspaceId,
      task.id,
      f.principal,
      { op: 'fire', followUpId, intentId: leadTurn.intentId },
      write(scheduled.version)
    )
    expect(fired.lifecycleState).toBe('in_progress')
  })

  test("the agent's own answer does not send a reviewed task back to work", async () => {
    const f = await fixture()
    const task = await f.inReview()
    await createRuntimeResultMessage(connection.db, f.workspaceId, f.topic.id, f.principal, {
      bodySealed: sealedBody('Done', 'answer').bodySealed,
      executionRef: 'exe_result',
      externalSessionRef: 'session',
      idempotencyKey: crypto.randomUUID(),
      sender: { kind: 'agent', agentId: f.lead.id },
    })
    expect((await f.read(task.id)).lifecycleState).toBe('in_review')
    await f.say()
    expect((await f.read(task.id)).lifecycleState).toBe('in_progress')
  })

  async function finishedJob() {
    const f = await fixture()
    const { leadTurn } = await createLeadTurn(
      connection.db,
      f.workspaceId,
      f.topic.id,
      f.principal,
      { ...sealedPrompt('Look into it'), idempotencyKey: crypto.randomUUID() } as never
    )
    const observed = (state: LeadJobObservation['state']) =>
      recordLeadJobTasks(connection.db, f.workspaceId, f.principal, leadTurn.intentId, [
        {
          childExecutionId: `exe_${'1'.padStart(26, '0')}`,
          delegationId: `dlg_${'1'.padStart(26, '0')}`,
          role: 'reviewer',
          state,
        },
      ])
    await observed('completed')
    const [job] = await listTasksForUser(connection.db, f.workspaceId, f.principal)
    return { ...f, job: job!, observed }
  }

  test('a finished job waits for review while the person goes on chatting', async () => {
    const f = await finishedJob()
    await f.say()
    expect((await f.read(f.job.id)).lifecycleState).toBe('in_review')
  })

  test('a job task moved by hand stays when the same job is read again', async () => {
    const f = await finishedJob()
    await startTask(connection.db, f.workspaceId, f.job.id, f.principal, write(f.job.version))
    expect(await f.observed('completed')).toBe(0)
    expect((await f.read(f.job.id)).lifecycleState).toBe('in_progress')
  })

  test('a resent message neither fails nor reopens a task reviewed since', async () => {
    const f = await fixture()
    const task = await f.inReview()
    const key = crypto.randomUUID()
    const sent = await f.say(key)
    const reopened = await f.read(task.id)
    expect(reopened.lifecycleState).toBe('in_progress')
    await reviewTask(connection.db, f.workspaceId, task.id, f.principal, write(reopened.version))
    expect((await f.say(key)).id).toBe(sent.id)
    expect((await f.read(task.id)).lifecycleState).toBe('in_review')
  })

  test('a message sent while the task is being finished neither deadlocks nor reopens it', async () => {
    const f = await fixture()
    const task = await f.inReview()
    let sending: Promise<unknown> | undefined
    // Holds the task's row as another writer does until the message waits on it.
    await connection.db.transaction(async (transaction) => {
      await transaction
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, task.id))
        .for('update')
      sending = f.say()
      sending.catch(() => undefined)
      await Bun.sleep(300)
      await completeTask(
        transaction as never,
        f.workspaceId,
        task.id,
        f.principal,
        write(task.version)
      )
    })
    await sending
    expect((await f.read(task.id)).lifecycleState).toBe('completed')
  })
})
