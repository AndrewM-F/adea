import { createFileRoute } from '@tanstack/solid-router'
import { searchWorkspaceForUser } from '@adea-ai/db'
import { Effect } from 'effect'

import { provideRequestDatabase } from '../../../../../../server/database'
import { RequestDatabase } from '../../../../../../server/effect/database'
import { handleDesktopWorkspacePreflight } from '../../../../../../server/desktop-workspace'
import { runRequest, runPromiseRequest } from '../../../../../../server/effect/boundary'
import { readStateRouteMapping } from '../../../../../../server/read-state-request'
import { admitWorkspaceRoute } from '../../../../../../server/effect/workspace-route'
import {
  type CommandFailureTable,
  type WorkspaceRouteFailure,
  WorkspaceRouteCommandFailed,
  WorkspaceRouteInvalidRequest,
} from '../../../../../../server/effect/error-catalogue'
import {
  workspaceInvalidRequestResponse,
  workspaceJsonResponse,
  workspaceUnavailableResponse,
} from '../../../../../../server/workspace-response'

type Context = { params: { workspaceId: string } }

/**
 * The search store or the success response threw. Search answers that without the session headers
 * (the principal's cookie is not set on the error), so it has its own table: a message ending in
 * `unavailable` is 404, anything else 400.
 */
const searchErrorResponse: CommandFailureTable = (cause, _resolution, request) => {
  const message = cause instanceof Error ? cause.message : ''
  if (message.endsWith('unavailable')) return workspaceUnavailableResponse(request)
  return workspaceInvalidRequestResponse(request)
}

const searchRouteMapping =
  (request: Request) =>
  (error: WorkspaceRouteFailure): Response => {
    // Only the search store step has its own table; every other failure is the read-state table's.
    if (error instanceof WorkspaceRouteCommandFailed)
      return searchErrorResponse(error.cause, error.resolution, request)
    return readStateRouteMapping(request)(error)
  }

function get(request: Request, { params }: Context) {
  return runRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const database = yield* RequestDatabase
        const { workspaceId } = yield* Effect.promise(async () => params)
        const resolution = yield* admitWorkspaceRoute(request, 'workspace.read', workspaceId)
        const parameters = new URL(request.url).searchParams
        const query = parameters.get('q') ?? ''
        const limit = parameters.has('limit') ? Number(parameters.get('limit')) : undefined
        const offset = parameters.has('offset') ? Number(parameters.get('offset')) : undefined
        if (
          (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 50)) ||
          (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0 || offset > 5_000))
        )
          return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
        const db = yield* database.client
        return yield* Effect.tryPromise({
          try: async () =>
            workspaceJsonResponse(
              await searchWorkspaceForUser(db, workspaceId, resolution.principal, query, {
                ...(limit !== undefined ? { limit } : {}),
                ...(offset !== undefined ? { offset } : {}),
              }),
              resolution,
              request,
              { headers: { 'cache-control': 'private, no-store' } }
            ),
          catch: (cause) => new WorkspaceRouteCommandFailed({ cause, resolution }),
        })
      })
    ),
    { request, mapping: searchRouteMapping(request) }
  )
}

export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/search')({
  server: {
    handlers: {
      GET: ({ request, params }) => runPromiseRequest(request, () => get(request, { params })),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
