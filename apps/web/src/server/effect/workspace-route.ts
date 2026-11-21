import 'server-only'

import { Data, Effect } from 'effect'

import { guardDesktopWorkspaceRequest } from '../desktop-workspace'
import { authorizeWorkspace } from '../workspace-authorization'
import {
  resolveWorkspacePrincipal,
  type WorkspacePrincipalResolution,
} from '../workspace-principal'
import {
  workspaceInvalidRequestResponse,
  workspaceUnavailableResponse,
} from '../workspace-response'
import { settledStep } from './boundary'

/**
 * The shared checks of the workspace routes that answer through the Effect request boundary
 * (adea#286): the desktop origin guard, the principal, the workspace permission, and the
 * command steps whose failures the family's own error table answers. Each route composes these in
 * the order its Promise handler always checked them.
 */

/** The desktop origin guard refused the request; the guard's own response is the answer. */
export class WorkspaceRouteGuardRefused extends Data.TaggedError('WorkspaceRouteGuardRefused')<{
  readonly response: Response
}> {}
/** The request is not from a signed-in principal: 401. */
export class WorkspaceRouteUnauthenticated extends Data.TaggedError(
  'WorkspaceRouteUnauthenticated'
)<{}> {}
/** The workspace is unavailable to the caller, or a path id is not valid: 404. */
export class WorkspaceRouteUnavailable extends Data.TaggedError('WorkspaceRouteUnavailable')<{}> {}
/** The body or its fields are invalid: 400 invalid_request, nothing written. */
export class WorkspaceRouteInvalidRequest extends Data.TaggedError(
  'WorkspaceRouteInvalidRequest'
)<{}> {}
/**
 * A store call or the success response threw. The family's own table answers it whatever the
 * error is, so every store step is wrapped in {@link workspaceRouteCommandStep}.
 */
class WorkspaceRouteCommandFailed extends Data.TaggedError('WorkspaceRouteCommandFailed')<{
  readonly cause: unknown
  readonly resolution: WorkspacePrincipalResolution
}> {}

export type WorkspaceRouteFailure =
  | WorkspaceRouteGuardRefused
  | WorkspaceRouteUnauthenticated
  | WorkspaceRouteUnavailable
  | WorkspaceRouteInvalidRequest
  | WorkspaceRouteCommandFailed

/**
 * The one HTTP mapping of the shared failures. `commandFailed` answers a
 * {@link WorkspaceRouteCommandFailed} with the family's own error table.
 */
export function workspaceRouteResponse(
  error: WorkspaceRouteFailure,
  request: Request,
  commandFailed: (cause: unknown, resolution: WorkspacePrincipalResolution) => Response
): Response {
  // oxlint-disable-next-line no-underscore-dangle -- Data.TaggedError's own discriminant
  switch (error._tag) {
    case 'WorkspaceRouteGuardRefused':
      return error.response
    case 'WorkspaceRouteUnauthenticated':
      return workspaceUnavailableResponse(request, 401)
    case 'WorkspaceRouteUnavailable':
      return workspaceUnavailableResponse(request)
    case 'WorkspaceRouteInvalidRequest':
      return workspaceInvalidRequestResponse(request)
    case 'WorkspaceRouteCommandFailed':
      return commandFailed(error.cause, error.resolution)
  }
}

export const guardWorkspaceRoute = (request: Request) =>
  Effect.suspend(() => {
    const rejected = guardDesktopWorkspaceRequest(request)
    return rejected
      ? Effect.fail(new WorkspaceRouteGuardRefused({ response: rejected }))
      : Effect.void
  })

export const resolveWorkspaceRoutePrincipal = (request: Request) =>
  Effect.gen(function* () {
    const resolution = yield* settledStep(() => resolveWorkspacePrincipal(request))
    if (!resolution) return yield* Effect.fail(new WorkspaceRouteUnauthenticated())
    return resolution
  })

/** Fails unless the path id is valid and the principal holds the permission on the workspace. */
export const authorizeWorkspaceRoute = (
  resolution: WorkspacePrincipalResolution,
  permission: 'workspace.read' | 'workspace.update' | 'runtime.invoke',
  workspaceId: string,
  pathIsValid = true
) =>
  Effect.gen(function* () {
    if (!pathIsValid) return yield* Effect.fail(new WorkspaceRouteUnavailable())
    const decision = yield* Effect.promise(() =>
      authorizeWorkspace(resolution.principal, permission, workspaceId)
    )
    if (!decision.allowed) return yield* Effect.fail(new WorkspaceRouteUnavailable())
  })

/**
 * The guard, then the path id (where the route checks one), then the principal, then the
 * workspace permission: the order every one of these routes always checked them in.
 */
export const admitWorkspaceRoute = (
  request: Request,
  permission: 'workspace.read' | 'workspace.update' | 'runtime.invoke',
  workspaceId: string,
  pathIsValid = true
) =>
  Effect.gen(function* () {
    yield* guardWorkspaceRoute(request)
    if (!pathIsValid) return yield* Effect.fail(new WorkspaceRouteUnavailable())
    const resolution = yield* resolveWorkspaceRoutePrincipal(request)
    yield* authorizeWorkspaceRoute(resolution, permission, workspaceId)
    return resolution
  })

/** One store step (or the success response) whose failure the family's error table answers. */
export const workspaceRouteCommandStep = <A>(
  resolution: WorkspacePrincipalResolution,
  run: () => A | Promise<A>
) =>
  Effect.tryPromise({
    try: async () => await run(),
    catch: (cause) => new WorkspaceRouteCommandFailed({ cause, resolution }),
  })
