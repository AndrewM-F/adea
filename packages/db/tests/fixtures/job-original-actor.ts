import { createHash, randomUUID } from 'node:crypto'

import { and, eq } from 'drizzle-orm'

import type { AgentHqDatabase } from '../../src/connection'
import { agents, commandOutbox, runtimeNodes, taskSubmissions, tasks } from '../../src/schema'

/**
 * Records the one original actor that job outbound reads for a Task: a
 * `task_submissions` row, with the outbox row its foreign key needs. Only the
 * row shape is written; nothing is sealed or delivered.
 */
export async function recordJobOriginalActor(
  database: AgentHqDatabase,
  input: Readonly<{
    workspaceId: string
    taskId: string
    actorUserId: string
    runtimeNodeId: string
  }>
): Promise<void> {
  await database.transaction(async (transaction) => {
    const [task] = await transaction
      .select({ agentId: tasks.agentId, version: tasks.version })
      .from(tasks)
      .where(and(eq(tasks.workspaceId, input.workspaceId), eq(tasks.id, input.taskId)))
    if (!task?.agentId) throw new Error('job fixture needs an assigned Task')
    const [agent] = await transaction
      .select({
        profileId: agents.profileId,
        profileRevision: agents.profileRevision,
        profileVersion: agents.profileVersion,
      })
      .from(agents)
      .where(and(eq(agents.workspaceId, input.workspaceId), eq(agents.id, task.agentId)))
    const [node] = await transaction
      .select({ kind: runtimeNodes.kind })
      .from(runtimeNodes)
      .where(
        and(
          eq(runtimeNodes.workspaceId, input.workspaceId),
          eq(runtimeNodes.id, input.runtimeNodeId)
        )
      )
    if (!agent || !node) throw new Error('job fixture needs the Task agent and runtime node')
    const commandId = randomUUID()
    const requestId = randomUUID()
    const idempotencyKey = randomUUID()
    await transaction.insert(commandOutbox).values({
      id: commandId,
      workspaceId: input.workspaceId,
      requestId,
      idempotencyKey: `job.fixture:${idempotencyKey}`,
      commandType: 'job.fixture',
      payload: { taskId: input.taskId },
    })
    await transaction.insert(taskSubmissions).values({
      commandId,
      workspaceId: input.workspaceId,
      taskId: input.taskId,
      requestId,
      agentId: task.agentId,
      actorUserId: input.actorUserId,
      runtimeNodeId: input.runtimeNodeId,
      locationKind: node.kind,
      state: 'pending_delivery',
      taskVersion: task.version,
      profileId: agent.profileId,
      profileVersion: agent.profileVersion,
      profileRevision: agent.profileRevision,
      payloadHash: createHash('sha256').update(input.taskId).digest('hex'),
      idempotencyKey,
      expiresAt: new Date(Date.now() + 60_000),
    })
  })
}
