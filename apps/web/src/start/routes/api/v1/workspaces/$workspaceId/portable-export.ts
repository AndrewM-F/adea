import { RequestAuthority } from '../../../../../../server/effect/request-authority'
import { routeFailureResponse } from '../../../../../../server/effect/error-catalogue'
import {
  WorkspaceRouteGuardRefused,
  WorkspaceRouteUnauthenticated,
} from '../../../../../../server/effect/error-catalogue'
import { createFileRoute } from '@tanstack/solid-router'
import { Effect } from 'effect'

import { provideRequestDatabase } from '../../../../../../server/database'
import { RequestDatabase } from '../../../../../../server/effect/database'
import {
  desktopTrustedOrigins,
  handleDesktopWorkspacePreflight,
  rejectUntrustedDesktopWorkspaceRequest,
} from '../../../../../../server/desktop-workspace'
import {
  runRequest,
  settledStep,
  runPromiseRequest,
} from '../../../../../../server/effect/boundary'
import { portableExportEffect } from '../../../../../../server/portable-workspace-request'

type Context = { params: { workspaceId: string } | Promise<{ workspaceId: string }> }

/**
 * The requester's portable export of one workspace (M18.02.2, #1226). Authority
 * is the current membership, checked at export start and rechecked under READ
 * COMMITTED before message pages and after the final read.
 */
function get(request: Request, { params }: Context) {
  const trustedOrigins = desktopTrustedOrigins()
  return runRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const authority = yield* RequestAuthority
        const database = yield* RequestDatabase
        const rejected = rejectUntrustedDesktopWorkspaceRequest(request, trustedOrigins)
        if (rejected) return yield* new WorkspaceRouteGuardRefused({ response: rejected })
        const { workspaceId } = yield* Effect.promise(async () => await params)
        const db = yield* database.client
        const resolution = yield* settledStep(() =>
          authority.resolvePrincipal(request, { database: db })
        )
        if (!resolution) return yield* new WorkspaceRouteUnauthenticated()
        return yield* portableExportEffect(request, db, resolution, workspaceId)
      })
    ),
    { request, mapping: (failure) => routeFailureResponse(failure, request) }
  )
}

export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/portable-export')({
  server: {
    handlers: {
      GET: ({ request, params }) => runPromiseRequest(request, () => get(request, { params })),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
