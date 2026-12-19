import { RequestAuthority } from './effect/request-authority'
import 'server-only'

import { readTaskFollowUpCommand } from '@adea-ai/types'
import { Effect } from 'effect'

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
  setTaskFollowUp,
  startTask,
  type TaskCommand,
} from '@adea-ai/db'

import { provideRequestDatabase } from './database'
import { isUuidV1ToV5 } from './uuid-input'
import type { WorkspacePrincipalResolution } from './workspace-principal'
import { workspaceJsonResponse, workspaceUnavailableResponse } from './workspace-response'
import { readJsonRequest } from './bounded-request-body'
import { runWriteRequest, settledStep } from './effect/boundary'
import {
  type WorkspaceRouteFailure,
  routeFailureResponse,
  WorkspaceRouteCommandFailed,
  WorkspaceRouteGuardRefused,
  WorkspaceRouteInvalidRequest,
  WorkspaceRouteUnauthenticated,
  WorkspaceRouteUnavailable,
} from './effect/error-catalogue'
import { RequestDatabase, requestDatabaseClient } from './effect/database'
import type { RequestServices } from './effect/services'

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
  if (
    message.startsWith('Invalid Task lifecycle') ||
    message.startsWith('Task dependency') ||
    message === 'Task follow-up conflict'
  )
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
  | 'follow_up'
  | 'queue'
  | 'review'
  | 'project'
  | 'start'

/** The one HTTP mapping of every task route: the shared catalogue, with the task store table. */
export function taskRouteMapping(request: Request) {
  return (error: WorkspaceRouteFailure): Response =>
    routeFailureResponse(error, request, taskErrorResponse)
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
    const authority = yield* RequestAuthority
    const rejected = authority.guardDesktop(request)
    if (rejected) return yield* Effect.fail(new WorkspaceRouteGuardRefused({ response: rejected }))
    const database = yield* requestDatabaseClient
    const resolution = yield* settledStep(() => authority.resolvePrincipal(request, { database }))
    if (!resolution) return yield* Effect.fail(new WorkspaceRouteUnauthenticated())
    const decision = yield* Effect.promise(() =>
      authority.authorize(resolution.principal, permission, workspaceId, { database })
    )
    if (!decision.allowed) return yield* Effect.fail(new WorkspaceRouteUnavailable())
    return resolution
  })

/** One store step (or the success response) whose failure the task error table answers. */
export const commandStep = <A>(
  resolution: WorkspacePrincipalResolution,
  run: () => A | Promise<A>
) =>
  Effect.tryPromise({
    try: async () => await run(),
    catch: (cause) => new WorkspaceRouteCommandFailed({ cause, resolution }),
  })

export const invalidTaskRequest = Effect.fail(new WorkspaceRouteInvalidRequest())

export function taskActionProgram(
  action: TaskAction,
  request: Request,
  params: { taskId: string; workspaceId: string }
): Effect.Effect<Response, WorkspaceRouteFailure, RequestServices> {
  return provideRequestDatabase(
    Effect.gen(function* () {
      const { taskId, workspaceId } = yield* Effect.promise(async () => params)
      const resolution = yield* admitTaskRoute(request, 'workspace.update', workspaceId)
      const command = readTaskCommand(request, true)
      const body = yield* Effect.tryPromise({
        try: () => readJsonRequest(request),
        catch: () => new WorkspaceRouteInvalidRequest(),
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
  )
}

export async function handleTaskAction(
  action: TaskAction,
  request: Request,
  params: { taskId: string; workspaceId: string }
) {
  return runWriteRequest(taskActionProgram(action, request, params), {
    request,
    mapping: taskRouteMapping(request),
  })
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
      case 'follow_up': {
        const followUp = readTaskFollowUpCommand(body)
        if (!followUp) return yield* invalidTaskRequest
        return yield* step(() =>
          setTaskFollowUp(database, workspaceId, taskId, principal, followUp, command)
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
