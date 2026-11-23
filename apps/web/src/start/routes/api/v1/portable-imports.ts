import { RequestAuthority } from '../../../../server/effect/request-authority'
import { routeFailureResponse } from '../../../../server/effect/error-catalogue'
import {
  WorkspaceRouteGuardRefused,
  WorkspaceRouteUnauthenticated,
} from '../../../../server/effect/error-catalogue'
import { createFileRoute } from '@tanstack/solid-router'
import { Effect } from 'effect'

import { provideRequestDatabase } from '../../../../server/database'
import { RequestDatabase } from '../../../../server/effect/database'
import {
  desktopTrustedOrigins,
  handleDesktopWorkspacePreflight,
  rejectUntrustedDesktopWorkspaceRequest,
} from '../../../../server/desktop-workspace'
import { runWriteRequest, settledStep, runPromiseRequest } from '../../../../server/effect/boundary'
import { portableImportEffect } from '../../../../server/portable-workspace-request'

/**
 * Restore a portable bundle as a new workspace owned by the caller (M18.02.2,
 * #1226). Creating a workspace requires the same permission as workspace
 * creation; the bundle itself grants nothing.
 */
function post(request: Request) {
  const trustedOrigins = desktopTrustedOrigins()
  return runWriteRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const authority = yield* RequestAuthority
        const rejected = rejectUntrustedDesktopWorkspaceRequest(request, trustedOrigins)
        if (rejected) return yield* new WorkspaceRouteGuardRefused({ response: rejected })
        const database = yield* RequestDatabase
        const db = yield* database.client
        const resolution = yield* settledStep(() =>
          authority.resolvePrincipal(request, { database: db })
        )
        if (!resolution) return yield* new WorkspaceRouteUnauthenticated()
        return yield* portableImportEffect(
          request,
          db,
          resolution,
          async (principal) =>
            (await authority.authorize(principal, 'workspace.create', null, { database: db }))
              .allowed
        )
      })
    ),
    { request, mapping: (failure) => routeFailureResponse(failure, request) }
  )
}

export const Route = createFileRoute('/api/v1/portable-imports')({
  server: {
    handlers: {
      POST: ({ request }) => runPromiseRequest(request, () => post(request)),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
