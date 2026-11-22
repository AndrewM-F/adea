import { createFileRoute } from '@tanstack/solid-router'
import { withRequestScope } from '../../../../../../server/request-scope'
import type { ApiTaskCreateInput } from '@adea-ai/api-client'
import { createTask, listTasksForUser } from '@adea-ai/db'
import { Effect } from 'effect'

import { provideRequestDatabase } from '../../../../../../server/database'
import { runRequest, runWriteRequest } from '../../../../../../server/effect/boundary'
import { RequestDatabase } from '../../../../../../server/effect/database'
import { handleDesktopWorkspacePreflight } from '../../../../../../server/desktop-workspace'
import {
  admitTaskRoute,
  commandStep,
  invalidTaskRequest,
  isUuid,
  readTaskCommand,
  TaskInvalidRequest,
  taskRouteMapping,
} from '../../../../../../server/task-request'
import { workspaceJsonResponse } from '../../../../../../server/workspace-response'
import { readJsonRequest } from '../../../../../../server/bounded-request-body'

type Context = { params: { workspaceId: string } }
function get(request: Request, { params }: Context) {
  return runRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const { workspaceId } = yield* Effect.promise(async () => params)
        const resolution = yield* admitTaskRoute(request, 'workspace.read', workspaceId)
        const database = yield* RequestDatabase
        const tasks = yield* database.use((db) =>
          listTasksForUser(db, workspaceId, resolution.principal)
        )
        return workspaceJsonResponse(tasks, resolution, request, {
          headers: { 'cache-control': 'private, no-store' },
        })
      })
    ),
    { request, mapping: taskRouteMapping(request) }
  )
}

function post(request: Request, { params }: Context) {
  return runWriteRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const { workspaceId } = yield* Effect.promise(async () => params)
        const database = yield* RequestDatabase
        const resolution = yield* admitTaskRoute(request, 'workspace.update', workspaceId)
        const command = readTaskCommand(request, false)
        const body = yield* Effect.tryPromise({
          try: () => readJsonRequest(request),
          catch: () => new TaskInvalidRequest(),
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
        const task = yield* commandStep(resolution, () =>
          createTask(db, workspaceId, resolution.principal, input, command)
        )
        return yield* commandStep(resolution, () =>
          workspaceJsonResponse({ task }, resolution, request, { status: 201 })
        )
      })
    ),
    { request, mapping: taskRouteMapping(request) }
  )
}

export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/tasks')({
  server: {
    handlers: {
      GET: ({ request, params }) => withRequestScope(() => get(request, { params })),
      POST: ({ request, params }) => withRequestScope(() => post(request, { params })),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
