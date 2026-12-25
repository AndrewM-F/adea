import { createHash, randomUUID } from 'node:crypto'

import {
  LEAD_JOB_MOVES,
  TASK_LEAD_JOB_DELEGATION,
  TASK_LEAD_JOB_STATES,
  applyTaskFollowUp,
  isSealedText,
  leadJobLifecycle,
  leadJobTitle,
  settleTaskFollowUps,
  storableText,
  type TaskFollowUpCommand,
  type TaskKind,
  type TaskLeadJobState,
  type TaskLifecycleState,
  type TaskPriority,
  type TaskSummary,
  type UserPrincipalRef,
} from '@adea-ai/types'
import { and, asc, desc, eq, inArray, isNull, not, or, sql } from 'drizzle-orm'

import type { AgentHqDatabase, AgentHqTransaction } from './connection'
import { attachTaskContentRef } from './content-refs'
import { requireChannelAccess } from './conversations/channels'
import { filterVisibleMessageRows } from './message-visibility'
import {
  canWriteProjectTasks,
  requireProjectAccessScope,
  requireProjectWrite,
  requireTaskAccessScope,
  type ProjectAccessScope,
  type TaskAccessScope,
  visibleTaskCondition,
  visibleTaskRowCondition,
} from './project-access'
import { taskExecutionFromAttempts } from './task-execution'
import type { WorkspaceEventType } from './event-contract'
import {
  appendWorkspaceEvent,
  appendWorkspaceEvents,
  lockWorkspaceEventSequence,
} from './transactions'
import {
  agents,
  artifacts,
  channels,
  leadTurnIntents,
  messages,
  projects,
  taskDependencies,
  taskExecutionAttempts,
  taskMutations,
  tasks,
} from './schema'
import { hashSealedPayload, unseals } from './sealed-text'
import { isWorkspaceMember } from './workspace-membership'

export type TaskCommand = Readonly<{
  correlationId?: string
  expectedVersion?: number
  idempotencyKey: string
  /**
   * The caller holds no workspace-wide write role, so this command is allowed only in a project
   * they edit (ADR 0012). It is checked with the write, against the project the task is in then.
   */
  projectEditorOnly?: boolean
  /**
   * Set for a client that opens sealed texts. Any other may not start a task whose words are
   * sealed: its runner would ask the agent to work on the placeholder it was shown.
   */
  readsSealedText?: boolean
  requestId: string
}>

export type TaskCreateInput = Readonly<{
  agentId?: string
  artifactRefs?: readonly string[]
  controlPlaneExecutionRef?: string
  controlPlaneWorkflowRef?: string
  conversation?: Readonly<{
    channelId?: string
    messageId?: string
    threadRootMessageId?: string
  }>
  dependencyIds?: readonly string[]
  /** Chosen by the device that sealed the task's text, which the seal is bound to. */
  id?: string
  kind?: TaskKind
  objective?: string
  objectiveContentRefId?: string
  priority?: TaskPriority
  projectId?: string
  title: string
}>

export type TaskUpdateInput = Readonly<{
  controlPlaneExecutionRef?: string | null
  controlPlaneWorkflowRef?: string | null
  kind?: TaskKind
  objective?: string
  objectiveContentRefId?: string
  priority?: TaskPriority
  title?: string
}>

type Database = AgentHqDatabase | AgentHqTransaction
type TaskRow = typeof tasks.$inferSelect

async function requireMembership(
  database: Database,
  workspaceId: string,
  principal: UserPrincipalRef
) {
  if (!(await isWorkspaceMember(database, workspaceId, principal)))
    throw new Error('Task unavailable')
}

async function requireActiveProject(database: Database, workspaceId: string, projectId: string) {
  const [project] = await database
    .select({ id: projects.id })
    .from(projects)
    .where(
      and(
        eq(projects.id, projectId),
        eq(projects.workspaceId, workspaceId),
        eq(projects.lifecycleState, 'active')
      )
    )
    .limit(1)
  if (!project) throw new Error('Project unavailable')
}

async function requireActiveAgent(database: Database, workspaceId: string, agentId: string) {
  const [agent] = await database
    .select({ id: agents.id })
    .from(agents)
    .where(
      and(
        eq(agents.id, agentId),
        eq(agents.workspaceId, workspaceId),
        eq(agents.lifecycleState, 'active')
      )
    )
    .limit(1)
  if (!agent) throw new Error('Agent unavailable')
}

/** The two child reads a task summary needs, fetched together. */
type TaskSummaryReads = Readonly<{
  dependencies: readonly { id: string; lifecycleState: TaskLifecycleState | null }[]
  executions: readonly {
    attempt: number
    change: (typeof taskExecutionAttempts.$inferSelect)['change']
    locationKind: (typeof taskExecutionAttempts.$inferSelect)['locationKind']
    recordedAt: Date
    runtimeNodeId: string
  }[]
}>

/** Single-task convenience wrapper; lists use the batched read instead. */
async function summarize(
  database: Database,
  row: TaskRow,
  scope: TaskAccessScope
): Promise<TaskSummary> {
  const reads = await readTaskSummaryReads(database, scope, [row.id])
  return summarizeRow(row, reads.get(row.id) ?? { dependencies: [], executions: [] })
}

async function readTaskSummaryReads(
  database: Database,
  scope: TaskAccessScope,
  taskIds: readonly string[]
): Promise<Map<string, TaskSummaryReads>> {
  const { workspaceId } = scope
  const byTask = new Map<
    string,
    {
      dependencies: { id: string; lifecycleState: TaskLifecycleState | null }[]
      executions: TaskSummaryReads['executions'][number][]
    }
  >()
  if (taskIds.length === 0) return byTask
  for (const taskId of taskIds) byTask.set(taskId, { dependencies: [], executions: [] as never[] })
  // Two queries for the whole page, not two per task. `listTasksForUser` runs
  // on the workspace read endpoint, so the old shape cost 2N+2 round trips and
  // scaled with the workspace's task count.
  const [dependencyRows, attemptRows] = await Promise.all([
    database
      .select({
        id: taskDependencies.dependsOnTaskId,
        // A dependency the reader cannot see still holds the task back, so its id stays; its state
        // is not said.
        lifecycleState: sql<TaskLifecycleState | null>`case when ${visibleTaskRowCondition(scope)} then ${tasks.lifecycleState} end`,
        taskId: taskDependencies.taskId,
      })
      .from(taskDependencies)
      .leftJoin(tasks, eq(tasks.id, taskDependencies.dependsOnTaskId))
      .where(
        and(
          eq(taskDependencies.workspaceId, workspaceId),
          inArray(taskDependencies.taskId, [...taskIds])
        )
      )
      .orderBy(asc(taskDependencies.dependsOnTaskId)),
    // Where the work ran, per attempt (#671). Absent until an attempt is
    // recorded, so a task's history can answer the question after the fact
    // rather than only while it is selected.
    database
      .select({
        attempt: taskExecutionAttempts.attempt,
        change: taskExecutionAttempts.change,
        locationKind: taskExecutionAttempts.locationKind,
        recordedAt: taskExecutionAttempts.createdAt,
        runtimeNodeId: taskExecutionAttempts.runtimeNodeId,
        taskId: taskExecutionAttempts.taskId,
      })
      .from(taskExecutionAttempts)
      .where(
        and(
          eq(taskExecutionAttempts.workspaceId, workspaceId),
          inArray(taskExecutionAttempts.taskId, [...taskIds])
        )
      )
      .orderBy(asc(taskExecutionAttempts.attempt)),
  ])
  for (const row of dependencyRows) byTask.get(row.taskId)?.dependencies.push(row)
  for (const row of attemptRows)
    byTask.get(row.taskId)?.executions.push({
      attempt: row.attempt,
      change: row.change,
      locationKind: row.locationKind,
      recordedAt: row.recordedAt,
      runtimeNodeId: row.runtimeNodeId,
    })
  return byTask
}

function summarizeRow(row: TaskRow, reads: TaskSummaryReads): TaskSummary {
  const { dependencies, executions } = reads
  const archived = dependencies.flatMap(({ id, lifecycleState }) =>
    lifecycleState === 'archived' ? [id] : []
  )
  const execution = taskExecutionFromAttempts(
    executions.map((entry) => ({
      attempt: entry.attempt,
      change: entry.change,
      locationKind: entry.locationKind,
      recordedAt: entry.recordedAt.toISOString(),
      runtimeNodeId: entry.runtimeNodeId,
    }))
  )
  return Object.freeze({
    ...(row.agentId ? { agentId: row.agentId } : {}),
    artifactRefs: Object.freeze([...row.artifactRefs]),
    ...(row.controlPlaneExecutionRef
      ? { controlPlaneExecutionRef: row.controlPlaneExecutionRef }
      : {}),
    ...(row.controlPlaneWorkflowRef
      ? { controlPlaneWorkflowRef: row.controlPlaneWorkflowRef }
      : {}),
    conversation: Object.freeze({
      ...(row.channelId ? { channelId: row.channelId } : {}),
      ...(row.messageId ? { messageId: row.messageId } : {}),
      ...(row.threadRootMessageId ? { threadRootMessageId: row.threadRootMessageId } : {}),
    }),
    createdAt: row.createdAt.toISOString(),
    creator: Object.freeze({ kind: 'user' as const, userId: row.creatorUserId }),
    dependencyIds: Object.freeze(dependencies.map(({ id }) => id)),
    ...(archived.length ? { archivedDependencyIds: Object.freeze(archived) } : {}),
    ...(execution ? { execution } : {}),
    ...(row.followUps.length
      ? { followUps: Object.freeze(row.followUps.map((entry) => Object.freeze({ ...entry }))) }
      : {}),
    id: row.id,
    ...(row.leadIntentId && row.leadDelegationId && row.leadRole && row.leadJobState
      ? {
          job: Object.freeze({
            intentId: row.leadIntentId,
            delegationId: row.leadDelegationId,
            role: row.leadRole,
            state: row.leadJobState,
          }),
        }
      : {}),
    kind: row.kind,
    lifecycleState: row.lifecycleState,
    ...(row.objective ? { objective: row.objective } : {}),
    ...(row.objectiveContentRefId ? { objectiveContentRefId: row.objectiveContentRefId } : {}),
    priority: row.priority,
    ...(row.projectId ? { projectId: row.projectId } : {}),
    title: row.title,
    updatedAt: row.updatedAt.toISOString(),
    version: row.version,
    workspaceId: row.workspaceId,
  })
}

/** A task this person can see; any other answers like a missing one. */
async function requireTask(database: Database, taskId: string, scope: TaskAccessScope) {
  const [task] = await database
    .select()
    .from(tasks)
    .where(
      and(
        eq(tasks.id, taskId),
        eq(tasks.workspaceId, scope.workspaceId),
        visibleTaskRowCondition(scope)
      )
    )
    .limit(1)
  if (!task) throw new Error('Task unavailable')
  return task
}

function requireExpectedVersion(row: TaskRow, command: TaskCommand) {
  if (!Number.isInteger(command.expectedVersion) || command.expectedVersion !== row.version)
    throw new Error('Task version conflict')
}

/** A client that shows a sealed task as a placeholder must be updated before it runs one. */
function requireReadableWork(row: TaskRow, command: TaskCommand, followUpId?: string) {
  const asked = row.followUps.find(({ id }) => id === followUpId)?.title
  if (!command.readsSealedText && [row.title, row.objective, asked].some(isSealedText))
    throw new Error('Task unavailable')
}

function requireUpdated(row: TaskRow | undefined): TaskRow {
  if (!row) throw new Error('Task version conflict')
  return row
}

/** A stored answer is given only to someone who can see the task where it is now. */
async function requireTaskRead(
  database: Database,
  workspaceId: string,
  taskId: string,
  principal: UserPrincipalRef
) {
  await requireTask(
    database,
    taskId,
    await requireTaskAccessScope(database, workspaceId, principal, 'Task unavailable')
  )
}

async function runMutation(
  transaction: AgentHqTransaction,
  workspaceId: string,
  principal: UserPrincipalRef,
  commandType: string,
  eventType: WorkspaceEventType,
  payload: unknown,
  command: TaskCommand,
  mutate: () => Promise<TaskSummary>
): Promise<TaskSummary> {
  if (!command.idempotencyKey.trim() || !command.requestId.trim())
    throw new Error('Task command metadata invalid')
  const payloadHash = hashSealedPayload(payload)
  const [reservation] = await transaction
    .insert(taskMutations)
    .values({
      commandType,
      correlationId: command.correlationId?.trim() || null,
      idempotencyKey: command.idempotencyKey.trim(),
      payloadHash,
      requestId: command.requestId,
      workspaceId,
    })
    .onConflictDoNothing({ target: [taskMutations.workspaceId, taskMutations.idempotencyKey] })
    .returning({ id: taskMutations.id })
  if (!reservation) {
    const [existing] = await transaction
      .select()
      .from(taskMutations)
      .where(
        and(
          eq(taskMutations.workspaceId, workspaceId),
          eq(taskMutations.idempotencyKey, command.idempotencyKey.trim())
        )
      )
      .limit(1)
    if (
      !existing ||
      existing.commandType !== commandType ||
      existing.payloadHash !== payloadHash ||
      !existing.resultSnapshot
    )
      throw new Error('Task idempotency conflict')
    await requireTaskRead(transaction, workspaceId, existing.resultSnapshot.id, principal)
    return Object.freeze(existing.resultSnapshot)
  }
  const result = await mutate()
  await transaction
    .update(taskMutations)
    .set({
      resultSnapshot: result,
      resultingVersion: result.version,
      taskId: result.id,
      updatedAt: new Date(),
    })
    .where(eq(taskMutations.id, reservation.id))
  await appendWorkspaceEvent(transaction, {
    eventType,
    payload: {
      actorUserId: principal.userId,
      correlationId: command.correlationId ?? null,
      idempotencyKey: command.idempotencyKey,
      requestId: command.requestId,
      taskId: result.id,
      version: result.version,
    },
    workspaceId,
  })
  return result
}

function requireTaskWrite(
  scope: ProjectAccessScope,
  projectId: string | null | undefined,
  command: TaskCommand,
  unavailable: string
) {
  requireProjectWrite(scope, projectId, unavailable)
  if (command.projectEditorOnly && !canWriteProjectTasks(scope, projectId))
    throw new Error(unavailable)
}

const ARTIFACT_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

type TaskConversationInput = Readonly<{
  channelId?: string | null
  messageId?: string | null
  threadRootMessageId?: string | null
}>

/**
 * The conversation a task may link: one the person can open. What the task already links stays, so
 * someone who cannot see it can still save the task.
 */
async function requireConversation(
  database: Database,
  workspaceId: string,
  principal: UserPrincipalRef,
  conversation: TaskConversationInput,
  linkedChannelId?: string | null
) {
  const messageIds = [
    ...new Set(
      [conversation.messageId, conversation.threadRootMessageId].filter((id): id is string =>
        Boolean(id)
      )
    ),
  ]
  const named = messageIds.length
    ? await database
        .select({
          channelId: messages.channelId,
          id: messages.id,
          replyToMessageId: messages.replyToMessageId,
          threadRootMessageId: messages.threadRootMessageId,
        })
        .from(messages)
        .where(and(eq(messages.workspaceId, workspaceId), inArray(messages.id, messageIds)))
    : []
  const channelId = conversation.channelId ?? named[0]?.channelId ?? null
  if (named.length !== messageIds.length || named.some((row) => row.channelId !== channelId))
    throw new Error('Message unavailable')
  if (channelId && channelId !== linkedChannelId) {
    const channel = await requireChannelAccess(database, workspaceId, channelId, principal).catch(
      (error: unknown) => {
        // A message named alone answers as an unknown one would.
        if (!conversation.channelId && String(error).includes('Channel unavailable'))
          throw new Error('Message unavailable')
        throw error
      }
    )
    if (channel.lifecycleState !== 'active')
      throw new Error(conversation.channelId ? 'Channel unavailable' : 'Message unavailable')
    if ((await filterVisibleMessageRows(database, named)).length !== named.length)
      throw new Error('Message unavailable')
  }
  return {
    channelId,
    messageId: conversation.messageId ?? null,
    threadRootMessageId: conversation.threadRootMessageId ?? null,
  }
}

/** The files a task may list: live ones, and of those it does not list yet, ones the person sees. */
async function requireArtifacts(
  database: Database,
  workspaceId: string,
  principal: UserPrincipalRef,
  artifactRefs: readonly string[],
  listed: readonly string[] = []
) {
  if (!artifactRefs.length) return
  const scope = await requireTaskAccessScope(database, workspaceId, principal, 'Task unavailable')
  const visible = visibleTaskCondition(database, artifacts.taskId, scope)
  const available = await database
    .select({ id: artifacts.id })
    .from(artifacts)
    .where(
      and(
        eq(artifacts.workspaceId, workspaceId),
        eq(artifacts.deletionState, 'active'),
        inArray(artifacts.id, [...artifactRefs]),
        listed.length ? or(visible, inArray(artifacts.id, [...listed])) : visible
      )
    )
  if (available.length !== artifactRefs.length) throw new Error('Task Artifact unavailable')
}

async function validateDependencies(
  database: Database,
  workspaceId: string,
  principal: UserPrincipalRef,
  taskId: string,
  dependencyIds: readonly string[]
) {
  if (new Set(dependencyIds).size !== dependencyIds.length || dependencyIds.includes(taskId))
    throw new Error('Task dependency conflict')
  const existing = await database
    .select({ dependsOnTaskId: taskDependencies.dependsOnTaskId, taskId: taskDependencies.taskId })
    .from(taskDependencies)
    .where(eq(taskDependencies.workspaceId, workspaceId))
  if (dependencyIds.length) {
    const scope = await requireTaskAccessScope(database, workspaceId, principal, 'Task unavailable')
    const found = await database
      .select({ id: tasks.id, visible: sql<boolean>`${visibleTaskRowCondition(scope)}` })
      .from(tasks)
      .where(and(eq(tasks.workspaceId, workspaceId), inArray(tasks.id, [...dependencyIds])))
    // A task it already waits on stays, though this person may not see that one.
    const linked = new Set(
      existing.filter((edge) => edge.taskId === taskId).map((edge) => edge.dependsOnTaskId)
    )
    if (
      found.length !== dependencyIds.length ||
      found.some((row) => !linked.has(row.id) && !row.visible)
    )
      throw new Error('Task dependency unavailable')
  }
  const graph = new Map<string, string[]>()
  for (const edge of existing) {
    if (edge.taskId !== taskId)
      graph.set(edge.taskId, [...(graph.get(edge.taskId) ?? []), edge.dependsOnTaskId])
  }
  graph.set(taskId, [...dependencyIds])
  const reachesTask = (node: string, seen: Set<string>): boolean => {
    if (node === taskId) return true
    if (seen.has(node)) return false
    seen.add(node)
    return (graph.get(node) ?? []).some((next) => reachesTask(next, seen))
  }
  if (dependencyIds.some((id) => reachesTask(id, new Set())))
    throw new Error('Task dependency cycle')
}

export async function createTask(
  database: AgentHqDatabase,
  workspaceId: string,
  principal: UserPrincipalRef,
  input: TaskCreateInput,
  command: TaskCommand
): Promise<TaskSummary> {
  // A retry may come with another id for the same task; the first one stands.
  const { id, ...payload } = input
  return database.transaction(async (transaction) => {
    await requireMembership(transaction, workspaceId, principal)
    return runMutation(
      transaction,
      workspaceId,
      principal,
      'task.create',
      'task.created',
      payload,
      command,
      async () => {
        if (Boolean(input.objective?.trim()) === Boolean(input.objectiveContentRefId))
          throw new Error('Task objective invalid')
        if (input.agentId) await requireActiveAgent(transaction, workspaceId, input.agentId)
        if (input.projectId || command.projectEditorOnly)
          requireTaskWrite(
            await requireProjectAccessScope(
              transaction,
              workspaceId,
              principal,
              'Task unavailable'
            ),
            input.projectId,
            command,
            'Project unavailable'
          )
        if (input.projectId) {
          await requireActiveProject(transaction, workspaceId, input.projectId)
        }
        const artifactRefs = [...new Set(input.artifactRefs?.map((value) => value.trim()) ?? [])]
        if (artifactRefs.some((value) => !value)) throw new Error('Task Artifact reference invalid')
        // A new task may also list links and source references, which name no stored file.
        await requireArtifacts(
          transaction,
          workspaceId,
          principal,
          artifactRefs.filter((ref) => ARTIFACT_ID.test(ref))
        )
        const conversation = await requireConversation(
          transaction,
          workspaceId,
          principal,
          input.conversation ?? {}
        )
        const [created] = await transaction
          .insert(tasks)
          .values({
            agentId: input.agentId ?? null,
            ...(id ? { id } : {}),
            artifactRefs,
            ...conversation,
            controlPlaneExecutionRef: input.controlPlaneExecutionRef?.trim() || null,
            controlPlaneWorkflowRef: input.controlPlaneWorkflowRef?.trim() || null,
            creatorUserId: principal.userId,
            kind: input.kind ?? 'feature',
            objective: input.objective?.trim() || null,
            objectiveContentRefId: input.objectiveContentRefId ?? null,
            priority: input.priority ?? 'normal',
            projectId: input.projectId ?? null,
            title: input.title.trim(),
            workspaceId,
          })
          .returning()
        if (!created) throw new Error('Task creation failed')
        if (input.objectiveContentRefId)
          await attachTaskContentRef(
            transaction,
            workspaceId,
            input.objectiveContentRefId,
            created.id,
            'task_objective'
          )
        await validateDependencies(
          transaction,
          workspaceId,
          principal,
          created.id,
          input.dependencyIds ?? []
        )
        if (input.dependencyIds?.length)
          await transaction.insert(taskDependencies).values(
            input.dependencyIds.map((dependsOnTaskId) => ({
              dependsOnTaskId,
              taskId: created.id,
              workspaceId,
            }))
          )
        return summarize(
          transaction,
          created,
          await requireTaskAccessScope(transaction, workspaceId, principal, 'Task unavailable')
        )
      }
    )
  })
}

/** Default page for a task list read, matching the other list surfaces. */
/** Marks a task its reader cannot change, so no surface offers them a control that is refused. */
function forReader(scope: ProjectAccessScope, task: TaskSummary): TaskSummary {
  return canWriteProjectTasks(scope, task.projectId)
    ? task
    : Object.freeze({ ...task, readOnly: true as const })
}

const TASK_LIST_MAX = 200

export async function listTasksForUser(
  database: AgentHqDatabase,
  workspaceId: string,
  principal: UserPrincipalRef,
  options: Readonly<{ includeArchived?: boolean; limit?: number }> = {}
): Promise<TaskSummary[]> {
  const scope = await requireTaskAccessScope(database, workspaceId, principal, 'Task unavailable')
  // Bounded, like `search` and `listMessagesForUser`. This read is reachable
  // from the workspace bootstrap endpoint, so an unbounded scan of every task
  // in a workspace was both a round-trip problem and a resource one.
  const limit = Math.min(Math.max(options.limit ?? TASK_LIST_MAX, 1), TASK_LIST_MAX)
  const rows = await database
    .select()
    .from(tasks)
    .where(
      and(
        eq(tasks.workspaceId, workspaceId),
        visibleTaskRowCondition(scope),
        ...(options.includeArchived ? [] : [not(eq(tasks.lifecycleState, 'archived'))])
      )
    )
    // Open work first, then the newest: past the bound, finished tasks give way, so a task still
    // waiting or running never drops off the board. The page is returned oldest first, as before.
    .orderBy(
      inArray(tasks.lifecycleState, ['completed', 'cancelled', 'archived']),
      desc(tasks.createdAt),
      desc(tasks.id)
    )
    .limit(limit)
    .then((page) =>
      page.toSorted(
        (left, right) =>
          left.createdAt.getTime() - right.createdAt.getTime() || (left.id < right.id ? -1 : 1)
      )
    )
  const reads = await readTaskSummaryReads(
    database,
    scope,
    rows.map((row) => row.id)
  )
  return rows.map((row) =>
    forReader(scope, summarizeRow(row, reads.get(row.id) ?? { dependencies: [], executions: [] }))
  )
}

export async function getTaskForUser(
  database: AgentHqDatabase,
  workspaceId: string,
  taskId: string,
  principal: UserPrincipalRef,
  options: Readonly<{ includeArchived?: boolean }> = {}
): Promise<TaskSummary | null> {
  const scope = await requireTaskAccessScope(
    database,
    workspaceId,
    principal,
    'Task unavailable'
  ).catch(() => null)
  if (!scope) return null
  const [row] = await database
    .select({ task: tasks })
    .from(tasks)
    .where(
      and(
        eq(tasks.id, taskId),
        eq(tasks.workspaceId, workspaceId),
        visibleTaskRowCondition(scope),
        ...(options.includeArchived ? [] : [not(eq(tasks.lifecycleState, 'archived'))])
      )
    )
    .limit(1)
  if (!row) return null
  return forReader(scope, await summarize(database, row.task, scope))
}

async function mutateExisting(
  database: Database,
  workspaceId: string,
  taskId: string,
  principal: UserPrincipalRef,
  commandType: string,
  eventType: WorkspaceEventType,
  payload: Record<string, unknown>,
  command: TaskCommand,
  mutate: (transaction: AgentHqTransaction, row: TaskRow) => Promise<TaskRow>
): Promise<TaskSummary> {
  return database.transaction(async (transaction) => {
    await requireMembership(transaction, workspaceId, principal)
    return runMutation(
      transaction,
      workspaceId,
      principal,
      commandType,
      eventType,
      { ...payload, expectedVersion: command.expectedVersion, taskId },
      command,
      async () => {
        const scope = await requireTaskAccessScope(
          transaction,
          workspaceId,
          principal,
          'Task unavailable'
        )
        const row = await requireTask(transaction, taskId, scope)
        // A viewer of a members-only project cannot change its tasks.
        requireTaskWrite(scope, row.projectId, command, 'Task unavailable')
        requireExpectedVersion(row, command)
        if (row.lifecycleState === 'archived') throw new Error('Task unavailable')
        return summarize(transaction, await mutate(transaction, row), scope)
      }
    )
  })
}

export async function updateTask(
  database: AgentHqDatabase,
  workspaceId: string,
  taskId: string,
  principal: UserPrincipalRef,
  input: TaskUpdateInput,
  command: TaskCommand
) {
  if (input.objective !== undefined && input.objectiveContentRefId !== undefined)
    throw new Error('Task objective invalid')
  if (input.objective !== undefined && !input.objective.trim())
    throw new Error('Task objective invalid')
  return mutateExisting(
    database,
    workspaceId,
    taskId,
    principal,
    'task.update',
    'task.updated',
    { ...input },
    command,
    async (transaction, row) => {
      if (unseals(row.title, input.title) || unseals(row.objective, input.objective))
        throw new Error('Task version conflict')
      const [updated] = await transaction
        .update(tasks)
        .set({
          ...(input.controlPlaneExecutionRef !== undefined
            ? { controlPlaneExecutionRef: input.controlPlaneExecutionRef?.trim() || null }
            : {}),
          ...(input.controlPlaneWorkflowRef !== undefined
            ? { controlPlaneWorkflowRef: input.controlPlaneWorkflowRef?.trim() || null }
            : {}),
          ...(input.objective !== undefined ? { objective: input.objective.trim() } : {}),
          ...(input.objective !== undefined ? { objectiveContentRefId: null } : {}),
          ...(input.objectiveContentRefId !== undefined
            ? { objective: null, objectiveContentRefId: input.objectiveContentRefId }
            : {}),
          ...(input.kind !== undefined ? { kind: input.kind } : {}),
          ...(input.priority !== undefined ? { priority: input.priority } : {}),
          ...(input.title !== undefined ? { title: input.title.trim() } : {}),
          updatedAt: new Date(),
          version: row.version + 1,
        })
        .where(
          and(
            eq(tasks.id, taskId),
            eq(tasks.workspaceId, workspaceId),
            eq(tasks.version, row.version)
          )
        )
        .returning()
      const required = requireUpdated(updated)
      if (input.objectiveContentRefId)
        await attachTaskContentRef(
          transaction,
          workspaceId,
          input.objectiveContentRefId,
          taskId,
          'task_objective'
        )
      return required
    }
  )
}

export async function assignTask(
  database: AgentHqDatabase,
  workspaceId: string,
  taskId: string,
  principal: UserPrincipalRef,
  agentId: string | null,
  command: TaskCommand
) {
  return mutateExisting(
    database,
    workspaceId,
    taskId,
    principal,
    'task.assign',
    'task.assigned',
    { agentId },
    command,
    async (transaction, row) => {
      if (agentId) await requireActiveAgent(transaction, workspaceId, agentId)
      const [updated] = await transaction
        .update(tasks)
        .set({ agentId, updatedAt: new Date(), version: row.version + 1 })
        .where(
          and(
            eq(tasks.id, taskId),
            eq(tasks.workspaceId, workspaceId),
            eq(tasks.version, row.version)
          )
        )
        .returning()
      return requireUpdated(updated)
    }
  )
}

export async function moveTaskToProject(
  database: AgentHqDatabase,
  workspaceId: string,
  taskId: string,
  principal: UserPrincipalRef,
  projectId: string | null,
  command: TaskCommand
) {
  return mutateExisting(
    database,
    workspaceId,
    taskId,
    principal,
    'task.move_project',
    'task.project_changed',
    { projectId },
    command,
    async (transaction, row) => {
      if (projectId || command.projectEditorOnly)
        requireTaskWrite(
          await requireProjectAccessScope(transaction, workspaceId, principal, 'Task unavailable'),
          projectId,
          command,
          'Project unavailable'
        )
      if (projectId) {
        await requireActiveProject(transaction, workspaceId, projectId)
      }
      const [updated] = await transaction
        .update(tasks)
        .set({ projectId, updatedAt: new Date(), version: row.version + 1 })
        .where(
          and(
            eq(tasks.id, taskId),
            eq(tasks.workspaceId, workspaceId),
            eq(tasks.version, row.version)
          )
        )
        .returning()
      return requireUpdated(updated)
    }
  )
}

async function transitionTask(
  database: Database,
  workspaceId: string,
  taskId: string,
  principal: UserPrincipalRef,
  target: TaskLifecycleState,
  command: TaskCommand
) {
  return mutateExisting(
    database,
    workspaceId,
    taskId,
    principal,
    `task.${target}`,
    `task.${target}`,
    { target },
    command,
    async (transaction, row) => {
      const valid: Record<TaskLifecycleState, readonly TaskLifecycleState[]> = {
        archived: [],
        // Reopen: a finished task goes back to review; a cancelled one to where it waited.
        cancelled: ['queued', 'in_review', 'archived'],
        completed: ['in_review', 'archived'],
        created: ['queued', 'in_progress', 'completed', 'cancelled', 'archived'],
        in_progress: ['in_review', 'completed', 'cancelled', 'archived'],
        in_review: ['in_progress', 'completed', 'cancelled', 'archived'],
        queued: ['in_progress', 'completed', 'cancelled', 'archived'],
      }
      if (!valid[row.lifecycleState].includes(target))
        throw new Error('Invalid Task lifecycle transition')
      if (target === 'in_progress') requireReadableWork(row, command)
      // A task that is done or dropped has nothing left to check.
      const followUps = settleTaskFollowUps(row.followUps, target)
      const [updated] = await transaction
        .update(tasks)
        .set({
          lifecycleState: target,
          ...(followUps ? { followUps } : {}),
          updatedAt: new Date(),
          version: row.version + 1,
        })
        .where(
          and(
            eq(tasks.id, taskId),
            eq(tasks.workspaceId, workspaceId),
            eq(tasks.version, row.version)
          )
        )
        .returning()
      return requireUpdated(updated)
    }
  )
}

export const queueTask = (
  database: AgentHqDatabase,
  workspaceId: string,
  taskId: string,
  principal: UserPrincipalRef,
  command: TaskCommand
) => transitionTask(database, workspaceId, taskId, principal, 'queued', command)
export const cancelTask = (
  database: AgentHqDatabase,
  workspaceId: string,
  taskId: string,
  principal: UserPrincipalRef,
  command: TaskCommand
) => transitionTask(database, workspaceId, taskId, principal, 'cancelled', command)
export const startTask = (
  database: AgentHqDatabase,
  workspaceId: string,
  taskId: string,
  principal: UserPrincipalRef,
  command: TaskCommand
) => transitionTask(database, workspaceId, taskId, principal, 'in_progress', command)
export const completeTask = (
  database: AgentHqDatabase,
  workspaceId: string,
  taskId: string,
  principal: UserPrincipalRef,
  command: TaskCommand
) => transitionTask(database, workspaceId, taskId, principal, 'completed', command)
export const reviewTask = (
  database: AgentHqDatabase,
  workspaceId: string,
  taskId: string,
  principal: UserPrincipalRef,
  command: TaskCommand
) => transitionTask(database, workspaceId, taskId, principal, 'in_review', command)
export const archiveTask = (
  database: AgentHqDatabase,
  workspaceId: string,
  taskId: string,
  principal: UserPrincipalRef,
  command: TaskCommand
) => transitionTask(database, workspaceId, taskId, principal, 'archived', command)

export async function reopenTasksForChannelMessage(
  transaction: AgentHqTransaction,
  workspaceId: string,
  channelId: string,
  messageId: string,
  principal: UserPrincipalRef
) {
  const candidates = await transaction
    .select({ id: tasks.id, version: tasks.version })
    .from(tasks)
    .where(
      and(
        eq(tasks.workspaceId, workspaceId),
        eq(tasks.channelId, channelId),
        eq(tasks.lifecycleState, 'in_review'),
        // A lead's job shares the chat that asked for it; a message there is not about the job.
        isNull(tasks.leadDelegationId)
      )
    )
    // Every row is locked before the first event, in one order, so no other task write deadlocks.
    .orderBy(asc(tasks.id))
    .for('no key update')
  if (!candidates.length) return
  const scope = await requireTaskAccessScope(
    transaction,
    workspaceId,
    principal,
    'Task unavailable'
  )
  // A task the sender cannot see is left as it is. It must not refuse their message.
  const visible = await transaction
    .select({ id: tasks.id })
    .from(tasks)
    .where(
      and(
        inArray(
          tasks.id,
          candidates.map(({ id }) => id)
        ),
        visibleTaskRowCondition(scope)
      )
    )
  const visibleIds = new Set(visible.map(({ id }) => id))
  for (const candidate of candidates) {
    if (!visibleIds.has(candidate.id)) continue
    try {
      await runMutation(
        transaction,
        workspaceId,
        principal,
        'task.in_progress',
        'task.in_progress',
        { expectedVersion: candidate.version, target: 'in_progress', taskId: candidate.id },
        {
          idempotencyKey: `reopen-on-comment:${candidate.id}:${messageId}`,
          requestId: randomUUID(),
        },
        async () => {
          const row = await requireTask(transaction, candidate.id, scope)
          if (row.lifecycleState !== 'in_review' || row.version !== candidate.version)
            throw new Error('Task version conflict')
          const [updated] = await transaction
            .update(tasks)
            .set({
              lifecycleState: 'in_progress',
              updatedAt: new Date(),
              version: row.version + 1,
            })
            .where(
              and(
                eq(tasks.id, candidate.id),
                eq(tasks.workspaceId, workspaceId),
                eq(tasks.version, row.version)
              )
            )
            .returning()
          return summarize(transaction, requireUpdated(updated), scope)
        }
      )
    } catch (error) {
      if (error instanceof Error && error.message === 'Task version conflict') continue
      throw error
    }
  }
}

export async function setTaskDependencies(
  database: AgentHqDatabase,
  workspaceId: string,
  taskId: string,
  principal: UserPrincipalRef,
  dependencyIds: readonly string[],
  command: TaskCommand
) {
  return mutateExisting(
    database,
    workspaceId,
    taskId,
    principal,
    'task.set_dependencies',
    'task.dependencies_changed',
    { dependencyIds },
    command,
    async (transaction, row) => {
      // One dependency change at a time per workspace, so two cannot each pass the cycle check on
      // what the other has not committed. The task row goes first, as in every task write.
      await transaction
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, row.id))
        .for('no key update')
      await lockWorkspaceEventSequence(transaction, workspaceId)
      await validateDependencies(transaction, workspaceId, principal, taskId, dependencyIds)
      await transaction
        .delete(taskDependencies)
        .where(
          and(eq(taskDependencies.workspaceId, workspaceId), eq(taskDependencies.taskId, taskId))
        )
      if (dependencyIds.length)
        await transaction
          .insert(taskDependencies)
          .values(
            dependencyIds.map((dependsOnTaskId) => ({ dependsOnTaskId, taskId, workspaceId }))
          )
      const [updated] = await transaction
        .update(tasks)
        .set({ updatedAt: new Date(), version: row.version + 1 })
        .where(
          and(
            eq(tasks.id, taskId),
            eq(tasks.workspaceId, workspaceId),
            eq(tasks.version, row.version)
          )
        )
        .returning()
      return requireUpdated(updated)
    }
  )
}

export async function setTaskArtifactReferences(
  database: AgentHqDatabase,
  workspaceId: string,
  taskId: string,
  principal: UserPrincipalRef,
  artifactRefs: readonly string[],
  command: TaskCommand
) {
  const normalized = [...new Set(artifactRefs.map((value) => value.trim()))]
  if (normalized.some((value) => !value)) throw new Error('Task Artifact reference invalid')
  return mutateExisting(
    database,
    workspaceId,
    taskId,
    principal,
    'task.set_artifacts',
    'task.artifacts_changed',
    { artifactRefs: normalized },
    command,
    async (transaction, row) => {
      await requireArtifacts(transaction, workspaceId, principal, normalized, row.artifactRefs)
      const [updated] = await transaction
        .update(tasks)
        .set({ artifactRefs: normalized, updatedAt: new Date(), version: row.version + 1 })
        .where(
          and(
            eq(tasks.id, taskId),
            eq(tasks.workspaceId, workspaceId),
            eq(tasks.version, row.version)
          )
        )
        .returning()
      return requireUpdated(updated)
    }
  )
}

/**
 * Schedules, cancels or fires one of a task's follow-ups: a one-off check it set for itself. Firing
 * one marks it fired and puts a task waiting for review back to In progress; whoever fires it (the
 * board's runner) then asks the lead to do the check in the task's conversation. Every write names
 * the version it read, so two runners never fire the same check twice.
 */
export async function setTaskFollowUp(
  database: AgentHqDatabase,
  workspaceId: string,
  taskId: string,
  principal: UserPrincipalRef,
  followUp: TaskFollowUpCommand,
  command: TaskCommand
) {
  return mutateExisting(
    database,
    workspaceId,
    taskId,
    principal,
    `task.follow_up.${followUp.op}`,
    'task.updated',
    { followUp },
    command,
    async (transaction, row) => {
      if (followUp.op === 'fire') requireReadableWork(row, command, followUp.followUpId)
      const now = new Date()
      const outcome = applyTaskFollowUp(row, followUp, {
        id: randomUUID(),
        now: now.toISOString(),
        userId: principal.userId,
      })
      if (!outcome.ok)
        throw new Error(
          outcome.reason === 'conflict' ? 'Task follow-up conflict' : 'Task follow-up invalid'
        )
      const [updated] = await transaction
        .update(tasks)
        .set({
          followUps: outcome.followUps,
          lifecycleState: outcome.lifecycleState,
          updatedAt: now,
          version: row.version + 1,
        })
        .where(
          and(
            eq(tasks.id, taskId),
            eq(tasks.workspaceId, workspaceId),
            eq(tasks.version, row.version)
          )
        )
        .returning()
      return requireUpdated(updated)
    }
  )
}

export async function setTaskConversationReferences(
  database: AgentHqDatabase,
  workspaceId: string,
  taskId: string,
  principal: UserPrincipalRef,
  conversation: TaskConversationInput,
  command: TaskCommand
) {
  return mutateExisting(
    database,
    workspaceId,
    taskId,
    principal,
    'task.set_conversation',
    'task.conversation_changed',
    { ...conversation },
    command,
    async (transaction, row) => {
      const linked = await requireConversation(
        transaction,
        workspaceId,
        principal,
        conversation,
        row.channelId
      )
      const [updated] = await transaction
        .update(tasks)
        .set({
          ...linked,
          updatedAt: new Date(),
          version: row.version + 1,
        })
        .where(
          and(
            eq(tasks.id, taskId),
            eq(tasks.workspaceId, workspaceId),
            eq(tasks.version, row.version)
          )
        )
        .returning()
      return requireUpdated(updated)
    }
  )
}

/** One job the lead turn reported, as its child observation carries it. */
export type LeadJobObservation = Readonly<{
  delegationId: string
  childExecutionId: string
  role: string
  state: TaskLeadJobState
  /** The job's own short title, when the runtime gives one; else the role names it. */
  title?: string
  /** The same, sealed on the person's device for the Task `leadJobTaskId` names. */
  sealed?: LeadJobSealedNames
}>

export type LeadJobSealedNames = Readonly<{ title: string; objective: string }>

/** The Task of a job, derived from it so that a device can seal the job's title for it first. */
export function leadJobTaskId(workspaceId: string, delegationId: string): string {
  const hex = createHash('sha256').update(`lead-job\n${workspaceId}\n${delegationId}`).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

/** The names a device sealed for one job, or undefined when they are not that job's. */
export function leadJobSealedNames(
  workspaceId: string,
  delegationId: string,
  value: unknown
): LeadJobSealedNames | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const { title, objective } = value as Record<string, unknown>
  const recordId = leadJobTaskId(workspaceId, delegationId)
  return isSealedText(title) &&
    isSealedText(objective) &&
    storableText(title, 200, { field: 'task-title', recordId }) &&
    storableText(objective, 200, { field: 'task-objective', recordId })
    ? { title, objective }
    : undefined
}

/** What a job's Task is named: as sealed for it, or readable. */
function leadJobNames(taskId: string, workspaceId: string, job: LeadJobObservation) {
  if (job.sealed && taskId === leadJobTaskId(workspaceId, job.delegationId)) return job.sealed
  const title = leadJobTitle(job)
  return { title, objective: title }
}

/** States a job never leaves (`manual_intervention` it does: the person lets it go on). */
const ENDED_JOB: ReadonlySet<TaskLeadJobState> = new Set(['completed', 'failed', 'cancelled'])

/** What an observed job changes on its recorded task, or null when the task already says it. */
function leadJobChange(
  row: typeof tasks.$inferSelect,
  job: LeadJobObservation
): Readonly<{ move: boolean; retitle: boolean }> | null {
  // An answer read before the job ended and landing after it says nothing new.
  if (row.leadJobState && ENDED_JOB.has(row.leadJobState) && !ENDED_JOB.has(job.state)) return null
  const target = leadJobLifecycle(job.state)
  // The same state again is no news: whoever moved the task since keeps it where they put it.
  const move =
    row.leadJobState !== job.state &&
    row.lifecycleState !== target &&
    LEAD_JOB_MOVES[row.lifecycleState].includes(target)
  const retitle =
    row.title === leadJobTitle({ role: row.leadRole ?? job.role }) &&
    row.title !== leadJobNames(row.id, row.workspaceId, job).title
  return move || retitle || row.leadJobState !== job.state ? { move, retitle } : null
}

/**
 * Every job the workspace lead spins off is a Task (one per delegation). The first observation
 * records it on the conversation that asked for it; later ones move it along the board as the job
 * runs. A task the person already finished, cancelled or archived keeps its place: only the job's
 * own state is updated there. Returns how many tasks changed, and the jobs (by delegation) that just
 * started to wait for the person.
 */
export async function recordLeadJobTasks(
  database: AgentHqDatabase,
  workspaceId: string,
  principal: UserPrincipalRef,
  intentId: string,
  jobs: readonly LeadJobObservation[]
): Promise<Readonly<{ changed: number; waiting: ReadonlySet<string> }>> {
  const observed = jobs.filter(
    (job) => TASK_LEAD_JOB_DELEGATION.test(job.delegationId) && TASK_LEAD_JOB_STATES.has(job.state)
  )
  const waiting = new Set<string>()
  if (observed.length === 0) return { changed: 0, waiting }
  const recorded = (reader: AgentHqDatabase | AgentHqTransaction) =>
    reader
      .select()
      .from(tasks)
      .where(
        and(
          eq(tasks.workspaceId, workspaceId),
          inArray(
            tasks.leadDelegationId,
            observed.map((job) => job.delegationId)
          )
        )
      )
  // A running turn's jobs are observed every few seconds and seldom change. One read finds that out;
  // the transaction, with its membership and turn reads, opens only when a task would be written,
  // and decides again from the rows it reads itself. Nothing this read finds is returned.
  const before = new Map((await recorded(database)).map((row) => [row.leadDelegationId!, row]))
  if (
    observed.every((job) => {
      const row = before.get(job.delegationId)
      return row !== undefined && leadJobChange(row, job) === null
    })
  )
    return { changed: 0, waiting }
  return database.transaction(async (transaction) => {
    await requireMembership(transaction, workspaceId, principal)
    const [turn] = await transaction
      .select({
        agentId: leadTurnIntents.agentId,
        channelId: leadTurnIntents.channelId,
        messageId: leadTurnIntents.messageId,
        projectId: channels.projectId,
      })
      .from(leadTurnIntents)
      .innerJoin(channels, eq(channels.id, leadTurnIntents.channelId))
      .where(and(eq(leadTurnIntents.id, intentId), eq(leadTurnIntents.workspaceId, workspaceId)))
      .limit(1)
    if (!turn) throw new Error('Task unavailable')
    const existing = new Map(
      (await recorded(transaction)).map((row) => [row.leadDelegationId!, row])
    )
    // A turn that starts eight jobs is one insert and one append of its events, not four statements
    // a job. Events keep the order the jobs were observed in.
    const unseen = observed.filter((job) => !existing.has(job.delegationId))
    const inserted = unseen.length
      ? await transaction
          .insert(tasks)
          .values(
            unseen.map((job) => {
              const id = leadJobTaskId(workspaceId, job.delegationId)
              return {
                id,
                ...leadJobNames(id, workspaceId, job),
                agentId: turn.agentId,
                channelId: turn.channelId,
                controlPlaneExecutionRef: job.childExecutionId,
                creatorUserId: principal.userId,
                kind: 'chore' as const,
                leadDelegationId: job.delegationId,
                leadIntentId: intentId,
                leadJobState: job.state,
                leadRole: job.role,
                lifecycleState: leadJobLifecycle(job.state),
                messageId: turn.messageId,
                projectId: turn.projectId,
                workspaceId,
              }
            })
          )
          .onConflictDoNothing({ target: [tasks.workspaceId, tasks.leadDelegationId] })
          .returning({
            delegationId: tasks.leadDelegationId,
            id: tasks.id,
            version: tasks.version,
          })
      : []
    const created = new Map(inserted.map((row) => [row.delegationId!, row]))
    const events: { eventType: WorkspaceEventType; taskId: string; version: number }[] = []
    for (const job of observed) {
      const row = existing.get(job.delegationId)
      const target = leadJobLifecycle(job.state)
      if (!row) {
        const task = created.get(job.delegationId)
        if (!task) continue
        created.delete(job.delegationId)
        events.push({ eventType: 'task.created', taskId: task.id, version: task.version })
        if (job.state === 'awaiting_input') waiting.add(job.delegationId)
        continue
      }
      const change = leadJobChange(row, job)
      if (!change) continue
      const { move, retitle } = change
      const followUps = move ? settleTaskFollowUps(row.followUps, target) : undefined
      const [updated] = await transaction
        .update(tasks)
        .set({
          leadJobState: job.state,
          ...(move ? { lifecycleState: target } : {}),
          ...(followUps ? { followUps } : {}),
          ...(retitle ? leadJobNames(row.id, workspaceId, job) : {}),
          updatedAt: new Date(),
          version: row.version + 1,
        })
        .where(and(eq(tasks.id, row.id), eq(tasks.version, row.version)))
        .returning({ id: tasks.id, version: tasks.version })
      if (!updated) continue
      events.push({
        eventType: move ? (`task.${target}` as WorkspaceEventType) : 'task.updated',
        taskId: updated.id,
        version: updated.version,
      })
      if (job.state === 'awaiting_input' && row.leadJobState !== job.state)
        waiting.add(job.delegationId)
    }
    await appendWorkspaceEvents(
      transaction,
      workspaceId,
      events.map((event) => ({
        eventType: event.eventType,
        payload: {
          actorUserId: principal.userId,
          correlationId: `lead-job:${intentId}`,
          idempotencyKey: `lead-job:${event.taskId}:${event.version}`,
          requestId: randomUUID(),
          taskId: event.taskId,
          version: event.version,
        },
        workspaceId,
      }))
    )
    return { changed: events.length, waiting }
  })
}
