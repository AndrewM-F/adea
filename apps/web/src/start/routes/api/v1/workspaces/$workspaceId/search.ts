import { createFileRoute } from '@tanstack/solid-router'
import { withRequestScope } from '../../../../../../server/request-scope'
import { searchWorkspaceForUser } from '@adea-ai/db'
import { Data, Effect } from 'effect'

import { provideRequestDatabase } from '../../../../../../server/database'
import { RequestDatabase } from '../../../../../../server/effect/database'
import { handleDesktopWorkspacePreflight } from '../../../../../../server/desktop-workspace'
import { runRequest } from '../../../../../../server/effect/boundary'
import {
  admitReadStateRoute,
  ReadStateInvalidRequest,
  type ReadStateRouteError,
  readStateRouteMapping,
} from '../../../../../../server/read-state-request'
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
class SearchCommandFailed extends Data.TaggedError('SearchCommandFailed')<{
  readonly cause: unknown
}> {}

function searchRouteMapping(request: Request) {
  const fromReadState = readStateRouteMapping(request)
  return (error: ReadStateRouteError | SearchCommandFailed): Response => {
    // oxlint-disable-next-line no-underscore-dangle -- Data.TaggedError's own discriminant
    if (error._tag !== 'SearchCommandFailed') return fromReadState(error)
    const message = error.cause instanceof Error ? error.cause.message : ''
    if (message.endsWith('unavailable')) return workspaceUnavailableResponse(request)
    return workspaceInvalidRequestResponse(request)
  }
}

function get(request: Request, { params }: Context) {
  return runRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const database = yield* RequestDatabase
        const { workspaceId } = yield* Effect.promise(async () => params)
        const resolution = yield* admitReadStateRoute(request, 'workspace.read', workspaceId)
        const parameters = new URL(request.url).searchParams
        const query = parameters.get('q') ?? ''
        const limit = parameters.has('limit') ? Number(parameters.get('limit')) : undefined
        const offset = parameters.has('offset') ? Number(parameters.get('offset')) : undefined
        if (
          (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 50)) ||
          (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0 || offset > 5_000))
        )
          return yield* Effect.fail(new ReadStateInvalidRequest())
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
          catch: (cause) => new SearchCommandFailed({ cause }),
        })
      })
    ),
    { request, mapping: searchRouteMapping(request) }
  )
}

export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/search')({
  server: {
    handlers: {
      GET: ({ request, params }) => withRequestScope(() => get(request, { params })),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
