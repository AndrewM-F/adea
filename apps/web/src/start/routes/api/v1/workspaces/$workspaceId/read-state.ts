import { createFileRoute } from '@tanstack/solid-router'
import type { ApiReadStateResponse } from '@adea-ai/api-client'
import { listReadStateForUser, markAllChannelsRead } from '@adea-ai/db'
import { Effect } from 'effect'

import { provideRequestDatabase } from '../../../../../../server/database'
import { RequestDatabase } from '../../../../../../server/effect/database'
import { handleDesktopWorkspacePreflight } from '../../../../../../server/desktop-workspace'
import {
  runRequest,
  runWriteRequest,
  runPromiseRequest,
} from '../../../../../../server/effect/boundary'
import {
  admitReadStateRoute,
  readStateCommandStep,
  readStateRouteMapping,
} from '../../../../../../server/read-state-request'
import { workspaceJsonResponse } from '../../../../../../server/workspace-response'
import { readJsonRequest } from '../../../../../../server/bounded-request-body'
import { WorkspaceRouteInvalidRequest } from '../../../../../../server/effect/error-catalogue'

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
          catch: () => new WorkspaceRouteInvalidRequest(),
        })
        if (
          !body ||
          typeof body !== 'object' ||
          Array.isArray(body) ||
          Object.keys(body).length !== 1 ||
          (body as Record<string, unknown>).action !== 'read_all'
        )
          return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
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
      GET: ({ request, params }) => runPromiseRequest(request, () => get(request, { params })),
      POST: ({ request, params }) => runPromiseRequest(request, () => post(request, { params })),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
