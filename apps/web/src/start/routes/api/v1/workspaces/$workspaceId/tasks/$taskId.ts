import { createFileRoute } from '@tanstack/solid-router'
import { withRequestScope } from '../../../../../../../server/request-scope'
import type { ApiTaskUpdateInput } from '@adea-ai/api-client'
import { getTaskForUser, updateTask } from '@adea-ai/db'
import { Effect } from 'effect'

import { provideRequestDatabase } from '../../../../../../../server/database'
import { runRequest, runWriteRequest } from '../../../../../../../server/effect/boundary'
import { handleDesktopWorkspacePreflight } from '../../../../../../../server/desktop-workspace'
import {
  admitTaskRoute,
  commandStep,
  invalidTaskRequest,
  isUuid,
  readTaskCommand,
  TaskInvalidRequest,
  taskRouteMapping,
  TaskUnavailable,
} from '../../../../../../../server/task-request'
import { workspaceJsonResponse } from '../../../../../../../server/workspace-response'
import { readJsonRequest } from '../../../../../../../server/bounded-request-body'
import { RequestDatabase } from '../../../../../../../server/effect/database'

type Context = { params: { taskId: string; workspaceId: string } }
function get(request: Request, { params }: Context) {
  return runRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const { taskId, workspaceId } = yield* Effect.promise(async () => params)
        const resolution = yield* admitTaskRoute(request, 'workspace.read', workspaceId)
        const database = yield* RequestDatabase
        const task = yield* database.use((db) =>
          getTaskForUser(db, workspaceId, taskId, resolution.principal)
        )
        if (!task) return yield* Effect.fail(new TaskUnavailable())
        return workspaceJsonResponse({ task }, resolution, request, {
          headers: { 'cache-control': 'private, no-store' },
        })
      })
    ),
    { request, mapping: taskRouteMapping(request) }
  )
}

function patch(request: Request, { params }: Context) {
  return runWriteRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const { taskId, workspaceId } = yield* Effect.promise(async () => params)
        const database = yield* RequestDatabase
        const resolution = yield* admitTaskRoute(request, 'workspace.update', workspaceId)
        const command = readTaskCommand(request, true)
        const body = yield* Effect.tryPromise({
          try: () => readJsonRequest(request),
          catch: () => new TaskInvalidRequest(),
        })
        const input = body as ApiTaskUpdateInput
        const priorities = ['low', 'normal', 'high', 'urgent']
        const kinds = ['bug', 'feature', 'chore']
        if (
          !command ||
          !input ||
          !Object.keys(input).length ||
          (input.title !== undefined &&
            (typeof input.title !== 'string' || !input.title.trim() || input.title.length > 200)) ||
          (input.objective !== undefined &&
            (typeof input.objective !== 'string' ||
              !input.objective.trim() ||
              input.objective.length > 20_000)) ||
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
        const task = yield* commandStep(resolution, () =>
          updateTask(db, workspaceId, taskId, resolution.principal, input, command)
        )
        return yield* commandStep(resolution, () =>
          workspaceJsonResponse({ task }, resolution, request)
        )
      })
    ),
    { request, mapping: taskRouteMapping(request) }
  )
}

export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/tasks/$taskId')({
  server: {
    handlers: {
      GET: ({ request, params }) => withRequestScope(() => get(request, { params })),
      PATCH: ({ request, params }) => withRequestScope(() => patch(request, { params })),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
