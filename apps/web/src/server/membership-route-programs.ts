import type { WorkspaceRouteFailure } from './effect/workspace-route'
import type { RequestAuthority } from './effect/request-authority'
import { WorkspaceRouteInvalidRequest, WorkspaceRouteUnavailable } from './effect/error-catalogue'
import type {
  ApiWorkspaceInvitationCreateResponse,
  ApiWorkspaceInvitationsResponse,
  ApiWorkspaceInvitationResponse,
  ApiWorkspaceMembersResponse,
} from '@adea-ai/api-client'
import {
  createWorkspaceInvitation,
  isWorkspaceInvitationRole,
  listWorkspaceInvitationsForUser,
  normalizeInvitationEmail,
  revokeWorkspaceInvitation,
  readWorkspaceRosterForMember,
  resolveDesktopSessionWithRoster,
  type WorkspaceRosterRead,
} from '@adea-ai/db'
import { Effect } from 'effect'
import { provideRequestDatabase } from './database'
import { RequestDatabase } from './effect/database'
import { desktopSessionCompanion } from './desktop-session-companion'
import { admitMembershipRoute, membershipCommandStep } from './membership-request'
import { invitationAcceptPath, isUuid } from './sharing-request'
import { workspaceJsonResponse } from './workspace-response'
import { readJsonRequest } from './bounded-request-body'

export function invitationListProgram(
  request: Request,
  workspaceId: string
): Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority> {
  return provideRequestDatabase(
    Effect.gen(function* () {
      const database = yield* RequestDatabase
      const resolution = yield* admitMembershipRoute(request, 'membership.manage', workspaceId)
      const db = yield* database.client
      return yield* membershipCommandStep(resolution, async () => {
        const payload: ApiWorkspaceInvitationsResponse = {
          invitations: await listWorkspaceInvitationsForUser(db, workspaceId, resolution.principal),
        }
        return workspaceJsonResponse(payload, resolution, request, {
          headers: { 'cache-control': 'private, no-store' },
        })
      })
    })
  )
}

export function invitationCreateProgram(
  request: Request,
  workspaceId: string
): Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority> {
  return provideRequestDatabase(
    Effect.gen(function* () {
      const database = yield* RequestDatabase
      const resolution = yield* admitMembershipRoute(request, 'membership.manage', workspaceId)
      const body = yield* Effect.tryPromise({
        try: async () => (await readJsonRequest(request)) as Record<string, unknown>,
        catch: () => new WorkspaceRouteInvalidRequest(),
      })
      if (
        !body ||
        typeof body !== 'object' ||
        Object.keys(body).some((key) => key !== 'email' && key !== 'role')
      )
        return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
      const email = normalizeInvitationEmail(body.email)
      const role = body.role
      if (!email || !isWorkspaceInvitationRole(role))
        return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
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
  )
}

export function invitationRevokeProgram(
  request: Request,
  workspaceId: string,
  invitationId: string
): Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority> {
  return provideRequestDatabase(
    Effect.gen(function* () {
      const database = yield* RequestDatabase
      const resolution = yield* admitMembershipRoute(request, 'membership.manage', workspaceId)
      if (!isUuid(invitationId)) return yield* Effect.fail(new WorkspaceRouteUnavailable())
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
  )
}

export function memberListProgram(
  request: Request,
  workspaceId: string
): Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority> {
  return provideRequestDatabase(
    Effect.gen(function* () {
      // One statement reads the roster and the asking principal's membership, which the
      // `membership.read` check decides from before any member is returned (adea#292). It used to
      // be a membership read for the check, then the roster.
      //
      // A desktop session is resolved in that same statement too, under the same condition as its
      // own lookup. Only for a well-formed workspace id: a malformed one keeps failing in the route's
      // read, as before, and never in the session lookup.
      const read: { roster?: WorkspaceRosterRead } = {}
      const companion = isUuid(workspaceId)
        ? desktopSessionCompanion((db, lookup) =>
            resolveDesktopSessionWithRoster(db, lookup, workspaceId)
          )
        : null
      const resolution = yield* admitMembershipRoute(request, 'membership.read', workspaceId, {
        readMembership: async (principal, database) => {
          read.roster =
            companion?.for(principal) ??
            (await readWorkspaceRosterForMember(database, workspaceId, principal))
          return read.roster.membership
        },
        ...(companion ? { desktopSessionRead: companion.desktopSessionRead } : {}),
      })
      return yield* membershipCommandStep(resolution, () => {
        // The check allowed only a principal the read found a membership for.
        if (!read.roster?.membership) throw new Error('Workspace unavailable')
        const payload: ApiWorkspaceMembersResponse = { members: read.roster.members }
        return workspaceJsonResponse(payload, resolution, request, {
          headers: { 'cache-control': 'private, no-store' },
        })
      })
    })
  )
}
