import { routeFailureResponse } from '../../../../../../../../server/effect/error-catalogue'
import { createFileRoute } from '@tanstack/solid-router'
import {
  activeRuntimeNodeSigningKey,
  findRuntimeNodeChallenge,
  recordRuntimeNodeProof,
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
import { parseRuntimeNodeProofBody } from '../../../../../../../../server/runtime-node-request'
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
        const parsed = parseRuntimeNodeProofBody(yield* readJsonBodyEffect(request))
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

        // The node proves liveness with the signing key it actually registered, not
        // with a key it presents on the spot.
        const signing = yield* Effect.promise(() =>
          activeRuntimeNodeSigningKey(database, workspaceId, runtimeNodeId).catch(
            absentUnlessTemporary
          )
        )
        if (!signing) return yield* Effect.fail(new WorkspaceRouteUnavailable())

        const verified = yield* Effect.promise(() =>
          verifyRuntimeNodeProof({
            challengeId: parsed.challengeId,
            nonce: challenge.nonce,
            publicKey: signing.publicKey,
            purpose: 'proof',
            runtimeNodeId,
            signature: parsed.signature,
            workspaceId,
          })
        )
        if (!verified) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())

        return yield* workspaceRouteCommandStep(resolution, async () => {
          const proof = await recordRuntimeNodeProof(database, {
            challengeId: parsed.challengeId,
            runtimeNodeId,
            workspaceId,
          })
          return workspaceJsonResponse({ proof }, resolution, request, {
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
  '/api/v1/workspaces/$workspaceId/runtime-nodes/$runtimeNodeId/proof'
)({
  server: {
    handlers: {
      POST: ({ request, params }) => post(request, params.workspaceId, params.runtimeNodeId),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
