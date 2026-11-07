import { createFileRoute } from '@tanstack/solid-router'
import { listAuthorizedGroupAgentCandidates } from '@adea-ai/db'

import { withRequestScope } from '../../../../../../server/request-scope'
import { applicationDatabase } from '../../../../../../server/database'
import {
  guardDesktopWorkspaceRequest,
  handleDesktopWorkspacePreflight,
} from '../../../../../../server/desktop-workspace'
import {
  listGroupAgentCandidates,
  parseGroupAgentCandidateScope,
} from '../../../../../../server/group-agent-candidates'
import { readCandidateSourceWorkspaceIds } from '../../../../../../server/group-grant-requests'
import { authorizeWorkspace } from '../../../../../../server/workspace-authorization'
import { resolveWorkspacePrincipal } from '../../../../../../server/workspace-principal'
import {
  workspaceInvalidRequestResponse,
  workspaceJsonResponse,
  workspaceUnavailableResponse,
} from '../../../../../../server/workspace-response'

/**
 * GET the foreign Agents this workspace's groups may consider (#1178), from the source workspaces
 * named by repeated `sourceWorkspaceId` parameters. Only sources where the caller can update the
 * workspace contribute. A listing never enlists: `grantsEnlistment` is always false and the
 * issuer re-proves source authority under a lock when a group is saved. A refused or failed read is
 * `status: 'unavailable'` with no candidates, so it cannot be read as "none".
 */
async function get(request: Request, { params }: { params: { workspaceId: string } }) {
  const rejected = guardDesktopWorkspaceRequest(request)
  if (rejected) return rejected
  const { workspaceId } = await params
  const resolution = await resolveWorkspacePrincipal(request)
  if (!resolution) return workspaceUnavailableResponse(request, 401)
  if (!(await authorizeWorkspace(resolution.principal, 'workspace.read', workspaceId)).allowed)
    return workspaceUnavailableResponse(request)
  const sourceWorkspaceIds = readCandidateSourceWorkspaceIds(new URL(request.url))
  if (!sourceWorkspaceIds) return workspaceInvalidRequestResponse(request)
  const scope = parseGroupAgentCandidateScope(
    { sourceWorkspaceIds, workspaceId },
    resolution.principal
  )
  if (!scope) return workspaceInvalidRequestResponse(request)
  const listing = await listGroupAgentCandidates(scope, {
    listCandidates: (validated) =>
      listAuthorizedGroupAgentCandidates(applicationDatabase(), validated),
  })
  return workspaceJsonResponse(listing, resolution, request)
}

export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/group-agent-candidates')({
  server: {
    handlers: {
      GET: ({ request, params }) => withRequestScope(() => get(request, { params })),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
