import 'server-only'

import { Data, Effect } from 'effect'

import { guardDesktopWorkspaceRequest } from './desktop-workspace'
import { sharingErrorResponse } from './sharing-request'
import { authorizeWorkspace } from './workspace-authorization'
import { resolveWorkspacePrincipal, type WorkspacePrincipalResolution } from './workspace-principal'
import { workspaceInvalidRequestResponse, workspaceUnavailableResponse } from './workspace-response'
import { settledStep } from './effect/boundary'

/** The desktop origin guard refused the request; the guard's own response is the answer. */
export class MembershipGuardRefused extends Data.TaggedError('MembershipGuardRefused')<{
  readonly response: Response
}> {}
/** The request is not from a signed-in principal: 401, as every membership route always answered. */
export class MembershipUnauthenticated extends Data.TaggedError('MembershipUnauthenticated')<{}> {}
/** The workspace is unavailable to the caller, or a path id is not a UUID: 404. */
export class MembershipUnavailable extends Data.TaggedError('MembershipUnavailable')<{}> {}
/** The body or its fields are invalid: 400 invalid_request, nothing written. */
export class MembershipInvalidRequest extends Data.TaggedError('MembershipInvalidRequest')<{}> {}
/**
 * A store call or the success response threw. {@link sharingErrorResponse} answers the messages it
 * knows and rethrows anything else, so every store step is wrapped in {@link membershipCommandStep}.
 */
class MembershipCommandFailed extends Data.TaggedError('MembershipCommandFailed')<{
  readonly cause: unknown
  readonly resolution: WorkspacePrincipalResolution
}> {}

export type MembershipRouteError =
  | MembershipGuardRefused
  | MembershipUnauthenticated
  | MembershipUnavailable
  | MembershipInvalidRequest
  | MembershipCommandFailed

/** The one HTTP mapping of the membership routes. Each case reproduces the response the handler gave. */
export function membershipRouteMapping(request: Request) {
  return (error: MembershipRouteError): Response => {
    // oxlint-disable-next-line no-underscore-dangle -- Data.TaggedError's own discriminant
    switch (error._tag) {
      case 'MembershipGuardRefused':
        return error.response
      case 'MembershipUnauthenticated':
        return workspaceUnavailableResponse(request, 401)
      case 'MembershipUnavailable':
        return workspaceUnavailableResponse(request)
      case 'MembershipInvalidRequest':
        return workspaceInvalidRequestResponse(request)
      case 'MembershipCommandFailed':
        return sharingErrorResponse(error.cause, error.resolution, request)
    }
  }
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
    const rejected = guardDesktopWorkspaceRequest(request)
    if (rejected) return yield* Effect.fail(new MembershipGuardRefused({ response: rejected }))
    const resolution = yield* settledStep(() => resolveWorkspacePrincipal(request))
    if (!resolution) return yield* Effect.fail(new MembershipUnauthenticated())
    const decision = yield* Effect.promise(() =>
      authorizeWorkspace(resolution.principal, permission, workspaceId)
    )
    if (!decision.allowed) return yield* Effect.fail(new MembershipUnavailable())
    return resolution
  })

/** One store step (or the success response) whose failure the sharing error table answers. */
export const membershipCommandStep = <A>(
  resolution: WorkspacePrincipalResolution,
  run: () => A | Promise<A>
) =>
  Effect.tryPromise({
    try: async () => await run(),
    catch: (cause) => new MembershipCommandFailed({ cause, resolution }),
  })
