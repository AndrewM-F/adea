import { createFileRoute } from '@tanstack/solid-router'
import {
  findGroupSharingGrant,
  loadGroupAdmission,
  revokeGroupGrant,
  shareGroupHistory,
  sharingGrantIdFor,
} from '@adea-ai/db'

import { withRequestScope } from '../../../../../../../../server/request-scope'
import { applicationDatabase } from '../../../../../../../../server/database'
import {
  guardDesktopWorkspaceRequest,
  handleDesktopWorkspacePreflight,
} from '../../../../../../../../server/desktop-workspace'
import { shareGroupHistoryCommand } from '../../../../../../../../server/group-grant-commands'
import { parseGroupShareRequest } from '../../../../../../../../server/group-grant-requests'
import { authorizeWorkspace } from '../../../../../../../../server/workspace-authorization'
import { resolveWorkspacePrincipal } from '../../../../../../../../server/workspace-principal'
import {
  workspaceInvalidRequestResponse,
  workspaceJsonResponse,
  workspaceUnavailableResponse,
} from '../../../../../../../../server/workspace-response'
import { readJsonRequest } from '../../../../../../../../server/bounded-request-body'

/**
 * POST an audience-aware share (#1178): earlier history or earlier summary, one scope at a time,
 * with one exact member who is on the roster now. The server derives the grant id from
 * (member, scope), issues the next revision, and stamps the issue instant and expiry from its own
 * clock. A share binds to the member's current admission: if they are removed and readmitted, it
 * no longer applies. The store proves group-management authority. Every refusal is the same 404.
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
  const share = parseGroupShareRequest(body)
  if (!share) return workspaceInvalidRequestResponse(request)
  const database = applicationDatabase()
  let revision: number
  try {
    // Shares go to current members only, so nobody can pre-stage earlier history for a future
    // admission.
    const admission = await loadGroupAdmission(database, workspaceId, channelId, share.participant)
    if (!admission) return workspaceUnavailableResponse(request)
    const stored = await findGroupSharingGrant(
      database,
      workspaceId,
      channelId,
      share.participant,
      share.scope
    )
    revision = (stored?.revision ?? 0) + 1
  } catch {
    return workspaceUnavailableResponse(request)
  }
  const outcome = await shareGroupHistoryCommand(
    {
      expiresInMs: share.expiresInMs,
      grantId: sharingGrantIdFor(share.participant, share.scope),
      groupId: channelId,
      participant: share.participant,
      revision,
      scope: share.scope,
      workspaceId,
    },
    {
      database,
      operations: { revokeGroupGrant, shareGroupHistory },
      principal: resolution.principal,
    }
  )
  if (!outcome.ok) return workspaceUnavailableResponse(request)
  return workspaceJsonResponse({ shared: true }, resolution, request)
}

export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/channels/$channelId/shares')({
  server: {
    handlers: {
      POST: ({ request, params }) => withRequestScope(() => post(request, { params })),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
