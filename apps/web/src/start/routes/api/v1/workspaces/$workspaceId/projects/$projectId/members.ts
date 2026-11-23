import { createFileRoute } from '@tanstack/solid-router'
import { handleDesktopWorkspacePreflight } from '../../../../../../../../server/desktop-workspace'
import { runRequest, runPromiseRequest } from '../../../../../../../../server/effect/boundary'
import { projectAgentRouteMapping } from '../../../../../../../../server/project-agent-request'
import { sharingErrorResponse } from '../../../../../../../../server/sharing-request'
import { workspaceInvalidRequestResponse } from '../../../../../../../../server/workspace-response'
import { projectMemberListProgram } from '../../../../../../../../server/project-route-programs'

/** A project's member list, readable by anyone who can see the project. */
function get(request: Request, workspaceId: string, projectId: string) {
  return runRequest(projectMemberListProgram(request, workspaceId, projectId), {
    request,
    mapping: projectAgentRouteMapping(request, (cause, resolution) =>
      sharingErrorResponse(cause, resolution, request)
    ),
  })
}

export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/projects/$projectId/members')(
  {
    server: {
      handlers: {
        GET: ({ request, params }) =>
          params?.workspaceId && params.projectId
            ? runPromiseRequest(request, () => get(request, params.workspaceId, params.projectId))
            : workspaceInvalidRequestResponse(request),
        OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
      },
    },
  }
)
