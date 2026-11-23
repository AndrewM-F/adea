import { createFileRoute } from '@tanstack/solid-router'
import { handleDesktopWorkspacePreflight } from '../../../../../../../../server/desktop-workspace'
import { runWriteRequest, runPromiseRequest } from '../../../../../../../../server/effect/boundary'
import { projectAgentRouteMapping } from '../../../../../../../../server/project-agent-request'
import { workspaceInvalidRequestResponse } from '../../../../../../../../server/workspace-response'
import { projectVisibilityProgram } from '../../../../../../../../server/project-route-programs'

/** Owners and admins (`membership.manage`) decide who can see a project. */
function patch(request: Request, workspaceId: string, projectId: string) {
  return runWriteRequest(projectVisibilityProgram(request, workspaceId, projectId), {
    request,
    mapping: projectAgentRouteMapping(request),
  })
}

export const Route = createFileRoute(
  '/api/v1/workspaces/$workspaceId/projects/$projectId/visibility'
)({
  server: {
    handlers: {
      PATCH: ({ request, params }) =>
        params?.workspaceId && params.projectId
          ? runPromiseRequest(request, () => patch(request, params.workspaceId, params.projectId))
          : workspaceInvalidRequestResponse(request),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
