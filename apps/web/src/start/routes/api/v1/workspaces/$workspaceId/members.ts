import { createFileRoute } from '@tanstack/solid-router'
import { handleDesktopWorkspacePreflight } from '../../../../../../server/desktop-workspace'
import { runRequest, runPromiseRequest } from '../../../../../../server/effect/boundary'
import { membershipRouteMapping } from '../../../../../../server/membership-request'
import { workspaceInvalidRequestResponse } from '../../../../../../server/workspace-response'
import { memberListProgram } from '../../../../../../server/membership-route-programs'

/** Workspace members, for the Share dialog's picker. Display names and roles only. */
function get(request: Request, workspaceId: string) {
  return runRequest(memberListProgram(request, workspaceId), {
    request,
    mapping: membershipRouteMapping(request),
  })
}

export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/members')({
  server: {
    handlers: {
      GET: ({ request, params }) =>
        params?.workspaceId
          ? runPromiseRequest(request, () => get(request, params.workspaceId))
          : workspaceInvalidRequestResponse(request),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
