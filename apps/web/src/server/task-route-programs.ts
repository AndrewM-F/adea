import type { WorkspaceRouteFailure } from './effect/workspace-route'
import type { RequestAuthority } from './effect/request-authority'
import type { ApiTaskCreateInput } from '@adea-ai/api-client'
import { createTask, listTasksForUser } from '@adea-ai/db'
import { Effect } from 'effect'
import { provideRequestDatabase } from './database'
import { RequestDatabase } from './effect/database'
import { admitTaskWriteRoute, invalidTaskRequest, isUuid, readTaskCommand } from './task-request'
import { admitWorkspaceRoute, workspaceRouteCommandStep } from './effect/workspace-route'
import { workspaceJsonResponse } from './workspace-response'
import { readJsonRequest } from './bounded-request-body'
import { WorkspaceRouteInvalidRequest } from './effect/error-catalogue'

type Context = { params: { workspaceId: string } }

export function taskListProgram(
  request: Request,
  { params }: Context
): Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority> {
  return provideRequestDatabase(
    Effect.gen(function* () {
      const { workspaceId } = yield* Effect.promise(async () => params)
      const resolution = yield* admitWorkspaceRoute(request, 'workspace.read', workspaceId)
      const database = yield* RequestDatabase
      const tasks = yield* database.use((db) =>
        listTasksForUser(db, workspaceId, resolution.principal)
      )
      return workspaceJsonResponse(tasks, resolution, request, {
        headers: { 'cache-control': 'private, no-store' },
      })
    })
  )
}

export function taskCreateProgram(
  request: Request,
  { params }: Context
): Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority> {
  return provideRequestDatabase(
    Effect.gen(function* () {
      const { workspaceId } = yield* Effect.promise(async () => params)
      const database = yield* RequestDatabase
      const { projectEditorOnly, resolution } = yield* admitTaskWriteRoute(request, workspaceId)
      const command = readTaskCommand(request, false, projectEditorOnly)
      const body = yield* Effect.tryPromise({
        try: () => readJsonRequest(request),
        catch: () => new WorkspaceRouteInvalidRequest(),
      })
      const candidate = body as Record<string, unknown>
      const priorities = ['low', 'normal', 'high', 'urgent'] as const
      const kinds = ['bug', 'feature', 'chore'] as const
      if (
        !command ||
        !candidate ||
        typeof candidate.title !== 'string' ||
        !candidate.title.trim() ||
        candidate.title.length > 200 ||
        Boolean(typeof candidate.objective === 'string' && candidate.objective.trim()) ===
          Boolean(isUuid(candidate.objectiveContentRefId)) ||
        (candidate.objective !== undefined &&
          (typeof candidate.objective !== 'string' ||
            !candidate.objective.trim() ||
            candidate.objective.length > 20_000)) ||
        (candidate.objectiveContentRefId !== undefined &&
          !isUuid(candidate.objectiveContentRefId)) ||
        (candidate.priority !== undefined && !priorities.includes(candidate.priority as never)) ||
        (candidate.kind !== undefined && !kinds.includes(candidate.kind as never)) ||
        (candidate.agentId !== undefined && !isUuid(candidate.agentId)) ||
        (candidate.projectId !== undefined && !isUuid(candidate.projectId)) ||
        (candidate.dependencyIds !== undefined &&
          (!Array.isArray(candidate.dependencyIds) ||
            candidate.dependencyIds.length > 64 ||
            !candidate.dependencyIds.every(isUuid))) ||
        (candidate.artifactRefs !== undefined &&
          (!Array.isArray(candidate.artifactRefs) ||
            candidate.artifactRefs.length > 64 ||
            !candidate.artifactRefs.every(
              (value) => typeof value === 'string' && value.trim() && value.length <= 256
            ))) ||
        (candidate.controlPlaneExecutionRef !== undefined &&
          (typeof candidate.controlPlaneExecutionRef !== 'string' ||
            !candidate.controlPlaneExecutionRef.trim() ||
            candidate.controlPlaneExecutionRef.length > 256)) ||
        (candidate.controlPlaneWorkflowRef !== undefined &&
          (typeof candidate.controlPlaneWorkflowRef !== 'string' ||
            !candidate.controlPlaneWorkflowRef.trim() ||
            candidate.controlPlaneWorkflowRef.length > 256)) ||
        (candidate.conversation !== undefined &&
          (!candidate.conversation ||
            typeof candidate.conversation !== 'object' ||
            Array.isArray(candidate.conversation)))
      )
        return yield* invalidTaskRequest
      const input = candidate as ApiTaskCreateInput
      if (
        input.conversation &&
        ![
          input.conversation.channelId,
          input.conversation.messageId,
          input.conversation.threadRootMessageId,
        ]
          .filter((value) => value !== undefined)
          .every(isUuid)
      )
        return yield* invalidTaskRequest
      const db = yield* database.client
      const task = yield* workspaceRouteCommandStep(resolution, () =>
        createTask(db, workspaceId, resolution.principal, input, command)
      )
      return yield* workspaceRouteCommandStep(resolution, () =>
        workspaceJsonResponse({ task }, resolution, request, { status: 201 })
      )
    })
  )
}
