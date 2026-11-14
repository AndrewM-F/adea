import { createFileRoute } from '@tanstack/solid-router'
import {
  findGroupParticipationGrant,
  findGroupSharingGrant,
  revokeGroupGrant,
  shareGroupHistory,
} from '@adea-ai/db'

import { withRequestScope } from '../../../../../../../../server/request-scope'
import { applicationDatabase } from '../../../../../../../../server/database'
import {
  guardDesktopWorkspaceRequest,
  handleDesktopWorkspacePreflight,
} from '../../../../../../../../server/desktop-workspace'
import { revokeGroupGrantCommand } from '../../../../../../../../server/group-grant-commands'
import { parseGroupRevokeRequest } from '../../../../../../../../server/group-grant-requests'
import { authorizeWorkspace } from '../../../../../../../../server/workspace-authorization'
import { resolveWorkspacePrincipal } from '../../../../../../../../server/workspace-principal'
import {
  workspaceInvalidRequestResponse,
  workspaceJsonResponse,
  workspaceUnavailableResponse,
} from '../../../../../../../../server/workspace-response'
import { readJsonRequest } from '../../../../../../../../server/bounded-request-body'

/**
 * POST a revocation (#1178). The body names a member (`participant`) and, to revoke one of their
 * sharing grants instead of their participation, a `scope`. The server resolves the stored grant;
 * the client never sends a grant id. The store proves group-management authority and revokes in one
 * transaction, effective for the next read, turn and publication. Jobs the member owns keep running
 * and their late results are held by the publication gate. Every refusal is the same 404.
 */
async function post(
  request: Request,
  { params }: { params: { channelId: string; workspaceId: string } }
) {
  const rejected = guardDesktopWorkspaceRequest(request)
  if (rejected) return rejected
  const { channelId, workspaceId } = await params
  const resolution = await resolveWorkspacePrincipal(request)
  if (!resolution) return workspaceUnavailableResponse(request, 401)
  if (!(await authorizeWorkspace(resolution.principal, 'workspace.update', workspaceId)).allowed)
    return workspaceUnavailableResponse(request)
  let body: unknown
  try {
    body = await readJsonRequest(request)
  } catch {
    return workspaceInvalidRequestResponse(request)
  }
  const revoke = parseGroupRevokeRequest(body)
  if (!revoke) return workspaceInvalidRequestResponse(request)
  const database = applicationDatabase()
  let target
  try {
    target = revoke.scope
      ? await findGroupSharingGrant(
          database,
          workspaceId,
          channelId,
          revoke.participant,
          revoke.scope
        )
      : await findGroupParticipationGrant(database, workspaceId, channelId, revoke.participant)
  } catch {
    return workspaceUnavailableResponse(request)
  }
  if (!target) return workspaceUnavailableResponse(request)
  const outcome = await revokeGroupGrantCommand(
    { grantId: target.grantId, groupId: channelId, kind: target.kind, workspaceId },
    {
      database,
      operations: { revokeGroupGrant, shareGroupHistory },
      principal: resolution.principal,
    }
  )
  if (!outcome.ok) return workspaceUnavailableResponse(request)
  return workspaceJsonResponse({ revoked: outcome.revoked }, resolution, request)
}

export const Route = createFileRoute(
  '/api/v1/workspaces/$workspaceId/channels/$channelId/revocations'
)({
  server: {
    handlers: {
      POST: ({ request, params }) => withRequestScope(() => post(request, { params })),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
