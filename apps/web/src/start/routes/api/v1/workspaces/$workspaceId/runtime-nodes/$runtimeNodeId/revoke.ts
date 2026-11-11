import { createFileRoute } from '@tanstack/solid-router'
import { revokeRuntimeNode } from '@adea-ai/db'

import { applicationDatabase } from '../../../../../../../../server/database'
import {
  guardDesktopWorkspaceRequest,
  handleDesktopWorkspacePreflight,
} from '../../../../../../../../server/desktop-workspace'
import { parseRuntimeNodeRevocation } from '../../../../../../../../server/runtime-node-request'
import {
  workspaceInvalidRequestResponse,
  workspaceJsonResponse,
} from '../../../../../../../../server/workspace-response'
import {
  authorizeRuntimeNodeRequest,
  readJsonBody,
  runtimeNodeRefusalResponse,
} from '../../../../../../../../server/runtime-node-route'

async function post(
  request: Request,
  { params }: { params: { runtimeNodeId: string; workspaceId: string } }
) {
  const rejected = guardDesktopWorkspaceRequest(request)
  if (rejected) return rejected
  const { runtimeNodeId, workspaceId } = await params
  const access = await authorizeRuntimeNodeRequest(request, workspaceId)
  if ('refusal' in access) return access.refusal

  const parsed = parseRuntimeNodeRevocation(await readJsonBody(request))
  if (!parsed) return workspaceInvalidRequestResponse(request)

  try {
    const node = await revokeRuntimeNode(applicationDatabase(), {
      actorUserId: access.resolution.principal.userId,
      reason: parsed.reason,
      runtimeNodeId,
      workspaceId,
    })
    return workspaceJsonResponse({ node }, access.resolution, request, {
      headers: { 'cache-control': 'private, no-store' },
    })
  } catch (error) {
    return runtimeNodeRefusalResponse(request, error)
  }
}

export const Route = createFileRoute(
  '/api/v1/workspaces/$workspaceId/runtime-nodes/$runtimeNodeId/revoke'
)({
  server: {
    handlers: {
      POST: ({ request, params }) => post(request, { params }),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
