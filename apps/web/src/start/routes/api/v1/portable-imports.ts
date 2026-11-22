import { createFileRoute } from '@tanstack/solid-router'
import { Effect } from 'effect'

import { provideRequestDatabase } from '../../../../server/database'
import { RequestDatabase } from '../../../../server/effect/database'
import {
  desktopTrustedOrigins,
  handleDesktopWorkspacePreflight,
  rejectUntrustedDesktopWorkspaceRequest,
} from '../../../../server/desktop-workspace'
import { runWriteRequest, settledStep } from '../../../../server/effect/boundary'
import {
  PortableGuardRejected,
  PortableUnauthenticated,
  portableFailureResponse,
  portableImportEffect,
} from '../../../../server/portable-workspace-request'
import { withRequestScope } from '../../../../server/request-scope'
import { authorizeWorkspace } from '../../../../server/workspace-authorization'
import { resolveWorkspacePrincipal } from '../../../../server/workspace-principal'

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
        const rejected = rejectUntrustedDesktopWorkspaceRequest(request, trustedOrigins)
        if (rejected) return yield* new PortableGuardRejected({ response: rejected })
        const resolution = yield* settledStep(() => resolveWorkspacePrincipal(request))
        if (!resolution) return yield* new PortableUnauthenticated()
        const database = yield* RequestDatabase
        const db = yield* database.client
        return yield* portableImportEffect(
          request,
          db,
          resolution,
          async (principal) =>
            (await authorizeWorkspace(principal, 'workspace.create', null)).allowed
        )
      })
    ),
    { request, mapping: (failure) => portableFailureResponse(request, failure) }
  )
}

export const Route = createFileRoute('/api/v1/portable-imports')({
  server: {
    handlers: {
      POST: ({ request }) => withRequestScope(() => post(request)),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
