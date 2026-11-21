import 'server-only'

import { Data, Effect } from 'effect'

import {
  guardWorkspaceRoute,
  WorkspaceRouteInvalidRequest,
  WorkspaceRouteUnauthenticated,
  WorkspaceRouteUnavailable,
  type WorkspaceRouteGuardRefused,
} from './effect/workspace-route'
import { authorizeWorkspace } from './workspace-authorization'
import { resolveWorkspacePrincipal, type WorkspacePrincipalResolution } from './workspace-principal'
import {
  workspaceInvalidRequestResponse,
  workspaceJsonResponse,
  workspaceUnavailableResponse,
} from './workspace-response'
import { settledStep } from './effect/boundary'

/**
 * The shared steps of the workspace lifecycle routes (adea#286): the guard, the principal, the
 * workspace permission, and the JSON refusals the family answers. Each route composes them in the
 * order its Promise handler always checked them. Store and operation calls stay Promise code,
 * wrapped with `Effect.promise` (a rejection stays a defect) or `Effect.tryPromise` where the
 * handler caught the failure.
 */

/** A refusal the family answers with a JSON body, carrying the session the response belongs to. */
export class LifecycleRefusal extends Data.TaggedError('LifecycleRefusal')<{
  readonly resolution: WorkspacePrincipalResolution
  readonly status: number
  readonly body: unknown
  readonly headers?: Record<string, string>
}> {}
/** The request is refused with `403` and the unavailable body. */
export class LifecycleForbidden extends Data.TaggedError('LifecycleForbidden')<{}> {}
/** A store step the family's own table answers, with the cause it caught. */
export class LifecycleCommandFailed extends Data.TaggedError('LifecycleCommandFailed')<{
  readonly cause: unknown
  readonly resolution: WorkspacePrincipalResolution
}> {}

export type LifecycleFailure =
  | WorkspaceRouteGuardRefused
  | WorkspaceRouteUnauthenticated
  | WorkspaceRouteUnavailable
  | WorkspaceRouteInvalidRequest
  | LifecycleForbidden
  | LifecycleRefusal
  | LifecycleCommandFailed

/**
 * The one HTTP mapping of the lifecycle routes. `commandFailed` answers a
 * {@link LifecycleCommandFailed} with the route's own table.
 */
export function lifecycleMapping(
  request: Request,
  commandFailed: (cause: unknown, resolution: WorkspacePrincipalResolution) => Response
) {
  return (error: LifecycleFailure): Response => {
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
      case 'LifecycleForbidden':
        return workspaceUnavailableResponse(request, 403)
      case 'LifecycleRefusal':
        return workspaceJsonResponse(error.body, error.resolution, request, {
          status: error.status,
          ...(error.headers ? { headers: error.headers } : {}),
        })
      case 'LifecycleCommandFailed':
        return commandFailed(error.cause, error.resolution)
    }
  }
}

/** The desktop origin guard, as the lifecycle routes name it. */
export const guardLifecycleRoute = guardWorkspaceRoute

/**
 * The signed-in principal, or `401`. A resolution that throws is a defect, as it always was. The
 * handler's own resolver is passed in by the Promise handlers that take one.
 */
export const principalFrom = (resolve: () => Promise<WorkspacePrincipalResolution | null>) =>
  Effect.gen(function* () {
    const resolution = yield* settledStep(resolve)
    if (!resolution) return yield* Effect.fail(new WorkspaceRouteUnauthenticated())
    return resolution
  })

export const resolveLifecyclePrincipal = (
  request: Request,
  options?: Parameters<typeof resolveWorkspacePrincipal>[1]
) => principalFrom(() => resolveWorkspacePrincipal(request, options))

/** The workspace permission, or `404`. */
export const authorizeLifecycle = (
  resolution: WorkspacePrincipalResolution,
  permission: 'workspace.create' | 'workspace.read' | 'workspace.update',
  workspaceId: string | null
) =>
  Effect.gen(function* () {
    const decision = yield* Effect.promise(() =>
      authorizeWorkspace(resolution.principal, permission, workspaceId)
    )
    if (!decision.allowed) return yield* Effect.fail(new WorkspaceRouteUnavailable())
  })

/** A body the route could not read is `400`; the read itself is the only thing caught. */
export const readLifecycleBody = (readJson: () => Promise<unknown>) =>
  Effect.tryPromise({
    try: readJson,
    catch: () => new WorkspaceRouteInvalidRequest(),
  })

const WORKSPACE_ID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

/** Whether a path id is a workspace UUID. Routes that check one answer `400` when it is not. */
export const isWorkspaceUuid = (value: string) => WORKSPACE_ID_PATTERN.test(value)
