import { createFileRoute } from '@tanstack/solid-router'
import { handleDesktopWorkspacePreflight } from '../../../../../../../server/desktop-workspace'
import { runRequest, runWriteRequest } from '../../../../../../../server/effect/boundary'
import {
  taskDetailProgram,
  taskUpdateProgram,
} from '../../../../../../../server/task-detail-request'
import { taskRouteMapping } from '../../../../../../../server/task-request'

export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/tasks/$taskId')({
  server: {
    handlers: {
      GET: ({ request, params }) =>
        runRequest(taskDetailProgram(request, { params }), {
          request,
          mapping: taskRouteMapping(request),
        }),
      PATCH: ({ request, params }) =>
        runWriteRequest(taskUpdateProgram(request, { params }), {
          request,
          mapping: taskRouteMapping(request),
        }),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
