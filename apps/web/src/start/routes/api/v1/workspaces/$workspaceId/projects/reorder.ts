import { createFileRoute } from '@tanstack/solid-router'
import { handleDesktopWorkspacePreflight } from '../../../../../../../server/desktop-workspace'
import { runWriteRequest, runPromiseRequest } from '../../../../../../../server/effect/boundary'
import { projectAgentRouteMapping } from '../../../../../../../server/project-agent-request'
import { projectReorderProgram } from '../../../../../../../server/project-route-programs'

function post(request: Request, workspaceId: string) {
  return runWriteRequest(projectReorderProgram(request, workspaceId), {
    request,
    mapping: projectAgentRouteMapping(request),
  })
}

function options(request: Request) {
  return handleDesktopWorkspacePreflight(request)
}
export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/projects/reorder')({
  server: {
    handlers: {
      POST: ({ request, params }) =>
        runPromiseRequest(request, () => post(request, params.workspaceId)),
      OPTIONS: ({ request }) => runPromiseRequest(request, () => options(request)),
    },
  },
})
