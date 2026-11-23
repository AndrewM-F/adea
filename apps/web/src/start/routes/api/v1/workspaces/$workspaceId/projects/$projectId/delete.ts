import { createFileRoute } from '@tanstack/solid-router'
import { handleDesktopWorkspacePreflight } from '../../../../../../../../server/desktop-workspace'
import { runWriteRequest, runPromiseRequest } from '../../../../../../../../server/effect/boundary'
import { projectAgentRouteMapping } from '../../../../../../../../server/project-agent-request'
import { projectDeleteProgram } from '../../../../../../../../server/project-route-programs'

type Context = { params: { projectId: string; workspaceId: string } }

/** Soft-delete: the project leaves every listing; its rows and history stay. */
function post(request: Request, { params }: Context) {
  return runWriteRequest(projectDeleteProgram(request, { params }), {
    request,
    mapping: projectAgentRouteMapping(request),
  })
}

function options(request: Request) {
  return handleDesktopWorkspacePreflight(request)
}
export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/projects/$projectId/delete')({
  server: {
    handlers: {
      POST: ({ request, params }) => runPromiseRequest(request, () => post(request, { params })),
      OPTIONS: ({ request }) => runPromiseRequest(request, () => options(request)),
    },
  },
})
