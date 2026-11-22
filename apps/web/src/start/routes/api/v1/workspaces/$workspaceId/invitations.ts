import { createFileRoute } from '@tanstack/solid-router'
import type {
  ApiWorkspaceInvitationCreateResponse,
  ApiWorkspaceInvitationsResponse,
} from '@adea-ai/api-client'
import {
  createWorkspaceInvitation,
  isWorkspaceInvitationRole,
  listWorkspaceInvitationsForUser,
  normalizeInvitationEmail,
} from '@adea-ai/db'
import { Effect } from 'effect'

import { provideRequestDatabase } from '../../../../../../server/database'
import { RequestDatabase } from '../../../../../../server/effect/database'
import { handleDesktopWorkspacePreflight } from '../../../../../../server/desktop-workspace'
import { runRequest, runWriteRequest } from '../../../../../../server/effect/boundary'
import {
  admitMembershipRoute,
  membershipCommandStep,
  MembershipInvalidRequest,
  membershipRouteMapping,
} from '../../../../../../server/membership-request'
import { withRequestScope } from '../../../../../../server/request-scope'
import { invitationAcceptPath } from '../../../../../../server/sharing-request'
import {
  workspaceInvalidRequestResponse,
  workspaceJsonResponse,
} from '../../../../../../server/workspace-response'
import { readJsonRequest } from '../../../../../../server/bounded-request-body'

/**
 * Workspace invitations (ADR 0012). Both verbs need `membership.manage`.
 * Listing never includes tokens; creating returns the plaintext token exactly
 * once. No email is sent: the inviter copies the link.
 */
function get(request: Request, workspaceId: string) {
  return runRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const database = yield* RequestDatabase
        const resolution = yield* admitMembershipRoute(request, 'membership.manage', workspaceId)
        const db = yield* database.client
        return yield* membershipCommandStep(resolution, async () => {
          const payload: ApiWorkspaceInvitationsResponse = {
            invitations: await listWorkspaceInvitationsForUser(
              db,
              workspaceId,
              resolution.principal
            ),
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

function post(request: Request, workspaceId: string) {
  return runWriteRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const database = yield* RequestDatabase
        const resolution = yield* admitMembershipRoute(request, 'membership.manage', workspaceId)
        const body = yield* Effect.tryPromise({
          try: async () => (await readJsonRequest(request)) as Record<string, unknown>,
          catch: () => new MembershipInvalidRequest(),
        })
        if (
          !body ||
          typeof body !== 'object' ||
          Object.keys(body).some((key) => key !== 'email' && key !== 'role')
        )
          return yield* Effect.fail(new MembershipInvalidRequest())
        const email = normalizeInvitationEmail(body.email)
        const role = body.role
        if (!email || !isWorkspaceInvitationRole(role))
          return yield* Effect.fail(new MembershipInvalidRequest())
        const db = yield* database.client
        return yield* membershipCommandStep(resolution, async () => {
          const created = await createWorkspaceInvitation(db, workspaceId, resolution.principal, {
            email,
            role,
          })
          const payload: ApiWorkspaceInvitationCreateResponse = {
            acceptPath: invitationAcceptPath(created.token),
            invitation: created.invitation,
            token: created.token,
          }
          return workspaceJsonResponse(payload, resolution, request, {
            headers: { 'cache-control': 'no-store' },
            status: 201,
          })
        })
      })
    ),
    { request, mapping: membershipRouteMapping(request) }
  )
}

export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/invitations')({
  server: {
    handlers: {
      GET: ({ request, params }) =>
        params?.workspaceId
          ? withRequestScope(() => get(request, params.workspaceId))
          : workspaceInvalidRequestResponse(request),
      POST: ({ request, params }) =>
        params?.workspaceId
          ? withRequestScope(() => post(request, params.workspaceId))
          : workspaceInvalidRequestResponse(request),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
