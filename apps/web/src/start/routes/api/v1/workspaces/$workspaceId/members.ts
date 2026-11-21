import { createFileRoute } from '@tanstack/solid-router'
import type { ApiWorkspaceMembersResponse } from '@adea-ai/api-client'
import { listWorkspaceMembersForUser } from '@adea-ai/db'
import { Effect } from 'effect'

import { applicationDatabase } from '../../../../../../server/database'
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
    Effect.gen(function* () {
      const resolution = yield* admitMembershipRoute(request, 'membership.read', workspaceId)
      return yield* membershipCommandStep(resolution, async () => {
        const payload: ApiWorkspaceMembersResponse = {
          members: await listWorkspaceMembersForUser(
            applicationDatabase(),
            workspaceId,
            resolution.principal
          ),
        }
        return workspaceJsonResponse(payload, resolution, request, {
          headers: { 'cache-control': 'private, no-store' },
        })
      })
    }),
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
