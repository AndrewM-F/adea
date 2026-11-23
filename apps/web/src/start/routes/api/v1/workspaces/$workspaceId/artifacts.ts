import { routeFailureResponse } from '../../../../../../server/effect/error-catalogue'
import { createFileRoute } from '@tanstack/solid-router'
import type { ApiArtifactResponse } from '@adea-ai/api-client'
import { createArtifact, listArtifactsForUser } from '@adea-ai/db'
import { Effect } from 'effect'

import {
  artifactErrorResponse,
  parseArtifactCreateInput,
} from '../../../../../../server/artifact-request'
import { provideRequestDatabase } from '../../../../../../server/database'
import { RequestDatabase } from '../../../../../../server/effect/database'
import { handleDesktopWorkspacePreflight } from '../../../../../../server/desktop-workspace'
import {
  runRequest,
  runWriteRequest,
  runPromiseRequest,
} from '../../../../../../server/effect/boundary'
import {
  admitWorkspaceRoute,
  type WorkspaceRouteFailure,
  WorkspaceRouteInvalidRequest,
  workspaceRouteCommandStep,
} from '../../../../../../server/effect/workspace-route'
import { workspaceJsonResponse } from '../../../../../../server/workspace-response'
import { readJsonRequest } from '../../../../../../server/bounded-request-body'

type Context = { params: { workspaceId: string } }

function get(request: Request, { params }: Context) {
  return runRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const database = yield* RequestDatabase
        const { workspaceId } = yield* Effect.promise(async () => params)
        const resolution = yield* admitWorkspaceRoute(request, 'workspace.read', workspaceId)
        const includeDeleted = new URL(request.url).searchParams.get('includeDeleted') === 'true'
        const db = yield* database.client
        return yield* workspaceRouteCommandStep(resolution, async () =>
          workspaceJsonResponse(
            await listArtifactsForUser(db, workspaceId, resolution.principal, {
              includeDeleted,
            }),
            resolution,
            request,
            { headers: { 'cache-control': 'private, no-store' } }
          )
        )
      })
    ),
    { request, mapping: artifactRouteMapping(request) }
  )
}

function post(request: Request, { params }: Context) {
  return runWriteRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const database = yield* RequestDatabase
        const { workspaceId } = yield* Effect.promise(async () => params)
        const resolution = yield* admitWorkspaceRoute(request, 'workspace.update', workspaceId)
        const input = yield* Effect.tryPromise({
          try: async () => parseArtifactCreateInput(await readJsonRequest(request)),
          catch: () => new WorkspaceRouteInvalidRequest(),
        })
        if (!input) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
        const db = yield* database.client
        return yield* workspaceRouteCommandStep(resolution, async () => {
          const payload: ApiArtifactResponse = {
            artifact: await createArtifact(db, workspaceId, resolution.principal, input),
          }
          return workspaceJsonResponse(payload, resolution, request, { status: 201 })
        })
      })
    ),
    { request, mapping: artifactRouteMapping(request) }
  )
}

function artifactRouteMapping(request: Request) {
  return (error: WorkspaceRouteFailure): Response =>
    routeFailureResponse(error, request, (cause, resolution) =>
      artifactErrorResponse(cause, resolution, request)
    )
}

export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/artifacts')({
  server: {
    handlers: {
      GET: ({ request, params }) => runPromiseRequest(request, () => get(request, { params })),
      POST: ({ request, params }) => runPromiseRequest(request, () => post(request, { params })),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
