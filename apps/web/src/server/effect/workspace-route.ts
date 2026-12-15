import 'server-only'

import { resolveDesktopSessionWithMembershipAndScope } from '@adea-ai/db'
import { parseWorkspaceId } from '@adea-ai/types'
import { Cause, Effect } from 'effect'

import type { DesktopSessionRead } from '../desktop-auth'
import { desktopSessionCompanion } from '../desktop-session-companion'
import { isUuidV1ToV8 } from '../uuid-input'
import type { WorkspaceMembership } from '../workspace-authorization'
import type { WorkspacePrincipalResolution } from '../workspace-principal'
import { effectFailure } from './promise-boundary'
import { requestDatabaseClient } from './database'
import {
  RequestAuthority,
  requestAuthorizationEffect,
  requestPrincipalEffect,
} from './request-authority'
import {
  type CommandFailureTable,
  routeFailureResponse,
  WorkspaceRouteCommandFailed,
  type WorkspaceRouteFailure,
  WorkspaceRouteGuardRefused,
  WorkspaceRouteUnauthenticated,
  WorkspaceRouteUnavailable,
} from './error-catalogue'

/**
 * The shared checks of the workspace routes that answer through the Effect request boundary
 * (adea#286): the desktop origin guard, the principal, the workspace permission, and the command
 * steps whose failures the family's own error table answers. Each route composes these in the
 * order its Promise handler always checked them. The tags and their HTTP answers live in
 * `error-catalogue.ts`; the names below are re-exported so each route keeps one import path.
 */

export {
  type WorkspaceRouteFailure,
  WorkspaceRouteGuardRefused,
  WorkspaceRouteInvalidRequest,
  WorkspaceRouteUnauthenticated,
  WorkspaceRouteUnavailable,
} from './error-catalogue'

/** The one HTTP mapping of the shared failures; `commandFailed` answers the family's store errors. */
export const workspaceRouteResponse = (
  error: WorkspaceRouteFailure,
  request: Request,
  commandFailed: CommandFailureTable
): Response => routeFailureResponse(error, request, commandFailed)

export const guardWorkspaceRoute = (request: Request) =>
  Effect.gen(function* () {
    const authority = yield* RequestAuthority
    const rejected = authority.guardDesktop(request)
    if (rejected) return yield* Effect.fail(new WorkspaceRouteGuardRefused({ response: rejected }))
  })

export const resolveWorkspaceRoutePrincipal = (
  request: Request,
  desktopSessionRead?: DesktopSessionRead
) =>
  Effect.gen(function* () {
    const authority = yield* RequestAuthority
    const database = yield* requestDatabaseClient
    const resolution = yield* requestPrincipalEffect(authority, request, {
      database,
      ...(desktopSessionRead ? { desktopSessionRead } : {}),
    })
    if (!resolution) return yield* Effect.fail(new WorkspaceRouteUnauthenticated())
    return resolution
  })

/** Fails unless the path id is valid and the principal holds the permission on the workspace. */
export const authorizeWorkspaceRoute = (
  resolution: WorkspacePrincipalResolution,
  permission: 'workspace.read' | 'workspace.update' | 'runtime.invoke',
  workspaceId: string,
  pathIsValid = true,
  /** The membership this request already read for the principal and workspace (adea#324). */
  membership?: WorkspaceMembership
) =>
  Effect.gen(function* () {
    const authority = yield* RequestAuthority
    const database = yield* requestDatabaseClient
    if (!pathIsValid) return yield* Effect.fail(new WorkspaceRouteUnavailable())
    // The route edge: a path id becomes a WorkspaceId here, before any authority check. An empty
    // id is no workspace, so it is the same unavailable answer a denied id gets.
    if (workspaceId.length === 0) return yield* Effect.fail(new WorkspaceRouteUnavailable())
    const decision = yield* requestAuthorizationEffect(
      authority,
      resolution.principal,
      permission,
      parseWorkspaceId(workspaceId),
      {
        database,
        ...(membership !== undefined ? { membership } : {}),
      }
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
    // A desktop session is read in the same statement as the caller's membership of the workspace
    // (adea#292, adea#324): one round trip fewer on every desktop request to these routes, which run
    // close to the Workers Free CPU limit. A cookie session, or a path id that is not a UUID, reads
    // the membership separately exactly as before.
    const companion = isUuidV1ToV8(workspaceId)
      ? desktopSessionCompanion((db, lookup) =>
          resolveDesktopSessionWithMembershipAndScope(db, lookup, workspaceId)
        )
      : undefined
    const resolution = yield* resolveWorkspaceRoutePrincipal(request, companion?.desktopSessionRead)
    yield* authorizeWorkspaceRoute(
      resolution,
      permission,
      workspaceId,
      true,
      companion?.for(resolution.principal)?.membership
    )
    return resolution
  })

/**
 * A path id past the workspace becomes its branded id at admission, after the workspace permission.
 * The branded parsers refuse only an empty string, so that is all this refuses: the same unavailable
 * answer a denied id gets. Any other string reaches the store as it always did.
 */
export const admitPathId = <A>(parse: (value: string) => A, value: string) =>
  Effect.try({ try: () => parse(value), catch: () => new WorkspaceRouteUnavailable() })

/** One store step (or the success response) whose failure the family's error table answers. */
export const workspaceRouteCommandStep = <A>(
  resolution: WorkspacePrincipalResolution,
  run: () => A | Promise<A>
) =>
  Effect.tryPromise({
    try: async () => await run(),
    catch: (cause) => new WorkspaceRouteCommandFailed({ cause, resolution }),
  })

/** Native owned commands use the same failure mapping without starting a nested Promise runtime. */
export const workspaceRouteCommandEffect = <A, R>(
  resolution: WorkspacePrincipalResolution,
  program: Effect.Effect<A, never, R>
) =>
  program.pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterrupts(cause)
        ? Effect.failCause(cause)
        : Effect.fail(new WorkspaceRouteCommandFailed({ cause: effectFailure(cause), resolution }))
    )
  )
