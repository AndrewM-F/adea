import { routeFailureResponse } from '../../../../../../../../server/effect/error-catalogue'
import { createFileRoute } from '@tanstack/solid-router'
import {
  activeRuntimeNodeSigningKey,
  findRuntimeNodeChallenge,
  fingerprintOf,
  rotateRuntimeNodeKeys,
} from '@adea-ai/db'
import { Effect } from 'effect'

import { provideRequestDatabase } from '../../../../../../../../server/database'
import { absentUnlessTemporary } from '../../../../../../../../server/database-failure'
import { RequestDatabase } from '../../../../../../../../server/effect/database'
import { runWriteRequest } from '../../../../../../../../server/effect/boundary'
import {
  admitWorkspaceRoute,
  workspaceRouteCommandStep,
  WorkspaceRouteInvalidRequest,
  WorkspaceRouteUnavailable,
} from '../../../../../../../../server/effect/workspace-route'
import { handleDesktopWorkspacePreflight } from '../../../../../../../../server/desktop-workspace'
import { verifyRuntimeNodeProof } from '../../../../../../../../server/runtime-node-proof'
import { parseRuntimeNodeRotation } from '../../../../../../../../server/runtime-node-request'
import { workspaceJsonResponse } from '../../../../../../../../server/workspace-response'
import {
  readJsonBodyEffect,
  runtimeNodeRefusalResponse,
} from '../../../../../../../../server/runtime-node-route'

function post(request: Request, workspaceId: string, runtimeNodeId: string) {
  return runWriteRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const resolution = yield* admitWorkspaceRoute(request, 'runtime.invoke', workspaceId)
        const parsed = parseRuntimeNodeRotation(yield* readJsonBodyEffect(request))
        if (!parsed) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())

        const requestDatabase = yield* RequestDatabase
        const database = yield* requestDatabase.client
        const challenge = yield* Effect.promise(() =>
          findRuntimeNodeChallenge(database, {
            challengeId: parsed.challengeId,
            workspaceId,
          }).catch(absentUnlessTemporary)
        )
        if (!challenge) return yield* Effect.fail(new WorkspaceRouteUnavailable())

        const current = yield* workspaceRouteCommandStep(resolution, () =>
          activeRuntimeNodeSigningKey(database, workspaceId, runtimeNodeId)
        )

        // Two proofs: the replacement key proves possession of itself, and the node's current key
        // approves exactly the keys that replace it.
        const proof = {
          challengeId: parsed.challengeId,
          nonce: challenge.nonce,
          runtimeNodeId,
          workspaceId,
        }
        const publicKeyOf = (role: 'signing' | 'command_encryption') =>
          parsed.keys.find((key) => key.role === role)!.publicKey
        const verified = yield* Effect.promise(
          async () =>
            (await verifyRuntimeNodeProof({
              ...proof,
              publicKey: publicKeyOf('signing'),
              purpose: 'rotate',
              signature: parsed.signature,
            })) &&
            (await verifyRuntimeNodeProof({
              ...proof,
              publicKey: current.publicKey,
              purpose: 'rotate_approval',
              replacementFingerprints: {
                commandEncryption: fingerprintOf(publicKeyOf('command_encryption')),
                signing: fingerprintOf(publicKeyOf('signing')),
              },
              signature: parsed.currentKeySignature,
            }))
        )
        if (!verified) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())

        return yield* workspaceRouteCommandStep(resolution, async () => {
          const node = await rotateRuntimeNodeKeys(database, {
            approvedByFingerprint: current.fingerprint,
            challengeId: parsed.challengeId,
            keys: parsed.keys,
            ownerUserId: resolution.principal.userId,
            runtimeNodeId,
            workspaceId,
          })
          return workspaceJsonResponse({ node }, resolution, request, {
            headers: { 'cache-control': 'private, no-store' },
          })
        })
      })
    ),
    {
      request,
      mapping: (error) =>
        routeFailureResponse(error, request, (cause) => runtimeNodeRefusalResponse(request, cause)),
    }
  )
}

export const Route = createFileRoute(
  '/api/v1/workspaces/$workspaceId/runtime-nodes/$runtimeNodeId/rotate'
)({
  server: {
    handlers: {
      POST: ({ request, params }) => post(request, params.workspaceId, params.runtimeNodeId),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
