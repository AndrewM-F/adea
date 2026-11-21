import 'server-only'

import { Data, Effect } from 'effect'

import { guardDesktopWorkspaceRequest } from './desktop-workspace'
import { authorizeWorkspace } from './workspace-authorization'
import { resolveWorkspacePrincipal, type WorkspacePrincipalResolution } from './workspace-principal'
import {
  workspaceInvalidRequestResponse,
  workspaceJsonResponse,
  workspaceUnavailableResponse,
} from './workspace-response'
import { settledStep } from './effect/boundary'
export { parseReadStateInput } from './read-state-input'

function readStateErrorResponse(
  error: unknown,
  resolution: WorkspacePrincipalResolution,
  request: Request
) {
  const message = error instanceof Error ? error.message : ''
  if (message.endsWith('unavailable')) return workspaceUnavailableResponse(request)
  return workspaceJsonResponse(
    { code: 'invalid_request', message: 'Invalid request' },
    resolution,
    request,
    { status: 400 }
  )
}

/** The desktop origin guard refused the request; the guard's own response is the answer. */
class ReadStateGuardRefused extends Data.TaggedError('ReadStateGuardRefused')<{
  readonly response: Response
}> {}
/** The request is not from a signed-in principal: 401, as every read-state route always answered. */
class ReadStateUnauthenticated extends Data.TaggedError('ReadStateUnauthenticated')<{}> {}
/** The workspace is unavailable to the caller, or the id in the path is not a UUID: 404. */
class ReadStateUnavailable extends Data.TaggedError('ReadStateUnavailable')<{}> {}
/** The body or its fields are invalid: 400 invalid_request, nothing written. */
export class ReadStateInvalidRequest extends Data.TaggedError('ReadStateInvalidRequest')<{}> {}
/**
 * A store call or the success response threw. {@link readStateErrorResponse} answers it whatever
 * the error is (a message ending in `unavailable` is 404, anything else 400), so every store step
 * is wrapped in {@link readStateCommandStep}.
 */
class ReadStateCommandFailed extends Data.TaggedError('ReadStateCommandFailed')<{
  readonly cause: unknown
  readonly resolution: WorkspacePrincipalResolution
}> {}

export type ReadStateRouteError =
  | ReadStateGuardRefused
  | ReadStateUnauthenticated
  | ReadStateUnavailable
  | ReadStateInvalidRequest
  | ReadStateCommandFailed

/** The one HTTP mapping of every read-state route. Each case reproduces the response the handler gave. */
export function readStateRouteMapping(request: Request) {
  return (error: ReadStateRouteError): Response => {
    // oxlint-disable-next-line no-underscore-dangle -- Data.TaggedError's own discriminant
    switch (error._tag) {
      case 'ReadStateGuardRefused':
        return error.response
      case 'ReadStateUnauthenticated':
        return workspaceUnavailableResponse(request, 401)
      case 'ReadStateUnavailable':
        return workspaceUnavailableResponse(request)
      case 'ReadStateInvalidRequest':
        return workspaceInvalidRequestResponse(request)
      case 'ReadStateCommandFailed':
        return readStateErrorResponse(error.cause, error.resolution, request)
    }
  }
}

/**
 * The checks every read-state route makes, in the order it always made them: the desktop origin
 * guard, then the path id (where the route checks one), then the principal, then the workspace
 * permission.
 */
export const admitReadStateRoute = (
  request: Request,
  permission: 'workspace.read' | 'workspace.update',
  workspaceId: string,
  pathIsValid = true
) =>
  Effect.gen(function* () {
    const rejected = guardDesktopWorkspaceRequest(request)
    if (rejected) return yield* Effect.fail(new ReadStateGuardRefused({ response: rejected }))
    if (!pathIsValid) return yield* Effect.fail(new ReadStateUnavailable())
    const resolution = yield* settledStep(() => resolveWorkspacePrincipal(request))
    if (!resolution) return yield* Effect.fail(new ReadStateUnauthenticated())
    const decision = yield* Effect.promise(() =>
      authorizeWorkspace(resolution.principal, permission, workspaceId)
    )
    if (!decision.allowed) return yield* Effect.fail(new ReadStateUnavailable())
    return resolution
  })

/** One store step (or the success response) whose failure the read-state error table answers. */
export const readStateCommandStep = <A>(
  resolution: WorkspacePrincipalResolution,
  run: () => A | Promise<A>
) =>
  Effect.tryPromise({
    try: async () => await run(),
    catch: (cause) => new ReadStateCommandFailed({ cause, resolution }),
  })
