import { createFileRoute } from '@tanstack/solid-router'
import { revokeRuntimeNode } from '@adea-ai/db'
import { Effect } from 'effect'

import { applicationDatabase } from '../../../../../../../../server/database'
import { runWriteRequest } from '../../../../../../../../server/effect/boundary'
import {
  admitWorkspaceRoute,
  workspaceRouteCommandStep,
  workspaceRouteResponse,
  WorkspaceRouteInvalidRequest,
} from '../../../../../../../../server/effect/workspace-route'
import { withRequestScope } from '../../../../../../../../server/request-scope'
import { handleDesktopWorkspacePreflight } from '../../../../../../../../server/desktop-workspace'
import { parseRuntimeNodeRevocation } from '../../../../../../../../server/runtime-node-request'
import { workspaceJsonResponse } from '../../../../../../../../server/workspace-response'
import {
  readJsonBody,
  runtimeNodeRefusalResponse,
} from '../../../../../../../../server/runtime-node-route'

function post(request: Request, workspaceId: string, runtimeNodeId: string) {
  return runWriteRequest(
    Effect.gen(function* () {
      const resolution = yield* admitWorkspaceRoute(request, 'runtime.invoke', workspaceId)
      const parsed = parseRuntimeNodeRevocation(yield* Effect.promise(() => readJsonBody(request)))
      if (!parsed) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())

      return yield* workspaceRouteCommandStep(resolution, async () => {
        const node = await revokeRuntimeNode(applicationDatabase(), {
          actorUserId: resolution.principal.userId,
          reason: parsed.reason,
          runtimeNodeId,
          workspaceId,
        })
        return workspaceJsonResponse({ node }, resolution, request, {
          headers: { 'cache-control': 'private, no-store' },
        })
      })
    }),
    {
      request,
      mapping: (error) =>
        workspaceRouteResponse(error, request, (cause) =>
          runtimeNodeRefusalResponse(request, cause)
        ),
    }
  )
}

export const Route = createFileRoute(
  '/api/v1/workspaces/$workspaceId/runtime-nodes/$runtimeNodeId/revoke'
)({
  server: {
    handlers: {
      POST: ({ request, params }) =>
        withRequestScope(() => post(request, params.workspaceId, params.runtimeNodeId)),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
