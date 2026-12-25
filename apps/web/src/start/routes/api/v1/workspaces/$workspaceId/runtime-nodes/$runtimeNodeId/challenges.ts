import { routeFailureResponse } from '../../../../../../../../server/effect/error-catalogue'
import { createFileRoute } from '@tanstack/solid-router'
import { createRuntimeNodeChallenge, readRuntimeNode } from '@adea-ai/db'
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
import { workspaceJsonResponse } from '../../../../../../../../server/workspace-response'
import {
  readJsonBodyEffect,
  runtimeNodeRefusalResponse,
} from '../../../../../../../../server/runtime-node-route'

/** One-time nonce the node signs; random, bounded, and single-use by storage. */
function challengeNonce(): string {
  return crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', '')
}

function post(request: Request, workspaceId: string, runtimeNodeId: string) {
  return runWriteRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const resolution = yield* admitWorkspaceRoute(request, 'runtime.invoke', workspaceId)
        const body = (yield* readJsonBodyEffect(request)) as Record<string, unknown> | undefined
        const purpose = body?.purpose
        if (purpose !== 'rotate' && purpose !== 'proof')
          return yield* Effect.fail(new WorkspaceRouteInvalidRequest())

        const requestDatabase = yield* RequestDatabase
        const database = yield* requestDatabase.client
        const node = yield* Effect.promise(() =>
          readRuntimeNode(database, workspaceId, runtimeNodeId).catch(absentUnlessTemporary)
        )
        if (!node || node.pairingState === 'revoked')
          return yield* Effect.fail(new WorkspaceRouteUnavailable())

        return yield* workspaceRouteCommandStep(resolution, async () => {
          const challenge = await createRuntimeNodeChallenge(database, {
            createdByUserId: resolution.principal.userId,
            kind: node.kind,
            nonce: challengeNonce(),
            purpose,
            runtimeNodeId: node.id,
            workspaceId,
          })
          return workspaceJsonResponse({ challenge, node: null }, resolution, request, {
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
  '/api/v1/workspaces/$workspaceId/runtime-nodes/$runtimeNodeId/challenges'
)({
  server: {
    handlers: {
      POST: ({ request, params }) => post(request, params.workspaceId, params.runtimeNodeId),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
