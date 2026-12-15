import { routeFailureResponse } from '../../../../../../../../server/effect/error-catalogue'
import { createFileRoute } from '@tanstack/solid-router'
import { revokeRuntimeNode } from '@adea-ai/db'
import { Effect } from 'effect'

import { provideRequestDatabase } from '../../../../../../../../server/database'
import { RequestDatabase } from '../../../../../../../../server/effect/database'
import { runWriteRequest, settledStep } from '../../../../../../../../server/effect/boundary'
import {
  admitWorkspaceRoute,
  workspaceRouteCommandEffect,
  WorkspaceRouteInvalidRequest,
} from '../../../../../../../../server/effect/workspace-route'
import { handleDesktopWorkspacePreflight } from '../../../../../../../../server/desktop-workspace'
import { parseRuntimeNodeRevocation } from '../../../../../../../../server/runtime-node-request'
import { workspaceJsonResponse } from '../../../../../../../../server/workspace-response'
import {
  endRevokedMachineRelayEffect,
  readJsonBodyEffect,
  runtimeNodeRefusalResponse,
} from '../../../../../../../../server/runtime-node-route'

function post(request: Request, workspaceId: string, runtimeNodeId: string) {
  return runWriteRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const resolution = yield* admitWorkspaceRoute(request, 'runtime.invoke', workspaceId)
        const parsed = parseRuntimeNodeRevocation(yield* readJsonBodyEffect(request))
        if (!parsed) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())

        const requestDatabase = yield* RequestDatabase
        const database = yield* requestDatabase.client
        return yield* workspaceRouteCommandEffect(
          resolution,
          Effect.gen(function* () {
            const node = yield* settledStep(() =>
              revokeRuntimeNode(database, {
                actorUserId: resolution.principal.userId,
                reason: parsed.reason,
                runtimeNodeId,
                workspaceId,
              })
            )
            yield* endRevokedMachineRelayEffect(database, {
              workspaceId,
              runtimeNodeRefId: node.controlPlaneRuntimeNodeRefId,
            })
            return workspaceJsonResponse({ node }, resolution, request, {
              headers: { 'cache-control': 'private, no-store' },
            })
          })
        )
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
  '/api/v1/workspaces/$workspaceId/runtime-nodes/$runtimeNodeId/revoke'
)({
  server: {
    handlers: {
      POST: ({ request, params }) => post(request, params.workspaceId, params.runtimeNodeId),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
