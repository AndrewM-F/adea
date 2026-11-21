import type { UserPrincipalRef, WorkspacePermission } from '@adea-ai/types'
import { Data, Effect } from 'effect'

import type { ControlPlaneScopeIds } from './control-plane-credential'
import { guardDesktopWorkspaceRequest, withDesktopWorkspaceCors } from './desktop-workspace'
import {
  inboundCorrelation,
  MARKETPLACE_INSTALLATION_ID_PATTERN,
  MarketplaceProxyError,
  proxyMarketplaceInstallationGet,
  proxyMarketplaceUninstall,
  type InboundCorrelation,
  type MarketplaceProxyDependencies,
} from './marketplace-proxy'
import type { WorkspacePrincipalResolution } from './workspace-principal'
import { workspaceJsonResponse, workspaceUnavailableResponse } from './workspace-response'
import { readJsonRequest } from './bounded-request-body'
import { runRequest, runWriteRequest, settledStep } from './effect/boundary'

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

export type MarketplaceInstallationRequestDependencies = Readonly<{
  resolvePrincipal: (request: Request) => Promise<WorkspacePrincipalResolution | null>
  authorize: (
    principal: UserPrincipalRef,
    permission: WorkspacePermission,
    workspaceId: string
  ) => Promise<Readonly<{ allowed: boolean }>>
  scopeResolver: (workspaceId: string) => () => Promise<ControlPlaneScopeIds | null>
  proxy?: Proxy
}>

const permissions = {
  get: 'workspace.read',
  uninstall: 'workspace.update',
} as const satisfies Record<MarketplaceInstallationOperation, WorkspacePermission>

const proxies: Record<MarketplaceInstallationOperation, Proxy> = {
  get: proxyMarketplaceInstallationGet,
  uninstall: proxyMarketplaceUninstall,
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

export function handleMarketplaceInstallationRequest(
  operation: MarketplaceInstallationOperation,
  request: Request,
  dependencies: MarketplaceInstallationRequestDependencies
): Promise<Response> {
  const program = Effect.gen(function* () {
    const rejected = guardDesktopWorkspaceRequest(request)
    if (rejected) return yield* Effect.fail(new InstallationRouteRefused({ response: rejected }))
    const resolution = yield* settledStep(() => dependencies.resolvePrincipal(request))
    if (!resolution) return yield* Effect.fail(new InstallationRouteUnauthenticated())
    const body = yield* Effect.tryPromise({
      try: () => readJsonRequest(request),
      catch: () => new InstallationRouteInvalidRequest(),
    })
    const input = parseMarketplaceInstallationInput(body)
    if (!input) return yield* Effect.fail(new InstallationRouteInvalidRequest())
    const authorization = yield* Effect.promise(() =>
      dependencies.authorize(resolution.principal, permissions[operation], input.workspaceId)
    )
    if (!authorization.allowed) return yield* Effect.fail(new InstallationRouteForbidden())
    return yield* Effect.tryPromise({
      try: async () => {
        const response = await (dependencies.proxy ?? proxies[operation])(
          { installationId: input.installationId, userId: resolution.principal.userId },
          inboundCorrelation(request),
          { resolveControlPlaneScope: dependencies.scopeResolver(input.workspaceId) }
        )
        return workspaceJsonResponse(await response.json(), resolution, request, {
          headers: { 'cache-control': 'no-store' },
        })
      },
      catch: (cause) => new InstallationRouteProxyFailed({ cause }),
    })
  })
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

type InstallationRouteFailure =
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
