import { routeFailureResponse } from '../../../../../../../../server/effect/error-catalogue'
import { createFileRoute } from '@tanstack/solid-router'
import { forgetRuntimeNode } from '@adea-ai/db'
import { Effect } from 'effect'

import { provideRequestDatabase } from '../../../../../../../../server/database'
import { RequestDatabase } from '../../../../../../../../server/effect/database'
import { runWriteRequest, settledStep } from '../../../../../../../../server/effect/boundary'
import {
  admitWorkspaceRoute,
  workspaceRouteCommandEffect,
} from '../../../../../../../../server/effect/workspace-route'
import { handleDesktopWorkspacePreflight } from '../../../../../../../../server/desktop-workspace'
import { workspaceJsonResponse } from '../../../../../../../../server/workspace-response'
import {
  endRevokedMachineRelayEffect,
  runtimeNodeRefusalResponse,
} from '../../../../../../../../server/runtime-node-route'

/**
 * Forgets one machine path: it leaves Your machines. A path that is still paired is revoked in the
 * same step, with the same audit event and the same end of its relay socket as Revoke, so a
 * forgotten path never keeps working out of sight. Who may revoke a machine may forget it.
 */
function post(request: Request, workspaceId: string, runtimeNodeId: string) {
  return runWriteRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const resolution = yield* admitWorkspaceRoute(request, 'runtime.invoke', workspaceId)
        const requestDatabase = yield* RequestDatabase
        const database = yield* requestDatabase.client
        return yield* workspaceRouteCommandEffect(
          resolution,
          Effect.gen(function* () {
            const forgotten = yield* settledStep(() =>
              forgetRuntimeNode(database, {
                actorUserId: resolution.principal.userId,
                runtimeNodeId,
                workspaceId,
              })
            )
            if (forgotten.revoked) {
              yield* endRevokedMachineRelayEffect(database, {
                workspaceId,
                runtimeNodeRefId: forgotten.node.controlPlaneRuntimeNodeRefId,
              })
            }
            return workspaceJsonResponse(
              { node: forgotten.node, revoked: forgotten.revoked },
              resolution,
              request,
              { headers: { 'cache-control': 'private, no-store' } }
            )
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
  '/api/v1/workspaces/$workspaceId/runtime-nodes/$runtimeNodeId/forget'
)({
  server: {
    handlers: {
      POST: ({ request, params }) => post(request, params.workspaceId, params.runtimeNodeId),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
