import { createFileRoute } from '@tanstack/solid-router'
import type { ApiWorkspaceInvitationResponse } from '@adea-ai/api-client'
import { revokeWorkspaceInvitation } from '@adea-ai/db'
import { Effect } from 'effect'

import { provideRequestDatabase } from '../../../../../../../../server/database'
import { RequestDatabase } from '../../../../../../../../server/effect/database'
import { handleDesktopWorkspacePreflight } from '../../../../../../../../server/desktop-workspace'
import { runWriteRequest } from '../../../../../../../../server/effect/boundary'
import {
  admitMembershipRoute,
  membershipCommandStep,
  MembershipUnavailable,
  membershipRouteMapping,
} from '../../../../../../../../server/membership-request'
import { withRequestScope } from '../../../../../../../../server/request-scope'
import { isUuid } from '../../../../../../../../server/sharing-request'
import {
  workspaceInvalidRequestResponse,
  workspaceJsonResponse,
} from '../../../../../../../../server/workspace-response'

function post(request: Request, workspaceId: string, invitationId: string) {
  return runWriteRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const database = yield* RequestDatabase
        const resolution = yield* admitMembershipRoute(request, 'membership.manage', workspaceId)
        if (!isUuid(invitationId)) return yield* Effect.fail(new MembershipUnavailable())
        const db = yield* database.client
        return yield* membershipCommandStep(resolution, async () => {
          const payload: ApiWorkspaceInvitationResponse = {
            invitation: await revokeWorkspaceInvitation(
              db,
              workspaceId,
              invitationId,
              resolution.principal
            ),
          }
          return workspaceJsonResponse(payload, resolution, request)
        })
      })
    ),
    { request, mapping: membershipRouteMapping(request) }
  )
}

export const Route = createFileRoute(
  '/api/v1/workspaces/$workspaceId/invitations/$invitationId/revoke'
)({
  server: {
    handlers: {
      POST: ({ request, params }) =>
        params?.workspaceId && params.invitationId
          ? withRequestScope(() => post(request, params.workspaceId, params.invitationId))
          : workspaceInvalidRequestResponse(request),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
