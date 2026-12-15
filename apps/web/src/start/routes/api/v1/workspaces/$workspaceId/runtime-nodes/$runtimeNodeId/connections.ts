import { routeFailureResponse } from '../../../../../../../../server/effect/error-catalogue'
import { createFileRoute } from '@tanstack/solid-router'
import { readRuntimeNode, RuntimeNodeError } from '@adea-ai/db'
import { Clock, Effect } from 'effect'

import { parseListQuery } from '../../../../../../../../server/control-plane-admin-request'
import { ControlPlaneClient } from '../../../../../../../../server/effect/control-plane-port'
import { provideControlPlaneScope } from '../../../../../../../../server/control-plane-scope'
import { ControlPlaneScope } from '../../../../../../../../server/effect/control-plane-port'
import { runRequest } from '../../../../../../../../server/effect/boundary'
import {
  admitWorkspaceRoute,
  workspaceRouteCommandEffect,
  WorkspaceRouteInvalidRequest,
  WorkspaceRouteUnavailable,
} from '../../../../../../../../server/effect/workspace-route'
import { provideRequestDatabase } from '../../../../../../../../server/database'
import { RequestDatabase } from '../../../../../../../../server/effect/database'
import { RuntimeConfig } from '../../../../../../../../server/effect/runtime-config'
import { handleDesktopWorkspacePreflight } from '../../../../../../../../server/desktop-workspace'
import {
  workspaceJsonResponse,
  workspaceUnavailableResponse,
} from '../../../../../../../../server/workspace-response'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu

function abortReason(request: Request): unknown {
  return request.signal.reason ?? new DOMException('The operation was aborted', 'AbortError')
}

function get(request: Request, workspaceId: string, runtimeNodeId: string) {
  // A request that was already cancelled starts no work: reject with its abort
  // reason rather than letting the interrupt become an empty 499 answer.
  if (request.signal.aborted) throw abortReason(request)
  return runRequest(
    provideRequestDatabase(
      provideControlPlaneScope(
        Effect.gen(function* () {
          const resolution = yield* admitWorkspaceRoute(request, 'runtime.invoke', workspaceId)
          if (!UUID.test(runtimeNodeId)) return yield* Effect.fail(new WorkspaceRouteUnavailable())
          const input = parseListQuery(request)
          if (!input) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
          const requestDatabase = yield* RequestDatabase
          const database = yield* requestDatabase.client
          const controlPlane = yield* ControlPlaneClient
          const scope = yield* ControlPlaneScope
          const config = yield* RuntimeConfig
          const now = yield* Clock.currentTimeMillis
          return yield* workspaceRouteCommandEffect(
            resolution,
            Effect.gen(function* () {
              const result = yield* controlPlane.listNodeRuntimeConnectionsEffect(
                input,
                controlPlane.adminCorrelation(request, now),
                {
                  environment: config.environment,
                  now: () => now,
                  resolveControlPlaneScope: scope.resolveControlPlaneScope(workspaceId),
                  requestSignal: request.signal,
                  readRegisteredNode: async () => {
                    try {
                      return await readRuntimeNode(database, workspaceId, runtimeNodeId)
                    } catch (error) {
                      if (error instanceof RuntimeNodeError && error.code === 'not_found')
                        return null
                      throw error
                    }
                  },
                }
              )
              return workspaceJsonResponse(result, resolution, request, {
                headers: { 'cache-control': 'private, no-store' },
              })
            })
          )
        })
      )
    ),
    {
      request,
      mapping: (error) =>
        routeFailureResponse(error, request, () => {
          // An aborted request rethrows the abort reason, as the Promise handler did.
          if (request.signal.aborted) throw abortReason(request)
          return workspaceUnavailableResponse(request)
        }),
    }
  )
}

export const Route = createFileRoute(
  '/api/v1/workspaces/$workspaceId/runtime-nodes/$runtimeNodeId/connections'
)({
  server: {
    handlers: {
      GET: ({ request, params }) => get(request, params.workspaceId, params.runtimeNodeId),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
