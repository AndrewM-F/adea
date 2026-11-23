import { createFileRoute } from '@tanstack/solid-router'
import { handleDesktopWorkspacePreflight } from '../../../../../../../../server/desktop-workspace'
import { runWriteRequest, runPromiseRequest } from '../../../../../../../../server/effect/boundary'
import { membershipRouteMapping } from '../../../../../../../../server/membership-request'
import { workspaceInvalidRequestResponse } from '../../../../../../../../server/workspace-response'
import { invitationRevokeProgram } from '../../../../../../../../server/membership-route-programs'

function post(request: Request, workspaceId: string, invitationId: string) {
  return runWriteRequest(invitationRevokeProgram(request, workspaceId, invitationId), {
    request,
    mapping: membershipRouteMapping(request),
  })
}

export const Route = createFileRoute(
  '/api/v1/workspaces/$workspaceId/invitations/$invitationId/revoke'
)({
  server: {
    handlers: {
      POST: ({ request, params }) =>
        params?.workspaceId && params.invitationId
          ? runPromiseRequest(request, () => post(request, params.workspaceId, params.invitationId))
          : workspaceInvalidRequestResponse(request),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
