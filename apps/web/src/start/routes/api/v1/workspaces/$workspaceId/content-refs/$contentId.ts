import { routeFailureResponse } from '../../../../../../../server/effect/error-catalogue'
import { createFileRoute } from '@tanstack/solid-router'
import type { ApiContentRefResponse } from '@adea-ai/api-client'
import { getContentRefForUser, updateContentRef } from '@adea-ai/db'
import { Effect } from 'effect'

import {
  contentRefErrorResponse,
  isContentRefUuid,
  parseContentRefUpdateInput,
} from '../../../../../../../server/content-ref-request'
import { provideRequestDatabase } from '../../../../../../../server/database'
import { RequestDatabase } from '../../../../../../../server/effect/database'
import { handleDesktopWorkspacePreflight } from '../../../../../../../server/desktop-workspace'
import {
  runRequest,
  runWriteRequest,
  runPromiseRequest,
} from '../../../../../../../server/effect/boundary'
import {
  admitWorkspaceRoute,
  type WorkspaceRouteFailure,
  WorkspaceRouteInvalidRequest,
  WorkspaceRouteUnavailable,
  workspaceRouteCommandStep,
} from '../../../../../../../server/effect/workspace-route'
import { workspaceJsonResponse } from '../../../../../../../server/workspace-response'
import { readJsonRequest } from '../../../../../../../server/bounded-request-body'

type Context = { params: { contentId: string; workspaceId: string } }

function get(request: Request, { params }: Context) {
  return runRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const database = yield* RequestDatabase
        const { contentId, workspaceId } = yield* Effect.promise(async () => params)
        const resolution = yield* admitWorkspaceRoute(
          request,
          'workspace.read',
          workspaceId,
          isContentRefUuid(contentId)
        )
        // The lookup was never inside the route's try: a throw here stays a defect.
        const contentRef = yield* database.use((db) =>
          getContentRefForUser(db, workspaceId, contentId, resolution.principal)
        )
        if (!contentRef) return yield* Effect.fail(new WorkspaceRouteUnavailable())
        const payload: ApiContentRefResponse = { contentRef }
        return workspaceJsonResponse(payload, resolution, request, {
          headers: { 'cache-control': 'private, no-store' },
        })
      })
    ),
    { request, mapping: contentRefRouteMapping(request) }
  )
}

function patch(request: Request, { params }: Context) {
  return runWriteRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const database = yield* RequestDatabase
        const { contentId, workspaceId } = yield* Effect.promise(async () => params)
        const resolution = yield* admitWorkspaceRoute(
          request,
          'workspace.update',
          workspaceId,
          isContentRefUuid(contentId)
        )
        const input = yield* Effect.tryPromise({
          try: async () => parseContentRefUpdateInput(await readJsonRequest(request)),
          catch: () => new WorkspaceRouteInvalidRequest(),
        })
        if (!input) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
        const db = yield* database.client
        return yield* workspaceRouteCommandStep(resolution, async () => {
          const payload: ApiContentRefResponse = {
            contentRef: await updateContentRef(
              db,
              workspaceId,
              contentId,
              resolution.principal,
              input
            ),
          }
          return workspaceJsonResponse(payload, resolution, request)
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

export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/content-refs/$contentId')({
  server: {
    handlers: {
      GET: ({ request, params }) => runPromiseRequest(request, () => get(request, { params })),
      PATCH: ({ request, params }) => runPromiseRequest(request, () => patch(request, { params })),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
