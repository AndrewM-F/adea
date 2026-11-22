import { createFileRoute } from '@tanstack/solid-router'
import { withRequestScope } from '../../../../../../server/request-scope'
import type { ApiReadStateResponse } from '@adea-ai/api-client'
import { listReadStateForUser, markAllChannelsRead } from '@adea-ai/db'
import { Effect } from 'effect'

import { provideRequestDatabase } from '../../../../../../server/database'
import { RequestDatabase } from '../../../../../../server/effect/database'
import { handleDesktopWorkspacePreflight } from '../../../../../../server/desktop-workspace'
import { runRequest, runWriteRequest } from '../../../../../../server/effect/boundary'
import {
  admitReadStateRoute,
  ReadStateInvalidRequest,
  readStateCommandStep,
  readStateRouteMapping,
} from '../../../../../../server/read-state-request'
import { workspaceJsonResponse } from '../../../../../../server/workspace-response'
import { readJsonRequest } from '../../../../../../server/bounded-request-body'

type Context = { params: { workspaceId: string } }

function get(request: Request, { params }: Context) {
  return runRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const database = yield* RequestDatabase
        const { workspaceId } = yield* Effect.promise(async () => params)
        const resolution = yield* admitReadStateRoute(request, 'workspace.read', workspaceId)
        const db = yield* database.client
        return yield* readStateCommandStep(resolution, async () => {
          const payload: ApiReadStateResponse = {
            readState: await listReadStateForUser(db, workspaceId, resolution.principal),
          }
          return workspaceJsonResponse(payload, resolution, request, {
            headers: { 'cache-control': 'private, no-store' },
          })
        })
      })
    ),
    { request, mapping: readStateRouteMapping(request) }
  )
}

function post(request: Request, { params }: Context) {
  return runWriteRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const database = yield* RequestDatabase
        const { workspaceId } = yield* Effect.promise(async () => params)
        const resolution = yield* admitReadStateRoute(request, 'workspace.update', workspaceId)
        const body = yield* Effect.tryPromise({
          try: () => readJsonRequest(request),
          catch: () => new ReadStateInvalidRequest(),
        })
        if (
          !body ||
          typeof body !== 'object' ||
          Array.isArray(body) ||
          Object.keys(body).length !== 1 ||
          (body as Record<string, unknown>).action !== 'read_all'
        )
          return yield* Effect.fail(new ReadStateInvalidRequest())
        const db = yield* database.client
        return yield* readStateCommandStep(resolution, async () => {
          const payload: ApiReadStateResponse = {
            readState: await markAllChannelsRead(db, workspaceId, resolution.principal),
          }
          return workspaceJsonResponse(payload, resolution, request)
        })
      })
    ),
    { request, mapping: readStateRouteMapping(request) }
  )
}

export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/read-state')({
  server: {
    handlers: {
      GET: ({ request, params }) => withRequestScope(() => get(request, { params })),
      POST: ({ request, params }) => withRequestScope(() => post(request, { params })),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
