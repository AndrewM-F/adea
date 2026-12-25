import type { ApiTaskUpdateInput } from '@adea-ai/api-client'
import { getTaskForUser, updateTask } from '@adea-ai/db'
import { storableText } from '@adea-ai/types'
import { Effect } from 'effect'

import { provideRequestDatabase } from './database'
import { RequestDatabase } from './effect/database'
import {
  type WorkspaceRouteFailure,
  WorkspaceRouteInvalidRequest,
  WorkspaceRouteUnavailable,
} from './effect/error-catalogue'
import type { RequestServices } from './effect/services'
import { admitTaskWriteRoute, invalidTaskRequest, isUuid, readTaskCommand } from './task-request'
import { admitWorkspaceRoute, workspaceRouteCommandStep } from './effect/workspace-route'
import { workspaceJsonResponse } from './workspace-response'
import { readJsonRequest } from './bounded-request-body'

/** Task detail read and update, as Effect route programs (the route runs them through the boundary). */
type Context = { params: { taskId: string; workspaceId: string } }
export function taskDetailProgram(
  request: Request,
  { params }: Context
): Effect.Effect<Response, WorkspaceRouteFailure, RequestServices> {
  return provideRequestDatabase(
    Effect.gen(function* () {
      const { taskId, workspaceId } = yield* Effect.promise(async () => params)
      const resolution = yield* admitWorkspaceRoute(request, 'workspace.read', workspaceId)
      if (!isUuid(taskId)) return yield* Effect.fail(new WorkspaceRouteUnavailable())
      const database = yield* RequestDatabase
      const task = yield* database.use((db) =>
        // An archived task still answers, so a board that had it open can say what happened.
        getTaskForUser(db, workspaceId, taskId, resolution.principal, { includeArchived: true })
      )
      if (!task) return yield* Effect.fail(new WorkspaceRouteUnavailable())
      return workspaceJsonResponse({ task }, resolution, request, {
        headers: { 'cache-control': 'private, no-store' },
      })
    })
  )
}

export function taskUpdateProgram(
  request: Request,
  { params }: Context
): Effect.Effect<Response, WorkspaceRouteFailure, RequestServices> {
  return provideRequestDatabase(
    Effect.gen(function* () {
      const { taskId, workspaceId } = yield* Effect.promise(async () => params)
      const database = yield* RequestDatabase
      const { projectEditorOnly, resolution } = yield* admitTaskWriteRoute(request, workspaceId)
      const command = readTaskCommand(request, true, projectEditorOnly)
      const body = yield* Effect.tryPromise({
        try: () => readJsonRequest(request),
        catch: () => new WorkspaceRouteInvalidRequest(),
      })
      const input = body as ApiTaskUpdateInput
      const priorities = ['low', 'normal', 'high', 'urgent']
      const kinds = ['bug', 'feature', 'chore']
      if (
        !command ||
        !input ||
        !Object.keys(input).length ||
        (input.title !== undefined &&
          !storableText(input.title, 200, { field: 'task-title', recordId: taskId })) ||
        (input.objective !== undefined &&
          !storableText(input.objective, 20_000, {
            field: 'task-objective',
            recordId: taskId,
          })) ||
        (input.objectiveContentRefId !== undefined && !isUuid(input.objectiveContentRefId)) ||
        (input.objective !== undefined && input.objectiveContentRefId !== undefined) ||
        (input.priority !== undefined && !priorities.includes(input.priority)) ||
        (input.kind !== undefined && !kinds.includes(input.kind)) ||
        (input.controlPlaneExecutionRef !== undefined &&
          input.controlPlaneExecutionRef !== null &&
          (typeof input.controlPlaneExecutionRef !== 'string' ||
            !input.controlPlaneExecutionRef.trim() ||
            input.controlPlaneExecutionRef.length > 256)) ||
        (input.controlPlaneWorkflowRef !== undefined &&
          input.controlPlaneWorkflowRef !== null &&
          (typeof input.controlPlaneWorkflowRef !== 'string' ||
            !input.controlPlaneWorkflowRef.trim() ||
            input.controlPlaneWorkflowRef.length > 256))
      )
        return yield* invalidTaskRequest
      const db = yield* database.client
      const task = yield* workspaceRouteCommandStep(resolution, () =>
        updateTask(db, workspaceId, taskId, resolution.principal, input, command)
      )
      return yield* workspaceRouteCommandStep(resolution, () =>
        workspaceJsonResponse({ task }, resolution, request)
      )
    })
  )
}
