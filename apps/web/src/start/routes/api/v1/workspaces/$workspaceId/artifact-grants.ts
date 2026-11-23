import { routeFailureResponse } from '../../../../../../server/effect/error-catalogue'
import { createFileRoute } from '@tanstack/solid-router'
import { registerArtifactReferenceGrant } from '@adea-ai/db'
import { Effect } from 'effect'

import { provideRequestDatabase } from '../../../../../../server/database'
import { RequestDatabase } from '../../../../../../server/effect/database'
import { handleDesktopWorkspacePreflight } from '../../../../../../server/desktop-workspace'
import { runWriteRequest, runPromiseRequest } from '../../../../../../server/effect/boundary'
import {
  authorizeWorkspaceRoute,
  guardWorkspaceRoute,
  resolveWorkspaceRoutePrincipal,
  type WorkspaceRouteFailure,
  WorkspaceRouteInvalidRequest,
  workspaceRouteCommandStep,
} from '../../../../../../server/effect/workspace-route'
import {
  artifactGrantErrorResponse,
  artifactGrantView,
  parseArtifactGrantRegistration,
  readArtifactGrantBody,
} from '../../../../../../server/artifact-grant-request'
import { isUuid } from '../../../../../../server/sharing-request'
import {
  workspaceInvalidRequestResponse,
  workspaceJsonResponse,
} from '../../../../../../server/workspace-response'

/**
 * Issue an artifact-reference grant from the granting workspace. Only owners and
 * admins may issue, which is the role the grant store checks on every path. A
 * replay of an identical live grant returns it unchanged (200). A new grant is
 * created at revision 1 (201). A replay after revocation is refused, never
 * restored: restoring access is the explicit regrant route's job.
 */
function post(request: Request, workspaceId: string) {
  return runWriteRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const database = yield* RequestDatabase
        yield* guardWorkspaceRoute(request)
        const resolution = yield* resolveWorkspaceRoutePrincipal(request)
        yield* authorizeWorkspaceRoute(
          resolution,
          'workspace.update',
          workspaceId,
          isUuid(workspaceId)
        )
        const body = yield* Effect.promise(() => readArtifactGrantBody(request))
        const parsed = body && parseArtifactGrantRegistration(body, { regrant: false })
        if (!parsed) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
        const db = yield* database.client
        return yield* workspaceRouteCommandStep(resolution, async () => {
          const result = await registerArtifactReferenceGrant(
            db,
            workspaceId,
            resolution.principal,
            parsed.input
          )
          return workspaceJsonResponse(
            { grant: artifactGrantView(result.state, workspaceId), outcome: result.outcome },
            resolution,
            request,
            {
              headers: { 'cache-control': 'no-store' },
              status: result.outcome === 'registered' ? 201 : 200,
            }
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

export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/artifact-grants')({
  server: {
    handlers: {
      POST: ({ request, params }) =>
        params?.workspaceId
          ? runPromiseRequest(request, () => post(request, params.workspaceId))
          : workspaceInvalidRequestResponse(request),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
