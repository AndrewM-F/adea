import { routeFailureResponse } from '../../../../../../server/effect/error-catalogue'
import { createFileRoute } from '@tanstack/solid-router'
import type { ApiContentRefResponse } from '@adea-ai/api-client'
import { createContentRef } from '@adea-ai/db'
import { Effect } from 'effect'

import {
  contentRefErrorResponse,
  parseContentRefCreateInput,
} from '../../../../../../server/content-ref-request'
import { provideRequestDatabase } from '../../../../../../server/database'
import { RequestDatabase } from '../../../../../../server/effect/database'
import { handleDesktopWorkspacePreflight } from '../../../../../../server/desktop-workspace'
import { runWriteRequest, runPromiseRequest } from '../../../../../../server/effect/boundary'
import {
  admitWorkspaceRoute,
  type WorkspaceRouteFailure,
  WorkspaceRouteInvalidRequest,
  workspaceRouteCommandStep,
} from '../../../../../../server/effect/workspace-route'
import { workspaceJsonResponse } from '../../../../../../server/workspace-response'
import { readJsonRequest } from '../../../../../../server/bounded-request-body'

type Context = { params: { workspaceId: string } }

function post(request: Request, { params }: Context) {
  return runWriteRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const database = yield* RequestDatabase
        const { workspaceId } = yield* Effect.promise(async () => params)
        const resolution = yield* admitWorkspaceRoute(request, 'workspace.update', workspaceId)
        const input = yield* Effect.tryPromise({
          try: async () => parseContentRefCreateInput(await readJsonRequest(request)),
          catch: () => new WorkspaceRouteInvalidRequest(),
        })
        if (!input) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
        const db = yield* database.client
        return yield* workspaceRouteCommandStep(resolution, async () => {
          const payload: ApiContentRefResponse = {
            contentRef: await createContentRef(db, workspaceId, resolution.principal, input),
          }
          return workspaceJsonResponse(payload, resolution, request, { status: 201 })
        })
      })
    ),
    { request, mapping: contentRefRouteMapping(request) }
  )
}

function contentRefRouteMapping(request: Request) {
  return (error: WorkspaceRouteFailure): Response =>
    routeFailureResponse(error, request, (cause, resolution) =>
      contentRefErrorResponse(cause, resolution, request)
    )
}

export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/content-refs')({
  server: {
    handlers: {
      POST: ({ request, params }) => runPromiseRequest(request, () => post(request, { params })),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
