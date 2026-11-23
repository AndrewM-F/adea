import { requestDatabaseClient } from './effect/database'
import { RequestAuthority } from './effect/request-authority'
import 'server-only'

import { Effect } from 'effect'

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
  workspaceId: string
) =>
  Effect.gen(function* () {
    const authority = yield* RequestAuthority
    const rejected = authority.guardDesktop(request)
    if (rejected) return yield* Effect.fail(new WorkspaceRouteGuardRefused({ response: rejected }))
    const database = yield* requestDatabaseClient
    const resolution = yield* settledStep(() => authority.resolvePrincipal(request, { database }))
    if (!resolution) return yield* Effect.fail(new WorkspaceRouteUnauthenticated())
    const decision = yield* Effect.promise(() =>
      authority.authorize(resolution.principal, permission, workspaceId, { database })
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
