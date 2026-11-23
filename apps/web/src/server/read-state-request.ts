import { requestDatabaseClient } from './effect/database'
import { RequestAuthority } from './effect/request-authority'
import 'server-only'

import { Effect } from 'effect'

import { type WorkspacePrincipalResolution } from './workspace-principal'
import { workspaceJsonResponse, workspaceUnavailableResponse } from './workspace-response'
import { settledStep } from './effect/boundary'
import {
  routeFailureResponse,
  type WorkspaceRouteFailure,
  WorkspaceRouteCommandFailed,
  WorkspaceRouteGuardRefused,
  WorkspaceRouteUnauthenticated,
  WorkspaceRouteUnavailable,
} from './effect/error-catalogue'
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

/** The one HTTP mapping of every read-state route: the shared catalogue, with the read-state store table. */
export function readStateRouteMapping(request: Request) {
  return (error: WorkspaceRouteFailure): Response =>
    routeFailureResponse(error, request, readStateErrorResponse)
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
    const authority = yield* RequestAuthority
    const rejected = authority.guardDesktop(request)
    if (rejected) return yield* Effect.fail(new WorkspaceRouteGuardRefused({ response: rejected }))
    if (!pathIsValid) return yield* Effect.fail(new WorkspaceRouteUnavailable())
    const database = yield* requestDatabaseClient
    const resolution = yield* settledStep(() => authority.resolvePrincipal(request, { database }))
    if (!resolution) return yield* Effect.fail(new WorkspaceRouteUnauthenticated())
    const decision = yield* Effect.promise(() =>
      authority.authorize(resolution.principal, permission, workspaceId, { database })
    )
    if (!decision.allowed) return yield* Effect.fail(new WorkspaceRouteUnavailable())
    return resolution
  })

/** One store step (or the success response) whose failure the read-state error table answers. */
export const readStateCommandStep = <A>(
  resolution: WorkspacePrincipalResolution,
  run: () => A | Promise<A>
) =>
  Effect.tryPromise({
    try: async () => await run(),
    catch: (cause) => new WorkspaceRouteCommandFailed({ cause, resolution }),
  })
