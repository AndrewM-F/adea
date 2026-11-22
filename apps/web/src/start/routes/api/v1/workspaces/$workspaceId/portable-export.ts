import { createFileRoute } from '@tanstack/solid-router'
import { Effect } from 'effect'

import { provideRequestDatabase } from '../../../../../../server/database'
import { RequestDatabase } from '../../../../../../server/effect/database'
import {
  desktopTrustedOrigins,
  handleDesktopWorkspacePreflight,
  rejectUntrustedDesktopWorkspaceRequest,
} from '../../../../../../server/desktop-workspace'
import { runRequest, settledStep } from '../../../../../../server/effect/boundary'
import {
  PortableGuardRejected,
  PortableUnauthenticated,
  portableExportEffect,
  portableFailureResponse,
} from '../../../../../../server/portable-workspace-request'
import { withRequestScope } from '../../../../../../server/request-scope'
import { resolveWorkspacePrincipal } from '../../../../../../server/workspace-principal'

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
        const database = yield* RequestDatabase
        const rejected = rejectUntrustedDesktopWorkspaceRequest(request, trustedOrigins)
        if (rejected) return yield* new PortableGuardRejected({ response: rejected })
        const { workspaceId } = yield* Effect.promise(async () => await params)
        const resolution = yield* settledStep(() => resolveWorkspacePrincipal(request))
        if (!resolution) return yield* new PortableUnauthenticated()
        const db = yield* database.client
        return yield* portableExportEffect(request, db, resolution, workspaceId)
      })
    ),
    { request, mapping: (failure) => portableFailureResponse(request, failure) }
  )
}

export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/portable-export')({
  server: {
    handlers: {
      GET: ({ request, params }) => withRequestScope(() => get(request, { params })),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
