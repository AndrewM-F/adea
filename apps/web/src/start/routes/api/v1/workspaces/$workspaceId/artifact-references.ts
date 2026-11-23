import { routeFailureResponse } from '../../../../../../server/effect/error-catalogue'
import { createFileRoute } from '@tanstack/solid-router'
import { Effect } from 'effect'

import {
  publishArtifactReferenceResponse,
  retrieveArtifactReferenceResponse,
} from '../../../../../../server/artifact-reference-request'
import { provideRequestDatabase } from '../../../../../../server/database'
import { RequestDatabase } from '../../../../../../server/effect/database'
import { handleDesktopWorkspacePreflight } from '../../../../../../server/desktop-workspace'
import {
  runRequest,
  runWriteRequest,
  runPromiseRequest,
} from '../../../../../../server/effect/boundary'
import {
  guardWorkspaceRoute,
  resolveWorkspaceRoutePrincipal,
  type WorkspaceRouteFailure,
} from '../../../../../../server/effect/workspace-route'
import { authorizeWorkspace } from '../../../../../../server/workspace-authorization'

type Context = { params: { workspaceId: string } }

// The reference responders answer their own refusals and keep their store reads outside any try,
// so only the guard and the principal are mapped here.
function referenceRouteMapping(request: Request) {
  return (error: WorkspaceRouteFailure): Response =>
    routeFailureResponse(error, request, (cause) => {
      throw cause
    })
}

function get(request: Request, { params }: Context) {
  return runRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const database = yield* RequestDatabase
        const { workspaceId } = yield* Effect.promise(async () => params)
        yield* guardWorkspaceRoute(request)
        const resolution = yield* resolveWorkspaceRoutePrincipal(request)
        return yield* database.use((db) =>
          retrieveArtifactReferenceResponse(
            request,
            db,
            resolution,
            workspaceId,
            authorizeWorkspace
          )
        )
      })
    ),
    { request, mapping: referenceRouteMapping(request) }
  )
}

function post(request: Request, { params }: Context) {
  return runWriteRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const database = yield* RequestDatabase
        const { workspaceId } = yield* Effect.promise(async () => params)
        yield* guardWorkspaceRoute(request)
        const resolution = yield* resolveWorkspaceRoutePrincipal(request)
        return yield* database.use((db) =>
          publishArtifactReferenceResponse(request, db, resolution, workspaceId, authorizeWorkspace)
        )
      })
    ),
    { request, mapping: referenceRouteMapping(request) }
  )
}

export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/artifact-references')({
  server: {
    handlers: {
      GET: ({ request, params }) => runPromiseRequest(request, () => get(request, { params })),
      POST: ({ request, params }) => runPromiseRequest(request, () => post(request, { params })),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
