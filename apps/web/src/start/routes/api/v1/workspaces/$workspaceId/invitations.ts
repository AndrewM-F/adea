import { createFileRoute } from '@tanstack/solid-router'
import { handleDesktopWorkspacePreflight } from '../../../../../../server/desktop-workspace'
import {
  runRequest,
  runWriteRequest,
  runPromiseRequest,
} from '../../../../../../server/effect/boundary'
import { membershipRouteMapping } from '../../../../../../server/membership-request'
import { workspaceInvalidRequestResponse } from '../../../../../../server/workspace-response'
import {
  invitationListProgram,
  invitationCreateProgram,
} from '../../../../../../server/membership-route-programs'

/**
 * Workspace invitations (ADR 0012). Both verbs need `membership.manage`.
 * Listing never includes tokens; creating returns the plaintext token exactly
 * once. No email is sent: the inviter copies the link.
 */
function get(request: Request, workspaceId: string) {
  return runRequest(invitationListProgram(request, workspaceId), {
    request,
    mapping: membershipRouteMapping(request),
  })
}

function post(request: Request, workspaceId: string) {
  return runWriteRequest(invitationCreateProgram(request, workspaceId), {
    request,
    mapping: membershipRouteMapping(request),
  })
}

export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/invitations')({
  server: {
    handlers: {
      GET: ({ request, params }) =>
        params?.workspaceId
          ? runPromiseRequest(request, () => get(request, params.workspaceId))
          : workspaceInvalidRequestResponse(request),
      POST: ({ request, params }) =>
        params?.workspaceId
          ? runPromiseRequest(request, () => post(request, params.workspaceId))
          : workspaceInvalidRequestResponse(request),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
