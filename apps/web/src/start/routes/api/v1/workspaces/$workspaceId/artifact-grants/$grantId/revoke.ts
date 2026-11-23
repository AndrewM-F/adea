import { routeFailureResponse } from '../../../../../../../../server/effect/error-catalogue'
import { createFileRoute } from '@tanstack/solid-router'
import { revokeArtifactReferenceGrant } from '@adea-ai/db'
import { Effect } from 'effect'

import { provideRequestDatabase } from '../../../../../../../../server/database'
import { RequestDatabase } from '../../../../../../../../server/effect/database'
import { handleDesktopWorkspacePreflight } from '../../../../../../../../server/desktop-workspace'
import { runWriteRequest, runPromiseRequest } from '../../../../../../../../server/effect/boundary'
import {
  authorizeWorkspaceRoute,
  guardWorkspaceRoute,
  resolveWorkspaceRoutePrincipal,
  type WorkspaceRouteFailure,
  workspaceRouteCommandStep,
} from '../../../../../../../../server/effect/workspace-route'
import {
  artifactGrantErrorResponse,
  artifactGrantView,
} from '../../../../../../../../server/artifact-grant-request'
import { isUuid } from '../../../../../../../../server/sharing-request'
import {
  workspaceInvalidRequestResponse,
  workspaceJsonResponse,
} from '../../../../../../../../server/workspace-response'

/**
 * Revoke a grant from either bound workspace: the granting workspace withdraws
 * it, or the audience renounces its own access. Any member of a bound workspace
 * may do this, which is the store's rule, so the route asks only for membership.
 * The store refuses a workspace that is not bound to the grant. Revoking twice
 * changes nothing.
 */
function post(request: Request, workspaceId: string, grantId: string) {
  return runWriteRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const database = yield* RequestDatabase
        yield* guardWorkspaceRoute(request)
        const resolution = yield* resolveWorkspaceRoutePrincipal(request)
        yield* authorizeWorkspaceRoute(
          resolution,
          'workspace.read',
          workspaceId,
          isUuid(workspaceId)
        )
        const db = yield* database.client
        return yield* workspaceRouteCommandStep(resolution, async () => {
          const state = await revokeArtifactReferenceGrant(
            db,
            workspaceId,
            resolution.principal,
            grantId
          )
          if (!state)
            return workspaceJsonResponse(
              { code: 'grant_not_registered', message: 'Artifact reference grant not registered' },
              resolution,
              request,
              { status: 404 }
            )
          return workspaceJsonResponse(
            { grant: artifactGrantView(state, workspaceId) },
            resolution,
            request,
            { headers: { 'cache-control': 'no-store' } }
          )
        })
      })
    ),
    { request, mapping: artifactGrantRouteMapping(request) }
  )
}

function artifactGrantRouteMapping(request: Request) {
  return (error: WorkspaceRouteFailure): Response =>
    routeFailureResponse(error, request, (cause, resolution) =>
      artifactGrantErrorResponse(cause, resolution, request)
    )
}

export const Route = createFileRoute(
  '/api/v1/workspaces/$workspaceId/artifact-grants/$grantId/revoke'
)({
  server: {
    handlers: {
      POST: ({ request, params }) =>
        params?.workspaceId && params.grantId
          ? runPromiseRequest(request, () => post(request, params.workspaceId, params.grantId))
          : workspaceInvalidRequestResponse(request),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
