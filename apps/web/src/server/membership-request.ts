import { requestDatabaseClient } from './effect/database'
import { RequestAuthority } from './effect/request-authority'
import 'server-only'

import type { AgentHqDatabase, WorkspaceMembershipRecord } from '@adea-ai/db'
import type { UserPrincipalRef } from '@adea-ai/types'
import { Effect } from 'effect'

import type { DesktopSessionRead } from './desktop-auth'
import { sharingErrorResponse } from './sharing-request'
import { type WorkspacePrincipalResolution } from './workspace-principal'
import { settledStep } from './effect/boundary'
import {
  routeFailureResponse,
  type WorkspaceRouteFailure,
  WorkspaceRouteCommandFailed,
  WorkspaceRouteGuardRefused,
  WorkspaceRouteUnauthenticated,
  WorkspaceRouteUnavailable,
} from './effect/error-catalogue'

/** The one HTTP mapping of the membership routes: the shared catalogue, with the sharing store table. */
export function membershipRouteMapping(request: Request) {
  return (error: WorkspaceRouteFailure): Response =>
    routeFailureResponse(error, request, sharingErrorResponse)
}

/**
 * The checks the membership routes make, in the order they always made them: the desktop origin
 * guard, then the principal, then the workspace permission.
 */
export const admitMembershipRoute = (
  request: Request,
  permission: 'membership.read' | 'membership.manage',
  workspaceId: string,
  options: Readonly<{
    /**
     * Reads the principal's membership for the permission check, when the route reads it together
     * with its own data in one statement (adea#292). The check decides from what it returns exactly
     * as it would from its own read; a failed read is a defect, as the check's own read is.
     */
    readMembership?: (
      principal: UserPrincipalRef,
      database: AgentHqDatabase
    ) => Promise<WorkspaceMembershipRecord | null>
    /**
     * The route's own desktop session lookup, for a route that reads its data in the same statement
     * as the session (adea#292). The principal is still resolved, and the allowlist still applied,
     * by the authority; only the store read is the route's.
     */
    desktopSessionRead?: DesktopSessionRead
  }> = {}
) =>
  Effect.gen(function* () {
    const authority = yield* RequestAuthority
    const rejected = authority.guardDesktop(request)
    if (rejected) return yield* Effect.fail(new WorkspaceRouteGuardRefused({ response: rejected }))
    const database = yield* requestDatabaseClient
    const { desktopSessionRead } = options
    const resolution = yield* settledStep(() =>
      authority.resolvePrincipal(request, {
        database,
        ...(desktopSessionRead ? { desktopSessionRead } : {}),
      })
    )
    if (!resolution) return yield* Effect.fail(new WorkspaceRouteUnauthenticated())
    const { readMembership } = options
    const membership = readMembership
      ? yield* Effect.promise(() => readMembership(resolution.principal, database))
      : undefined
    const decision = yield* Effect.promise(() =>
      authority.authorize(resolution.principal, permission, workspaceId, {
        database,
        ...(membership === undefined ? {} : { membership }),
      })
    )
    if (!decision.allowed) return yield* Effect.fail(new WorkspaceRouteUnavailable())
    return resolution
  })

/** One store step (or the success response) whose failure the sharing error table answers. */
export const membershipCommandStep = <A>(
  resolution: WorkspacePrincipalResolution,
  run: () => A | Promise<A>
) =>
  Effect.tryPromise({
    try: async () => await run(),
    catch: (cause) => new WorkspaceRouteCommandFailed({ cause, resolution }),
  })
