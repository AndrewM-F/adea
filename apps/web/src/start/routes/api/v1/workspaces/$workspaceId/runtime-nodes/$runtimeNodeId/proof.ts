import { createFileRoute } from '@tanstack/solid-router'
import {
  activeRuntimeNodeSigningKey,
  findRuntimeNodeChallenge,
  recordRuntimeNodeProof,
} from '@adea-ai/db'

import { applicationDatabase } from '../../../../../../../../server/database'
import {
  guardDesktopWorkspaceRequest,
  handleDesktopWorkspacePreflight,
} from '../../../../../../../../server/desktop-workspace'
import { verifyRuntimeNodeProof } from '../../../../../../../../server/runtime-node-proof'
import { parseRuntimeNodeProofBody } from '../../../../../../../../server/runtime-node-request'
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

  const parsed = parseRuntimeNodeProofBody(await readJsonBody(request))
  if (!parsed) return workspaceInvalidRequestResponse(request)

  const database = applicationDatabase()
  const challenge = await findRuntimeNodeChallenge(database, {
    challengeId: parsed.challengeId,
    workspaceId,
  }).catch(() => null)
  if (!challenge) return workspaceUnavailableResponse(request)

  // The node proves liveness with the signing key it actually registered, not
  // with a key it presents on the spot.
  const signing = await activeRuntimeNodeSigningKey(database, workspaceId, runtimeNodeId).catch(
    () => null
  )
  if (!signing) return workspaceUnavailableResponse(request)

  const verified = await verifyRuntimeNodeProof({
    challengeId: parsed.challengeId,
    nonce: challenge.nonce,
    publicKey: signing.publicKey,
    purpose: 'proof',
    runtimeNodeId,
    signature: parsed.signature,
    workspaceId,
  })
  if (!verified) return workspaceInvalidRequestResponse(request)

  try {
    const proof = await recordRuntimeNodeProof(database, {
      challengeId: parsed.challengeId,
      runtimeNodeId,
      workspaceId,
    })
    return workspaceJsonResponse({ proof }, access.resolution, request, {
      headers: { 'cache-control': 'private, no-store' },
    })
  } catch (error) {
    return runtimeNodeRefusalResponse(request, error)
  }
}

export const Route = createFileRoute(
  '/api/v1/workspaces/$workspaceId/runtime-nodes/$runtimeNodeId/proof'
)({
  server: {
    handlers: {
      POST: ({ request, params }) => post(request, { params }),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
