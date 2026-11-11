import { createFileRoute } from '@tanstack/solid-router'
import { createRuntimeNodeChallenge, readRuntimeNode } from '@adea-ai/db'

import { applicationDatabase } from '../../../../../../../../server/database'
import {
  guardDesktopWorkspaceRequest,
  handleDesktopWorkspacePreflight,
} from '../../../../../../../../server/desktop-workspace'
import {
  workspaceInvalidRequestResponse,
  workspaceJsonResponse,
  workspaceUnavailableResponse,
} from '../../../../../../../../server/workspace-response'
import {
  authorizeRuntimeNodeRequest,
  readJsonBody,
  runtimeNodeRefusalResponse,
} from '../../../../../../../../server/runtime-node-route'

/** One-time nonce the node signs; random, bounded, and single-use by storage. */
function challengeNonce(): string {
  return crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', '')
}

async function post(
  request: Request,
  { params }: { params: { runtimeNodeId: string; workspaceId: string } }
) {
  const rejected = guardDesktopWorkspaceRequest(request)
  if (rejected) return rejected
  const { runtimeNodeId, workspaceId } = await params
  const access = await authorizeRuntimeNodeRequest(request, workspaceId)
  if ('refusal' in access) return access.refusal

  const body = (await readJsonBody(request)) as Record<string, unknown> | undefined
  const purpose = body?.purpose
  if (purpose !== 'rotate' && purpose !== 'proof') return workspaceInvalidRequestResponse(request)

  const database = applicationDatabase()
  const node = await readRuntimeNode(database, workspaceId, runtimeNodeId).catch(() => null)
  if (!node || node.pairingState === 'revoked') return workspaceUnavailableResponse(request)

  try {
    const challenge = await createRuntimeNodeChallenge(database, {
      createdByUserId: access.resolution.principal.userId,
      kind: node.kind,
      nonce: challengeNonce(),
      purpose,
      runtimeNodeId: node.id,
      workspaceId,
    })
    return workspaceJsonResponse({ challenge, node: null }, access.resolution, request, {
      headers: { 'cache-control': 'private, no-store' },
    })
  } catch (error) {
    return runtimeNodeRefusalResponse(request, error)
  }
}

export const Route = createFileRoute(
  '/api/v1/workspaces/$workspaceId/runtime-nodes/$runtimeNodeId/challenges'
)({
  server: {
    handlers: {
      POST: ({ request, params }) => post(request, { params }),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
