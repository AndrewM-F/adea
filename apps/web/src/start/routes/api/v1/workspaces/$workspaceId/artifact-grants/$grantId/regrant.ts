import { routeFailureResponse } from '../../../../../../../../server/effect/error-catalogue'
import { createFileRoute } from '@tanstack/solid-router'
import { regrantArtifactReferenceGrant } from '@adea-ai/db'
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
  WorkspaceRouteInvalidRequest,
  workspaceRouteCommandStep,
} from '../../../../../../../../server/effect/workspace-route'
import {
  artifactGrantErrorResponse,
  artifactGrantView,
  parseArtifactGrantRegistration,
  readArtifactGrantBody,
} from '../../../../../../../../server/artifact-grant-request'
import { isUuid } from '../../../../../../../../server/sharing-request'
import {
  workspaceInvalidRequestResponse,
  workspaceJsonResponse,
} from '../../../../../../../../server/workspace-response'

/**
 * Explicitly restore a revoked grant, or replay a live one, at the caller's
 * expected revision. A stale or wrong expected revision is refused and changes
 * nothing. Success mints the next revision. Only owners and admins of the
 * granting workspace may regrant, and the store re-checks that authority.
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
          'workspace.update',
          workspaceId,
          isUuid(workspaceId)
        )
        const body = yield* Effect.promise(() => readArtifactGrantBody(request))
        const parsed = body && parseArtifactGrantRegistration(body, { regrant: true })
        const expectedRevision = parsed?.expectedRevision
        // The path names the grant, so a body that names another grant is refused.
        if (!parsed || expectedRevision === undefined || parsed.input.grantId !== grantId)
          return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
        const db = yield* database.client
        return yield* workspaceRouteCommandStep(resolution, async () => {
          const result = await regrantArtifactReferenceGrant(
            db,
            workspaceId,
            resolution.principal,
            parsed.input,
            expectedRevision
          )
          return workspaceJsonResponse(
            { grant: artifactGrantView(result.state, workspaceId), outcome: result.outcome },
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
  '/api/v1/workspaces/$workspaceId/artifact-grants/$grantId/regrant'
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
