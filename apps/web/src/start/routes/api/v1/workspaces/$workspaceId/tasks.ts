import { createFileRoute } from '@tanstack/solid-router'
import {
  runRequest,
  runWriteRequest,
  runPromiseRequest,
} from '../../../../../../server/effect/boundary'
import { handleDesktopWorkspacePreflight } from '../../../../../../server/desktop-workspace'
import { taskRouteMapping } from '../../../../../../server/task-request'
import { taskListProgram, taskCreateProgram } from '../../../../../../server/task-route-programs'

type Context = { params: { workspaceId: string } }
function get(request: Request, { params }: Context) {
  return runRequest(taskListProgram(request, { params }), {
    request,
    mapping: taskRouteMapping(request),
  })
}

function post(request: Request, { params }: Context) {
  return runWriteRequest(taskCreateProgram(request, { params }), {
    request,
    mapping: taskRouteMapping(request),
  })
}

export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/tasks')({
  server: {
    handlers: {
      GET: ({ request, params }) => runPromiseRequest(request, () => get(request, { params })),
      POST: ({ request, params }) => runPromiseRequest(request, () => post(request, { params })),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
