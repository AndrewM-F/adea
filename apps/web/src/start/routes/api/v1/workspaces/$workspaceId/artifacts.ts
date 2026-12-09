import { routeFailureResponse } from '../../../../../../server/effect/error-catalogue'
import { createFileRoute } from '@tanstack/solid-router'
import type { ApiArtifactResponse } from '@adea-ai/api-client'
import {
  createArtifact,
  decodeArtifactCursor,
  listArtifactsForUser,
  listArtifactsForUserIds,
  listArtifactsForUserPage,
} from '@adea-ai/db'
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
        const url = new URL(request.url)
        const includeDeleted = url.searchParams.get('includeDeleted') === 'true'
        const ids = url.searchParams.get('ids')
        const limit = url.searchParams.get('limit')
        const before = url.searchParams.get('before')
        // Nothing to do with a malformed request but answer it; guessing a page or a set of ids
        // would answer a question the caller did not ask.
        if (limit !== null && !/^\d{1,4}$/.test(limit))
          return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
        if (before !== null && decodeArtifactCursor(before) === undefined)
          return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
        const db = yield* database.client
        return yield* workspaceRouteCommandStep(resolution, async () => {
          // `ids` names what a page did not cover (an attachment older than the last page);
          // `limit`/`before` page the list; neither keeps the unpaged read its callers have.
          const payload =
            ids !== null
              ? {
                  artifacts: await listArtifactsForUserIds(
                    db,
                    workspaceId,
                    resolution.principal,
                    ids.split(',').filter((id) => id.length > 0),
                    { includeDeleted }
                  ),
                }
              : limit !== null || before !== null
                ? await listArtifactsForUserPage(db, workspaceId, resolution.principal, {
                    includeDeleted,
                    ...(limit !== null ? { limit: Number(limit) } : {}),
                    ...(before !== null ? { before } : {}),
                  })
                : await listArtifactsForUser(db, workspaceId, resolution.principal, {
                    includeDeleted,
                  })
          return workspaceJsonResponse(payload, resolution, request, {
            headers: { 'cache-control': 'private, no-store' },
          })
        })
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
