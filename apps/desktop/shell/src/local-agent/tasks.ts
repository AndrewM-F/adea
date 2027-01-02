// The local Home's task board. Signed out, the board's tasks live on this machine, beside its
// conversations, with the same routes, checks and lifecycle as Adea's (packages/db/src/tasks.ts), so
// the board works with no account. Signed in, the workspace is Adea's and these routes never run.
import { randomUUID } from 'node:crypto'

import {
  LEAD_JOB_MOVES,
  TASK_LEAD_JOB_DELEGATION,
  TASK_LEAD_JOB_STATES,
  applyTaskFollowUp,
  isRetainedChildTerminalState,
  leadJobLifecycle,
  leadJobTitle,
  readTaskFollowUpCommand,
  settleTaskFollowUps,
  type TaskKind,
  type TaskLeadJobState,
  type TaskLifecycleState,
  type TaskPriority,
  type TaskSummary,
} from '../../../../../packages/types/src/index'
import type { LocalAgentResponse } from './service'
import { LocalStoreConflict, type LocalAgentStore } from './store'
import { isRecord } from '../is-record'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const PRIORITIES: readonly TaskPriority[] = ['low', 'normal', 'high', 'urgent']
const KINDS: readonly TaskKind[] = ['bug', 'feature', 'chore']
const TITLE_LIMIT = 200
const OBJECTIVE_LIMIT = 20_000
const LIST_LIMIT = 64

/** The lifecycle Adea enforces, transition by transition. */
const TASK_TRANSITIONS: Readonly<Record<TaskLifecycleState, readonly TaskLifecycleState[]>> = {
  archived: [],
  // Reopen (adea#444): a finished task goes back to review; a cancelled one to where it waited.
  cancelled: ['queued', 'in_review', 'archived'],
  completed: ['in_review', 'archived'],
  created: ['queued', 'in_progress', 'completed', 'cancelled', 'archived'],
  in_progress: ['in_review', 'completed', 'cancelled', 'archived'],
  in_review: ['in_progress', 'completed', 'cancelled', 'archived'],
  queued: ['in_progress', 'completed', 'cancelled', 'archived'],
}

const ACTION_TARGETS: Readonly<Record<string, TaskLifecycleState>> = {
  archive: 'archived',
  cancel: 'cancelled',
  complete: 'completed',
  queue: 'queued',
  review: 'in_review',
  start: 'in_progress',
}

const response = (status: number, body: unknown): LocalAgentResponse => ({
  handled: true,
  status,
  body,
})
const invalid = () => response(400, { code: 'invalid_request' })
const header = (headers: Readonly<Record<string, string>> | undefined, name: string) =>
  headers?.[name] ?? headers?.[name.toLowerCase()] ?? undefined

const validTitle = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= TITLE_LIMIT
const validObjective = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= OBJECTIVE_LIMIT
const idList = (value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.length <= LIST_LIMIT &&
  value.every((id) => typeof id === 'string' && UUID.test(id))

export type LocalTaskContext = Readonly<{
  store: LocalAgentStore
  workspaceId: string
  /** The person this machine's Home belongs to. */
  userId: string
  /** The Agents a task may be assigned to: this machine's lead. */
  agentIds: () => readonly string[]
  /** The projects a task may belong to, active only. */
  projectIds: () => readonly string[]
  /** Whether a channel is one this Home can link a task to. */
  channelExists: (channelId: string) => boolean
  now(): string
}>

/** The task as it is answered: naming its archived dependencies, which are worked out, never stored. */
function withArchived(
  store: LocalAgentStore,
  task: TaskSummary,
  isArchived = (id: string) => store.task(task.workspaceId, id)?.lifecycleState === 'archived'
): TaskSummary {
  const archived = task.dependencyIds.filter(isArchived)
  return archived.length ? { ...task, archivedDependencyIds: archived } : task
}

/** The Home's tasks as the board lists them, oldest first. */
export function listLocalTasks(
  store: LocalAgentStore,
  workspaceId: string,
  includeArchived = false
): TaskSummary[] {
  const tasks = store.listTasks(workspaceId)
  const archived = new Set(
    tasks.filter((task) => task.lifecycleState === 'archived').map((task) => task.id)
  )
  return tasks
    .filter((task) => includeArchived || !archived.has(task.id))
    .map((task) => withArchived(store, task, (id) => archived.has(id)))
}

/**
 * One task route under `/v1/workspaces/<id>/tasks`, with `segments` after `tasks`. Every write
 * names the version it read (`If-Match`), as on Adea, so two writers never overwrite each other.
 */
export function localTaskRequest(
  context: LocalTaskContext,
  segments: readonly string[],
  method: string,
  body: unknown,
  headers: Readonly<Record<string, string>> | undefined,
  includeArchived = false
): LocalAgentResponse {
  const { store, workspaceId } = context
  const [taskId, action] = segments
  try {
    if (segments.length === 0 && method === 'GET')
      return response(200, listLocalTasks(store, workspaceId, includeArchived))
    if (segments.length === 0 && method === 'POST') return create(context, body, headers)
    if (!taskId || !UUID.test(taskId) || segments.length > 2) return invalid()
    const task = store.task(workspaceId, taskId)
    if (!task) return response(404, { code: 'not_found' })
    if (segments.length === 1 && method === 'GET')
      return response(200, { task: withArchived(store, task) })
    const input = isRecord(body) ? body : {}
    // A keyed write that already ran answers as it did then; the same key for another write is
    // refused. Checked before the version, so a retry whose first response was lost converges.
    const key = header(headers, 'Idempotency-Key')
    const receipt =
      typeof key === 'string' && key && key.length <= 256
        ? { key, command: `${method}:${action ?? ''}:${JSON.stringify(input)}` }
        : undefined
    const replay = receipt && store.taskMutation(workspaceId, receipt.key)
    if (replay)
      return replay.taskId === taskId && replay.command === receipt.command
        ? response(200, { task: withArchived(store, replay.result) })
        : response(409, { code: 'idempotency_conflict' })
    const expected = Number(header(headers, 'If-Match'))
    if (!Number.isSafeInteger(expected)) return response(428, { code: 'precondition_required' })
    if (task.version !== expected) return response(409, { code: 'version_conflict' })
    if (task.lifecycleState === 'archived') return response(404, { code: 'not_found' })
    let next: TaskSummary | undefined
    if (segments.length === 1 && method === 'PATCH') next = update(task, input)
    else if (method === 'POST' && action && ACTION_TARGETS[action]) {
      const target = ACTION_TARGETS[action]!
      if (!TASK_TRANSITIONS[task.lifecycleState].includes(target))
        return response(409, { code: 'invalid_transition' })
      const followUps = settleTaskFollowUps(task.followUps, target)
      next = { ...task, lifecycleState: target, ...(followUps ? { followUps } : {}) }
    } else if (method === 'POST' && action === 'follow-up') {
      const followUp = readTaskFollowUpCommand(input)
      if (!followUp) return invalid()
      const outcome = applyTaskFollowUp(task, followUp, { id: randomUUID(), now: context.now() })
      if (!outcome.ok)
        return outcome.reason === 'conflict'
          ? response(409, { code: 'follow_up_conflict' })
          : invalid()
      next = { ...task, followUps: outcome.followUps, lifecycleState: outcome.lifecycleState }
    } else if (method === 'POST' && action === 'assign') {
      const agentId = input.agentId
      if (
        agentId !== null &&
        (typeof agentId !== 'string' || !context.agentIds().includes(agentId))
      )
        return invalid()
      const { agentId: _previous, ...rest } = task
      next = { ...rest, ...(agentId ? { agentId } : {}) }
    } else if (method === 'POST' && action === 'project') {
      const projectId = input.projectId
      if (
        projectId !== null &&
        (typeof projectId !== 'string' || !context.projectIds().includes(projectId))
      )
        return invalid()
      const { projectId: _previous, ...rest } = task
      next = { ...rest, ...(projectId ? { projectId } : {}) }
    } else if (method === 'POST' && action === 'dependencies') {
      if (!idList(input.dependencyIds)) return invalid()
      const dependencyIds = input.dependencyIds
      if (!dependenciesValid(store, workspaceId, task.id, dependencyIds))
        return response(409, { code: 'dependency_conflict' })
      next = { ...task, dependencyIds }
    } else if (method === 'POST' && action === 'conversation') {
      const conversation: Record<string, string> = {}
      for (const name of ['channelId', 'messageId', 'threadRootMessageId'] as const) {
        const value = input[name]
        if (value === undefined || value === null) continue
        if (typeof value !== 'string' || !UUID.test(value)) return invalid()
        conversation[name] = value
      }
      if (conversation.channelId && !context.channelExists(conversation.channelId)) return invalid()
      next = { ...task, conversation }
    } else if (method === 'POST' && action === 'artifacts') {
      const refs = input.artifactRefs
      if (
        !Array.isArray(refs) ||
        refs.length > LIST_LIMIT ||
        !refs.every((ref) => typeof ref === 'string' && ref.trim() && ref.length <= 256)
      )
        return invalid()
      next = { ...task, artifactRefs: [...new Set(refs.map((ref: string) => ref.trim()))] }
    } else return response(405, { code: 'method_not_allowed' })
    if (!next) return invalid()
    const saved = store.saveTask(
      { ...next, updatedAt: context.now(), version: task.version + 1 },
      task.version,
      receipt
    )
    return response(200, { task: withArchived(store, saved) })
  } catch (error) {
    if (error instanceof LocalStoreConflict)
      return response(error.code === 'NOT_FOUND' ? 404 : 409, { code: error.code.toLowerCase() })
    throw error
  }
}

function create(
  context: LocalTaskContext,
  body: unknown,
  headers: Readonly<Record<string, string>> | undefined
): LocalAgentResponse {
  const key = header(headers, 'Idempotency-Key')
  if (typeof key !== 'string' || !key || key.length > 256) return invalid()
  const existing = context.store.taskByKey(context.workspaceId, key)
  if (existing) return response(200, { task: withArchived(context.store, existing) })
  if (!isRecord(body) || !validTitle(body.title)) return invalid()
  // The machine keeps no linked (sealed) content: a task's objective is its own text.
  if (body.objectiveContentRefId !== undefined || !validObjective(body.objective)) return invalid()
  if (body.priority !== undefined && !PRIORITIES.includes(body.priority as TaskPriority))
    return invalid()
  if (body.kind !== undefined && !KINDS.includes(body.kind as TaskKind)) return invalid()
  if (
    body.agentId !== undefined &&
    (typeof body.agentId !== 'string' || !context.agentIds().includes(body.agentId))
  )
    return invalid()
  if (
    body.projectId !== undefined &&
    (typeof body.projectId !== 'string' || !context.projectIds().includes(body.projectId))
  )
    return invalid()
  if (body.dependencyIds !== undefined && !idList(body.dependencyIds)) return invalid()
  const id = randomUUID()
  const dependencyIds = (body.dependencyIds as string[] | undefined) ?? []
  if (!dependenciesValid(context.store, context.workspaceId, id, dependencyIds))
    return response(409, { code: 'dependency_conflict' })
  const stamp = context.now()
  const task: TaskSummary = {
    ...(typeof body.agentId === 'string' ? { agentId: body.agentId } : {}),
    artifactRefs: [],
    conversation: {},
    createdAt: stamp,
    creator: { kind: 'user', userId: context.userId },
    dependencyIds,
    id,
    kind: (body.kind as TaskKind | undefined) ?? 'feature',
    lifecycleState: 'created',
    objective: (body.objective as string).trim(),
    priority: (body.priority as TaskPriority | undefined) ?? 'normal',
    ...(typeof body.projectId === 'string' ? { projectId: body.projectId } : {}),
    title: (body.title as string).trim(),
    updatedAt: stamp,
    version: 1,
    workspaceId: context.workspaceId,
  }
  context.store.insertTask(task, key)
  return response(201, { task: withArchived(context.store, task) })
}

function update(task: TaskSummary, input: Record<string, unknown>): TaskSummary | undefined {
  const allowed = new Set(['title', 'objective', 'kind', 'priority'])
  if (!Object.keys(input).length || Object.keys(input).some((name) => !allowed.has(name)))
    return undefined
  if (input.title !== undefined && !validTitle(input.title)) return undefined
  if (input.objective !== undefined && !validObjective(input.objective)) return undefined
  if (input.kind !== undefined && !KINDS.includes(input.kind as TaskKind)) return undefined
  if (input.priority !== undefined && !PRIORITIES.includes(input.priority as TaskPriority))
    return undefined
  return {
    ...task,
    ...(typeof input.title === 'string' ? { title: input.title.trim() } : {}),
    ...(typeof input.objective === 'string' ? { objective: input.objective.trim() } : {}),
    ...(input.kind ? { kind: input.kind as TaskKind } : {}),
    ...(input.priority ? { priority: input.priority as TaskPriority } : {}),
  }
}

/** Every dependency is another task of this Home, and none leads back to `taskId`. */
function dependenciesValid(
  store: LocalAgentStore,
  workspaceId: string,
  taskId: string,
  dependencyIds: readonly string[]
): boolean {
  if (new Set(dependencyIds).size !== dependencyIds.length || dependencyIds.includes(taskId))
    return false
  const tasks = new Map(store.listTasks(workspaceId).map((task) => [task.id, task]))
  if (!dependencyIds.every((id) => tasks.has(id))) return false
  const reaches = (node: string, seen: Set<string>): boolean => {
    if (node === taskId) return true
    if (seen.has(node)) return false
    seen.add(node)
    return (tasks.get(node)?.dependencyIds ?? []).some((next) => reaches(next, seen))
  }
  return !dependencyIds.some((id) => reaches(id, new Set()))
}

/** Refuse projection of an app-bound turn after its paired owner changes, without falling back. */
export function taskProjectionWorkspace(
  requested: Readonly<Record<string, unknown>> | null,
  pairedWorkspaceId: string,
  ownerId: string
): string | undefined {
  const { taskWorkspaceId, taskWorkspaceOwnerId } = requested ?? {}
  if (taskWorkspaceId === undefined && taskWorkspaceOwnerId === undefined) return pairedWorkspaceId
  return typeof taskWorkspaceId === 'string' && taskWorkspaceOwnerId === ownerId
    ? taskWorkspaceId
    : undefined
}

/**
 * A person's message in a conversation puts its tasks waiting for review back in progress, as on
 * Adea. A finished job waits in the chat that asked for it, so talking on there is no reply to it.
 */
export function reopenLocalTasksForMessage(
  store: LocalAgentStore,
  workspaceId: string,
  channelId: string,
  stamp: string
): void {
  for (const task of store.listTasks(workspaceId))
    if (
      !task.job &&
      task.lifecycleState === 'in_review' &&
      task.conversation.channelId === channelId
    )
      store.saveTask(
        { ...task, lifecycleState: 'in_progress', updatedAt: stamp, version: task.version + 1 },
        task.version
      )
}

/** One job a lead turn on this machine reported, as its child observation carries it. */
export type LocalLeadJob = Readonly<{
  delegationId: string
  childExecutionId: string
  role: string
  state: TaskLeadJobState
  title?: string
}>

/**
 * Every job the lead spins off is a Task, here as in Adea (packages/db `recordLeadJobTasks`): the
 * first observation records it on the conversation that asked for it, later ones move it along
 * the board. A task the person already finished keeps its place. Returns how many changed.
 */
export function recordLocalLeadJobTasks(
  store: LocalAgentStore,
  scope: Readonly<{ workspaceId: string; userId: string; now: () => string }>,
  turn: Readonly<{
    intentId: string
    channelId: string
    messageId: string
    agentId?: string
    projectId?: string
  }>,
  jobs: readonly LocalLeadJob[]
): number {
  let changed = 0
  for (const job of jobs) {
    if (!TASK_LEAD_JOB_DELEGATION.test(job.delegationId) || !TASK_LEAD_JOB_STATES.has(job.state))
      continue
    const key = `lead-job:${job.delegationId}`
    const target = leadJobLifecycle(job.state)
    const existing = store.taskByKey(scope.workspaceId, key)
    const stamp = scope.now()
    if (!existing) {
      // Its record is damaged: the job goes on without its task, and what is left of it stays.
      if (store.taskKeyTaken(scope.workspaceId, key)) continue
      const title = leadJobTitle(job)
      store.insertTask(
        {
          ...(turn.agentId ? { agentId: turn.agentId } : {}),
          artifactRefs: [],
          controlPlaneExecutionRef: job.childExecutionId,
          conversation: { channelId: turn.channelId, messageId: turn.messageId },
          createdAt: stamp,
          creator: { kind: 'user', userId: scope.userId },
          dependencyIds: [],
          id: randomUUID(),
          job: {
            intentId: turn.intentId,
            delegationId: job.delegationId,
            role: job.role,
            state: job.state,
          },
          kind: 'chore',
          lifecycleState: target,
          objective: title,
          priority: 'normal',
          ...(turn.projectId ? { projectId: turn.projectId } : {}),
          title,
          updatedAt: stamp,
          version: 1,
          workspaceId: scope.workspaceId,
        },
        key
      )
      changed++
      continue
    }
    // A delayed observation cannot restart a finished delegation.
    if (
      isRetainedChildTerminalState(existing.job?.state) &&
      !isRetainedChildTerminalState(job.state)
    )
      continue
    // A job is observed again long after it ends: only a new state moves its task, so one the person
    // reopened, or a follow-up put back to work, stays there.
    const advanced = existing.job?.state !== job.state
    const move =
      advanced &&
      existing.lifecycleState !== target &&
      LEAD_JOB_MOVES[existing.lifecycleState].includes(target)
    const retitle =
      job.title !== undefined &&
      existing.title === leadJobTitle({ role: existing.job?.role ?? job.role }) &&
      existing.title !== leadJobTitle(job)
    if (!advanced && !retitle) continue
    const title = retitle ? leadJobTitle(job) : existing.title
    const followUps = move ? settleTaskFollowUps(existing.followUps, target) : undefined
    try {
      store.saveTask(
        {
          ...existing,
          job: {
            intentId: turn.intentId,
            delegationId: job.delegationId,
            role: job.role,
            state: job.state,
          },
          ...(move ? { lifecycleState: target } : {}),
          ...(followUps ? { followUps } : {}),
          ...(retitle ? { objective: title, title } : {}),
          updatedAt: stamp,
          version: existing.version + 1,
        },
        existing.version
      )
      changed++
    } catch (error) {
      // Someone moved the task meanwhile; the next observation records the job again.
      if (!(error instanceof LocalStoreConflict)) throw error
    }
  }
  return changed
}
