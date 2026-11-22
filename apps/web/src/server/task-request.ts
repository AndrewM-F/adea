import 'server-only'

import { Data, Effect } from 'effect'

import {
  type AgentHqDatabase,
  archiveTask,
  assignTask,
  cancelTask,
  completeTask,
  moveTaskToProject,
  queueTask,
  reviewTask,
  setTaskArtifactReferences,
  setTaskConversationReferences,
  setTaskDependencies,
  startTask,
  type TaskCommand,
} from '@adea-ai/db'

import { provideRequestDatabase } from './database'
import { guardDesktopWorkspaceRequest } from './desktop-workspace'
import { isUuidV1ToV5 } from './uuid-input'
import { authorizeWorkspace } from './workspace-authorization'
import type { WorkspacePrincipalResolution } from './workspace-principal'
import { resolveWorkspacePrincipal } from './workspace-principal'
import {
  workspaceInvalidRequestResponse,
  workspaceJsonResponse,
  workspaceUnavailableResponse,
} from './workspace-response'
import { readJsonRequest } from './bounded-request-body'
import { runWriteRequest, settledStep } from './effect/boundary'
import { RequestDatabase } from './effect/database'

export function isUuid(value: unknown): value is string {
  return isUuidV1ToV5(value)
}

function optionalUuid(value: unknown): value is string | null | undefined {
  return value === undefined || value === null || isUuid(value)
}

export function readTaskCommand(request: Request, requireVersion: boolean): TaskCommand | null {
  const idempotencyKey = request.headers.get('idempotency-key')?.trim()
  const requestId = request.headers.get('x-request-id')?.trim()
  const correlationId = request.headers.get('x-correlation-id')?.trim()
  const versionHeader = request.headers.get('if-match')?.trim()
  const expectedVersion = versionHeader ? Number(versionHeader) : undefined
  if (
    !idempotencyKey ||
    idempotencyKey.length > 128 ||
    !isUuid(requestId) ||
    (correlationId !== undefined && correlationId.length > 128) ||
    (requireVersion && (!Number.isInteger(expectedVersion) || expectedVersion! < 1))
  )
    return null
  return {
    ...(correlationId ? { correlationId } : {}),
    ...(expectedVersion !== undefined ? { expectedVersion } : {}),
    idempotencyKey,
    requestId,
  }
}

function taskErrorResponse(
  error: unknown,
  resolution: WorkspacePrincipalResolution,
  request: Request
) {
  const message = error instanceof Error ? error.message : ''
  if (message === 'Task version conflict')
    return workspaceJsonResponse(
      { code: 'task_version_conflict', message: 'Task version conflict' },
      resolution,
      request,
      { status: 409 }
    )
  if (message === 'Task idempotency conflict')
    return workspaceJsonResponse(
      { code: 'task_idempotency_conflict', message: 'Task idempotency conflict' },
      resolution,
      request,
      { status: 409 }
    )
  if (message.startsWith('Invalid Task lifecycle') || message.startsWith('Task dependency'))
    return workspaceJsonResponse({ code: 'task_conflict', message }, resolution, request, {
      status: 409,
    })
  if (message === 'Project read-only')
    return workspaceJsonResponse({ code: 'project_read_only', message }, resolution, request, {
      status: 403,
    })
  if (message.endsWith('unavailable')) return workspaceUnavailableResponse(request)
  return workspaceJsonResponse(
    { code: 'invalid_request', message: 'Invalid request' },
    resolution,
    request,
    { status: 400 }
  )
}

export type TaskAction =
  | 'archive'
  | 'artifacts'
  | 'assign'
  | 'cancel'
  | 'complete'
  | 'conversation'
  | 'dependencies'
  | 'queue'
  | 'review'
  | 'project'
  | 'start'

/** The request is not from a signed-in principal: 401, as every task route always answered. */
class TaskUnauthenticated extends Data.TaggedError('TaskUnauthenticated')<{}> {}
/** The workspace is unavailable to the caller, or the task is not visible: 404 workspace_unavailable. */
export class TaskUnavailable extends Data.TaggedError('TaskUnavailable')<{}> {}
/** The command, the body or a target id is invalid: 400 invalid_request, nothing written. */
export class TaskInvalidRequest extends Data.TaggedError('TaskInvalidRequest')<{}> {}
/** The desktop origin guard refused the request; the guard's own response is the answer. */
class TaskGuardRefused extends Data.TaggedError('TaskGuardRefused')<{
  readonly response: Response
}> {}
/**
 * A store call or the success response threw. The task error table answers it whatever the error
 * is (R2: a database outage is a 400, not a defect), so every store step is wrapped in
 * {@link commandStep}.
 */
class TaskCommandFailed extends Data.TaggedError('TaskCommandFailed')<{
  readonly cause: unknown
  readonly resolution: WorkspacePrincipalResolution
}> {}

export type TaskRouteError =
  | TaskUnauthenticated
  | TaskUnavailable
  | TaskInvalidRequest
  | TaskGuardRefused
  | TaskCommandFailed

/** The one HTTP mapping of every task route. Each case reproduces the response the handler gave. */
export function taskRouteMapping(request: Request) {
  return (error: TaskRouteError): Response => {
    // oxlint-disable-next-line no-underscore-dangle -- Data.TaggedError's own discriminant
    switch (error._tag) {
      case 'TaskUnauthenticated':
        return workspaceUnavailableResponse(request, 401)
      case 'TaskUnavailable':
        return workspaceUnavailableResponse(request)
      case 'TaskInvalidRequest':
        return workspaceInvalidRequestResponse(request)
      case 'TaskGuardRefused':
        return error.response
      case 'TaskCommandFailed':
        return taskErrorResponse(error.cause, error.resolution, request)
    }
  }
}

/**
 * The checks every task route makes, in the order it always made them: the desktop origin guard,
 * then the principal, then the workspace permission.
 */
export const admitTaskRoute = (
  request: Request,
  permission: 'workspace.read' | 'workspace.update',
  workspaceId: string
) =>
  Effect.gen(function* () {
    const rejected = guardDesktopWorkspaceRequest(request)
    if (rejected) return yield* Effect.fail(new TaskGuardRefused({ response: rejected }))
    const resolution = yield* settledStep(() => resolveWorkspacePrincipal(request))
    if (!resolution) return yield* Effect.fail(new TaskUnauthenticated())
    const decision = yield* Effect.promise(() =>
      authorizeWorkspace(resolution.principal, permission, workspaceId)
    )
    if (!decision.allowed) return yield* Effect.fail(new TaskUnavailable())
    return resolution
  })

/** One store step (or the success response) whose failure the task error table answers. */
export const commandStep = <A>(
  resolution: WorkspacePrincipalResolution,
  run: () => A | Promise<A>
) =>
  Effect.tryPromise({
    try: async () => await run(),
    catch: (cause) => new TaskCommandFailed({ cause, resolution }),
  })

export const invalidTaskRequest = Effect.fail(new TaskInvalidRequest())

export async function handleTaskAction(
  action: TaskAction,
  request: Request,
  params: { taskId: string; workspaceId: string }
) {
  return runWriteRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const { taskId, workspaceId } = yield* Effect.promise(async () => params)
        const resolution = yield* admitTaskRoute(request, 'workspace.update', workspaceId)
        const command = readTaskCommand(request, true)
        const body = yield* Effect.tryPromise({
          try: () => readJsonRequest(request),
          catch: () => new TaskInvalidRequest(),
        }).pipe(Effect.map((value) => value as Record<string, unknown>))
        if (!command || !body) return yield* invalidTaskRequest
        const requestDatabase = yield* RequestDatabase
        const database = yield* requestDatabase.client
        const principal = resolution.principal
        const task = yield* taskForAction(action, body, {
          command,
          database,
          principal,
          resolution,
          taskId,
          workspaceId,
        })
        return yield* commandStep(resolution, () =>
          workspaceJsonResponse({ task }, resolution, request)
        )
      })
    ),
    { request, mapping: taskRouteMapping(request) }
  )
}

function taskForAction(
  action: TaskAction,
  body: Record<string, unknown>,
  context: {
    command: TaskCommand
    database: AgentHqDatabase
    principal: WorkspacePrincipalResolution['principal']
    resolution: WorkspacePrincipalResolution
    taskId: string
    workspaceId: string
  }
) {
  const { command, database, principal, resolution, taskId, workspaceId } = context
  const step = <A>(run: () => A | Promise<A>) => commandStep(resolution, run)
  return Effect.gen(function* () {
    switch (action) {
      case 'archive':
        return yield* step(() => archiveTask(database, workspaceId, taskId, principal, command))
      case 'cancel':
        return yield* step(() => cancelTask(database, workspaceId, taskId, principal, command))
      case 'complete':
        return yield* step(() => completeTask(database, workspaceId, taskId, principal, command))
      case 'queue':
        return yield* step(() => queueTask(database, workspaceId, taskId, principal, command))
      case 'review':
        return yield* step(() => reviewTask(database, workspaceId, taskId, principal, command))
      case 'start':
        return yield* step(() => startTask(database, workspaceId, taskId, principal, command))
      case 'assign': {
        const agentId = body.agentId
        if (agentId !== null && !isUuid(agentId)) return yield* invalidTaskRequest
        return yield* step(() =>
          assignTask(database, workspaceId, taskId, principal, agentId, command)
        )
      }
      case 'project': {
        const projectId = body.projectId
        if (projectId !== null && !isUuid(projectId)) return yield* invalidTaskRequest
        return yield* step(() =>
          moveTaskToProject(database, workspaceId, taskId, principal, projectId, command)
        )
      }
      case 'dependencies': {
        const dependencyIds = body.dependencyIds
        if (
          !Array.isArray(dependencyIds) ||
          dependencyIds.length > 64 ||
          !dependencyIds.every(isUuid)
        )
          return yield* invalidTaskRequest
        return yield* step(() =>
          setTaskDependencies(database, workspaceId, taskId, principal, dependencyIds, command)
        )
      }
      case 'artifacts': {
        const artifactRefs = body.artifactRefs
        if (
          !Array.isArray(artifactRefs) ||
          artifactRefs.length > 64 ||
          !artifactRefs.every(
            (value) => typeof value === 'string' && value.trim() && value.length <= 256
          )
        )
          return yield* invalidTaskRequest
        return yield* step(() =>
          setTaskArtifactReferences(database, workspaceId, taskId, principal, artifactRefs, command)
        )
      }
      case 'conversation': {
        if (
          !optionalUuid(body.channelId) ||
          !optionalUuid(body.messageId) ||
          !optionalUuid(body.threadRootMessageId)
        )
          return yield* invalidTaskRequest
        const conversation = {
          channelId: body.channelId,
          messageId: body.messageId,
          threadRootMessageId: body.threadRootMessageId,
        }
        return yield* step(() =>
          setTaskConversationReferences(
            database,
            workspaceId,
            taskId,
            principal,
            conversation,
            command
          )
        )
      }
    }
  })
}
