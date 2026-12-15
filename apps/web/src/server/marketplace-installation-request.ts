import type { AgentHqDatabase } from '@adea-ai/db'
import type { UserPrincipalRef, WorkspacePermission } from '@adea-ai/types'
import { Data, Effect } from 'effect'

import type { ControlPlaneScopeIds } from './control-plane-credential'
import { guardDesktopWorkspaceRequest, withDesktopWorkspaceCors } from './desktop-workspace'
import {
  inboundCorrelation,
  MARKETPLACE_INSTALLATION_ID_PATTERN,
  MarketplaceProxyError,
  proxyMarketplaceInstallationGetEffect,
  proxyMarketplaceUninstallEffect,
  type InboundCorrelation,
  type MarketplaceProxyDependencies,
} from './marketplace-proxy'
import type { WorkspacePrincipalResolution } from './workspace-principal'
import { workspaceJsonResponse, workspaceUnavailableResponse } from './workspace-response'
import { readJsonRequestEffect } from './bounded-request-body'
import { readHttpResponseJsonEffect } from './effect/http-response'
import { provideRequestDatabase } from './database'
import { runRequest, runWriteRequest, settledStep } from './effect/boundary'
import { requestDatabaseOpener } from './effect/database'
import { RuntimeConfig, type RuntimeEnvironment } from './effect/runtime-config'

/**
 * The `/api/marketplace/installations/{get,uninstall}` boundary (ADR 0013).
 *
 * Both are workspace-scoped: the caller names the Adea workspace, is
 * authorized for it, and the proxy reaches only that workspace's mapped
 * Control Plane scope. Reading an installation needs `workspace.read`, as the
 * catalog that lists installations does; uninstalling needs
 * `workspace.update`, exactly as installing does.
 *
 * The route files wire the real principal, authorization and scope lookups;
 * keeping them injectable lets unit tests prove the deny paths without a
 * database.
 */
export type MarketplaceInstallationOperation = 'get' | 'uninstall'

type Proxy = (
  input: Readonly<{ installationId: string; userId: string }>,
  inbound: InboundCorrelation,
  dependencies: MarketplaceProxyDependencies
) => Promise<Response>

/**
 * What the route reads from outside. Each takes the request's own client as an opener, which the
 * program holds through `RequestDatabase`, so none of them opens a connection of its own or falls
 * back to one, and a request refused before it needs the client opens nothing.
 */
export type MarketplaceInstallationRequestDependencies = Readonly<{
  resolvePrincipal: (
    request: Request,
    options: Readonly<{ database: () => AgentHqDatabase; environment: RuntimeEnvironment }>
  ) =>
    | Promise<WorkspacePrincipalResolution | null>
    | Effect.Effect<WorkspacePrincipalResolution | null>
  authorize: (
    principal: UserPrincipalRef,
    permission: WorkspacePermission,
    workspaceId: string,
    options: Readonly<{ database: () => AgentHqDatabase }>
  ) => Promise<Readonly<{ allowed: boolean }>> | Effect.Effect<Readonly<{ allowed: boolean }>>
  scopeResolver: (
    workspaceId: string,
    client: Effect.Effect<AgentHqDatabase>
  ) => () => Promise<ControlPlaneScopeIds | null>
  proxy?: Proxy
}>

const permissions = {
  get: 'workspace.read',
  uninstall: 'workspace.update',
} as const satisfies Record<MarketplaceInstallationOperation, WorkspacePermission>

const proxies = {
  get: proxyMarketplaceInstallationGetEffect,
  uninstall: proxyMarketplaceUninstallEffect,
}

export type MarketplaceInstallationInput = Readonly<{
  installationId: string
  workspaceId: string
}>

/** Strict: exactly the two identifiers, both bounded. */
export function parseMarketplaceInstallationInput(
  value: unknown
): MarketplaceInstallationInput | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const input = value as Record<string, unknown>
  if (Object.keys(input).some((key) => key !== 'installationId' && key !== 'workspaceId'))
    return null
  const { installationId, workspaceId } = input
  if (
    typeof installationId !== 'string' ||
    !MARKETPLACE_INSTALLATION_ID_PATTERN.test(installationId)
  )
    return null
  if (typeof workspaceId !== 'string' || workspaceId.length === 0 || workspaceId.length > 256)
    return null
  return { installationId, workspaceId }
}

export function marketplaceInstallationProgram(
  operation: MarketplaceInstallationOperation,
  request: Request,
  dependencies: MarketplaceInstallationRequestDependencies
): Effect.Effect<Response, InstallationRouteFailure, RuntimeConfig> {
  return provideRequestDatabase(
    Effect.gen(function* () {
      const rejected = guardDesktopWorkspaceRequest(request)
      if (rejected) return yield* Effect.fail(new InstallationRouteRefused({ response: rejected }))
      const database = yield* requestDatabaseOpener
      const { environment } = yield* RuntimeConfig
      const resolution = yield* Effect.suspend(() => {
        const program = dependencies.resolvePrincipal(request, { database, environment })
        return Effect.isEffect(program) ? program : settledStep(() => program)
      })
      if (!resolution) return yield* Effect.fail(new InstallationRouteUnauthenticated())
      const body = yield* readJsonRequestEffect(request).pipe(
        Effect.mapError(() => new InstallationRouteInvalidRequest())
      )
      const input = parseMarketplaceInstallationInput(body)
      if (!input) return yield* Effect.fail(new InstallationRouteInvalidRequest())
      const authorization = yield* Effect.suspend(() => {
        const program = dependencies.authorize(
          resolution.principal,
          permissions[operation],
          input.workspaceId,
          {
            database,
          }
        )
        return Effect.isEffect(program) ? program : settledStep(() => program)
      })
      if (!authorization.allowed) return yield* Effect.fail(new InstallationRouteForbidden())
      return yield* Effect.gen(function* () {
        const proxy = dependencies.proxy
        const execute = proxy
          ? (...args: Parameters<Proxy>) => settledStep(() => proxy(...args))
          : proxies[operation]
        const response = yield* execute(
          { installationId: input.installationId, userId: resolution.principal.userId },
          inboundCorrelation(request),
          {
            resolveControlPlaneScope: dependencies.scopeResolver(
              input.workspaceId,
              Effect.sync(database)
            ),
          }
        )
        return workspaceJsonResponse(
          yield* readHttpResponseJsonEffect(response),
          resolution,
          request,
          {
            headers: { 'cache-control': 'no-store' },
          }
        )
      }).pipe(
        Effect.mapError((cause) => new InstallationRouteProxyFailed({ cause })),
        Effect.catchDefect((cause) => Effect.fail(new InstallationRouteProxyFailed({ cause })))
      )
    })
  )
}

export function handleMarketplaceInstallationRequest(
  operation: MarketplaceInstallationOperation,
  request: Request,
  dependencies: MarketplaceInstallationRequestDependencies
): Promise<Response> {
  const program = marketplaceInstallationProgram(operation, request, dependencies)
  const mapping = (error: InstallationRouteFailure): Response => {
    // oxlint-disable-next-line no-underscore-dangle -- Data.TaggedError's own discriminant
    switch (error._tag) {
      case 'InstallationRouteRefused':
        return error.response
      case 'InstallationRouteUnauthenticated':
        return workspaceUnavailableResponse(request, 401)
      case 'InstallationRouteInvalidRequest':
        return invalidRequest(request)
      case 'InstallationRouteForbidden':
        return workspaceUnavailableResponse(request, 403)
      case 'InstallationRouteProxyFailed':
        return proxyError(request, error.cause)
    }
  }
  // Uninstall writes, so a client that goes away does not interrupt it; get is a read.
  return (operation === 'uninstall' ? runWriteRequest : runRequest)(program, { request, mapping })
}

/** The request's expected failures, each answered by the one mapping below. */
class InstallationRouteRefused extends Data.TaggedError('InstallationRouteRefused')<{
  readonly response: Response
}> {}
class InstallationRouteUnauthenticated extends Data.TaggedError(
  'InstallationRouteUnauthenticated'
)<{}> {}
class InstallationRouteInvalidRequest extends Data.TaggedError(
  'InstallationRouteInvalidRequest'
)<{}> {}
class InstallationRouteForbidden extends Data.TaggedError('InstallationRouteForbidden')<{}> {}
class InstallationRouteProxyFailed extends Data.TaggedError('InstallationRouteProxyFailed')<{
  readonly cause: unknown
}> {}

export type InstallationRouteFailure =
  | InstallationRouteRefused
  | InstallationRouteUnauthenticated
  | InstallationRouteInvalidRequest
  | InstallationRouteForbidden
  | InstallationRouteProxyFailed

function invalidRequest(request: Request) {
  return withDesktopWorkspaceCors(
    Response.json(
      { code: 'invalid_request', message: 'Invalid marketplace request' },
      { status: 400 }
    ),
    request
  )
}

function proxyError(request: Request, error: unknown) {
  if (error instanceof MarketplaceProxyError)
    return withDesktopWorkspaceCors(
      Response.json({ code: error.code, message: error.message }, { status: error.status }),
      request
    )
  return withDesktopWorkspaceCors(
    Response.json(
      { code: 'CONTROL_PLANE_UNAVAILABLE', message: 'Control Plane is unavailable' },
      { status: 503 }
    ),
    request
  )
}
