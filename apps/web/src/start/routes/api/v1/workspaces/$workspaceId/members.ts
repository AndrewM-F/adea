import { createFileRoute } from '@tanstack/solid-router'
import type { ApiWorkspaceMembersResponse } from '@adea-ai/api-client'
import { listWorkspaceMembersForUser } from '@adea-ai/db'
import { Effect } from 'effect'

import { provideRequestDatabase } from '../../../../../../server/database'
import { RequestDatabase } from '../../../../../../server/effect/database'
import { handleDesktopWorkspacePreflight } from '../../../../../../server/desktop-workspace'
import { runRequest } from '../../../../../../server/effect/boundary'
import {
  admitMembershipRoute,
  membershipCommandStep,
  membershipRouteMapping,
} from '../../../../../../server/membership-request'
import { withRequestScope } from '../../../../../../server/request-scope'
import {
  workspaceInvalidRequestResponse,
  workspaceJsonResponse,
} from '../../../../../../server/workspace-response'

/** Workspace members, for the Share dialog's picker. Display names and roles only. */
function get(request: Request, workspaceId: string) {
  return runRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const database = yield* RequestDatabase
        const resolution = yield* admitMembershipRoute(request, 'membership.read', workspaceId)
        const db = yield* database.client
        return yield* membershipCommandStep(resolution, async () => {
          const payload: ApiWorkspaceMembersResponse = {
            members: await listWorkspaceMembersForUser(db, workspaceId, resolution.principal),
          }
          return workspaceJsonResponse(payload, resolution, request, {
            headers: { 'cache-control': 'private, no-store' },
          })
        })
      })
    ),
    { request, mapping: membershipRouteMapping(request) }
  )
}

export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/members')({
  server: {
    handlers: {
      GET: ({ request, params }) =>
        params?.workspaceId
          ? withRequestScope(() => get(request, params.workspaceId))
          : workspaceInvalidRequestResponse(request),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
