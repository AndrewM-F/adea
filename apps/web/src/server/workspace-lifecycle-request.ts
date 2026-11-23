import { requestDatabaseClient } from './effect/database'
import { RuntimeConfig, type RuntimeEnvironment } from './effect/runtime-config'
import type { AgentHqDatabase } from '@adea-ai/db'
import { RequestAuthority } from './effect/request-authority'
import {
  type CommandFailureTable,
  routeFailureResponse,
  type WorkspaceRouteFailure,
} from './effect/error-catalogue'
import 'server-only'

import { Effect } from 'effect'

import {
  guardWorkspaceRoute,
  WorkspaceRouteInvalidRequest,
  WorkspaceRouteUnauthenticated,
  WorkspaceRouteUnavailable,
} from './effect/workspace-route'
import type { WorkspacePrincipalResolution } from './workspace-principal'
import { settledStep } from './effect/boundary'

/**
 * The shared steps of the workspace lifecycle routes (adea#286): the guard, the principal, the
 * workspace permission, and the JSON refusals the family answers. Each route composes them in the
 * order its Promise handler always checked them. Store and operation calls stay Promise code,
 * wrapped with `Effect.promise` (a rejection stays a defect) or `Effect.tryPromise` where the
 * handler caught the failure.
 */

/**
 * The one HTTP mapping of the lifecycle routes: the shared catalogue. `commandFailed` answers a
 * {@link WorkspaceRouteCommandFailed} with the route's own table.
 */
export function lifecycleMapping(request: Request, commandFailed: CommandFailureTable) {
  return (error: WorkspaceRouteFailure): Response =>
    routeFailureResponse(error, request, commandFailed)
}

/** The desktop origin guard, as the lifecycle routes name it. */
export const guardLifecycleRoute = guardWorkspaceRoute

/**
 * The signed-in principal, or `401`. A resolution that throws is a defect, as it always was. The
 * handler's own resolver is passed in by the Promise handlers that take one.
 */
export type PrincipalPorts = Readonly<{
  database: AgentHqDatabase
  environment: RuntimeEnvironment
}>

export const principalFrom = (
  resolve: (ports: PrincipalPorts) => Promise<WorkspacePrincipalResolution | null>
) =>
  Effect.gen(function* () {
    const database = yield* requestDatabaseClient
    const { environment } = yield* RuntimeConfig
    const resolution = yield* settledStep(() => resolve({ database, environment }))
    if (!resolution) return yield* Effect.fail(new WorkspaceRouteUnauthenticated())
    return resolution
  })

export const resolveLifecyclePrincipal = (
  request: Request,
  options?: Readonly<{ createTemporary?: boolean }>
) =>
  Effect.gen(function* () {
    const authority = yield* RequestAuthority
    return yield* principalFrom((ports) =>
      authority.resolvePrincipal(request, { ...options, ...ports })
    )
  })

/** The workspace permission, or `404`. */
export const authorizeLifecycle = (
  resolution: WorkspacePrincipalResolution,
  permission: 'workspace.create' | 'workspace.read' | 'workspace.update',
  workspaceId: string | null
) =>
  Effect.gen(function* () {
    const authority = yield* RequestAuthority
    const database = yield* requestDatabaseClient
    const decision = yield* Effect.promise(() =>
      authority.authorize(resolution.principal, permission, workspaceId, { database })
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
