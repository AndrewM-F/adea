import { createFileRoute } from '@tanstack/solid-router'
import { readGroupStandingModel } from '@adea-ai/db'

import { withRequestScope } from '../../../../../../../../server/request-scope'
import { conversationErrorResponse } from '../../../../../../../../server/conversation-response'
import { applicationDatabase } from '../../../../../../../../server/database'
import {
  guardDesktopWorkspaceRequest,
  handleDesktopWorkspacePreflight,
} from '../../../../../../../../server/desktop-workspace'
import { readGroupStanding } from '../../../../../../../../server/group-standing-read'
import { authorizeWorkspace } from '../../../../../../../../server/workspace-authorization'
import { resolveWorkspacePrincipal } from '../../../../../../../../server/workspace-principal'
import {
  workspaceJsonResponse,
  workspaceUnavailableResponse,
} from '../../../../../../../../server/workspace-response'

/**
 * GET a group's member standing (#1178): for each roster member, the grant state, whether it is in
 * force, the join point and when access ends. The canonical read applies the product's own
 * channel-read chain, so a non-member, a revoked member and a missing group all get the same 404.
 * No grant id, revision or content is ever in the answer.
 */
async function get(
  request: Request,
  { params }: { params: { channelId: string; workspaceId: string } }
) {
  const rejected = guardDesktopWorkspaceRequest(request)
  if (rejected) return rejected
  const { channelId, workspaceId } = await params
  const resolution = await resolveWorkspacePrincipal(request)
  if (!resolution) return workspaceUnavailableResponse(request, 401)
  if (!(await authorizeWorkspace(resolution.principal, 'workspace.read', workspaceId)).allowed)
    return workspaceUnavailableResponse(request)
  try {
    const standing = await readGroupStanding(resolution.principal, channelId, {
      readStanding: ({ channelId: groupId, requester }) =>
        readGroupStandingModel(applicationDatabase(), {
          channelId: groupId,
          requester,
          workspaceId,
        }),
    })
    return workspaceJsonResponse({ standing }, resolution, request)
  } catch (error) {
    return conversationErrorResponse(error, resolution, request)
  }
}

export const Route = createFileRoute(
  '/api/v1/workspaces/$workspaceId/channels/$channelId/standing'
)({
  server: {
    handlers: {
      GET: ({ request, params }) => withRequestScope(() => get(request, { params })),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
