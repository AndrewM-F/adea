import { createFileRoute } from '@tanstack/solid-router'
import { findRuntimeNodeChallenge, rotateRuntimeNodeKeys } from '@adea-ai/db'

import { applicationDatabase } from '../../../../../../../../server/database'
import {
  guardDesktopWorkspaceRequest,
  handleDesktopWorkspacePreflight,
} from '../../../../../../../../server/desktop-workspace'
import { verifyRuntimeNodeProof } from '../../../../../../../../server/runtime-node-proof'
import { parseRuntimeNodeRotation } from '../../../../../../../../server/runtime-node-request'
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

async function post(
  request: Request,
  { params }: { params: { runtimeNodeId: string; workspaceId: string } }
) {
  const rejected = guardDesktopWorkspaceRequest(request)
  if (rejected) return rejected
  const { runtimeNodeId, workspaceId } = await params
  const access = await authorizeRuntimeNodeRequest(request, workspaceId)
  if ('refusal' in access) return access.refusal

  const parsed = parseRuntimeNodeRotation(await readJsonBody(request))
  if (!parsed) return workspaceInvalidRequestResponse(request)

  const database = applicationDatabase()
  const challenge = await findRuntimeNodeChallenge(database, {
    challengeId: parsed.challengeId,
    workspaceId,
  }).catch(() => null)
  if (!challenge) return workspaceUnavailableResponse(request)

  // The replacement key must prove possession of itself; a rotation signed with
  // the key being retired is exactly what this refuses.
  const verified = await verifyRuntimeNodeProof({
    challengeId: parsed.challengeId,
    nonce: challenge.nonce,
    publicKey: parsed.keys.find((key) => key.role === 'signing')!.publicKey,
    purpose: 'rotate',
    runtimeNodeId,
    signature: parsed.signature,
    workspaceId,
  })
  if (!verified) return workspaceInvalidRequestResponse(request)

  try {
    const node = await rotateRuntimeNodeKeys(database, {
      challengeId: parsed.challengeId,
      keys: parsed.keys,
      ownerUserId: access.resolution.principal.userId,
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
  '/api/v1/workspaces/$workspaceId/runtime-nodes/$runtimeNodeId/rotate'
)({
  server: {
    handlers: {
      POST: ({ request, params }) => post(request, { params }),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
