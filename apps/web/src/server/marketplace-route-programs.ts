/**
 * The marketplace catalog, installations list and install programs, as Effect route programs. The
 * route files run them through the request boundary and map their failures once.
 */
import { controlPlaneScopeResolver } from './control-plane-scope'
import { provideRequestDatabase } from './database'
import { RequestDatabase } from './effect/database'
import {
  RequestAuthority,
  requestPrincipalEffect,
  requestAuthorizationEffect,
} from './effect/request-authority'
import { readHttpResponseJsonEffect } from './effect/http-response'
import type { MarketplaceRouteFailure } from './marketplace-route'
import {
  catalogIfNoneMatch,
  inboundCorrelation,
  marketplaceInstallationsPage,
  marketplaceKnownCatalogId,
  proxyMarketplaceCatalogEffect,
  proxyMarketplaceInstallEffect,
  proxyMarketplaceInstallationsEffect,
} from './marketplace-proxy'
import {
  MarketplaceRouteForbidden,
  MarketplaceRouteInvalidRequest,
  MarketplaceRouteProxyFailed,
  MarketplaceRouteUnauthenticated,
  guardMarketplaceRoute,
  isRecord,
  readMarketplaceJson,
} from './marketplace-route'
import { workspaceJsonResponse, workspaceStreamResponse } from './workspace-response'
import { Effect } from 'effect'

export function marketplaceCatalogProgram(
  request: Request
): Effect.Effect<Response, MarketplaceRouteFailure, RequestAuthority> {
  return provideRequestDatabase(
    Effect.gen(function* () {
      yield* guardMarketplaceRoute(request)
      const authority = yield* RequestAuthority
      const { client } = yield* RequestDatabase
      const database = yield* client
      const resolution = yield* requestPrincipalEffect(authority, request, {
        createTemporary: true,
        database,
      })
      if (!resolution) return yield* Effect.fail(new MarketplaceRouteUnauthenticated())
      const body = yield* readMarketplaceJson(request)
      const workspaceId =
        isRecord(body) && typeof body.workspaceId === 'string' ? body.workspaceId : ''
      if (!workspaceId || workspaceId.length > 256)
        return yield* Effect.fail(new MarketplaceRouteInvalidRequest())
      // The page reads installations from a Control Plane before `installations/list`.
      const page = isRecord(body) ? marketplaceInstallationsPage(body) : null
      const knownCatalogId = isRecord(body) ? marketplaceKnownCatalogId(body) : null
      if (!page || knownCatalogId === null)
        return yield* Effect.fail(new MarketplaceRouteInvalidRequest())
      const authorization = yield* requestAuthorizationEffect(
        authority,
        resolution.principal,
        'workspace.read',
        workspaceId,
        { database }
      )
      if (!authorization.allowed) return yield* Effect.fail(new MarketplaceRouteForbidden())
      const ifNoneMatch = catalogIfNoneMatch(request)
      return yield* marketplaceProxyStep(
        Effect.gen(function* () {
          const response = yield* proxyMarketplaceCatalogEffect(
            {
              ...page,
              userId: resolution.principal.userId,
              workspaceId,
              ...(ifNoneMatch === undefined ? {} : { ifNoneMatch }),
              ...(knownCatalogId === undefined ? {} : { knownCatalogId }),
            },
            inboundCorrelation(request),
            { resolveControlPlaneScope: controlPlaneScopeResolver(workspaceId, undefined, client) }
          )
          // The catalog is tens of megabytes. Pass the Control Plane body through
          // unparsed: reading it into a value and encoding it again holds both copies
          // in the worker at once, which trips Cloudflare's resource limits
          // (error 1102) and reaches the client as a failed read of a healthy
          // request. `workspaceJsonResponse` is for the small payloads below.
          //
          // The Control Plane's weak ETag rides along so the client can revalidate
          // with `If-None-Match`; a match is an empty 304 and the client keeps the
          // catalog it already verified. A client that names the catalog it holds
          // (`knownCatalogId`) gets the snapshot's identity and state without the
          // artifacts.
          const etag = response.headers.get('etag')
          return workspaceStreamResponse(response, resolution, request, {
            headers: {
              'cache-control': 'private, no-cache',
              ...(etag ? { 'access-control-expose-headers': 'ETag' } : {}),
            },
          })
        })
      )
    })
  )
}

export function marketplaceInstallationsListProgram(
  request: Request
): Effect.Effect<Response, MarketplaceRouteFailure, RequestAuthority> {
  return provideRequestDatabase(
    Effect.gen(function* () {
      yield* guardMarketplaceRoute(request)
      const authority = yield* RequestAuthority
      const { client } = yield* RequestDatabase
      const database = yield* client
      const resolution = yield* requestPrincipalEffect(authority, request, {
        createTemporary: true,
        database,
      })
      if (!resolution) return yield* Effect.fail(new MarketplaceRouteUnauthenticated())
      const body = yield* readMarketplaceJson(request)
      const workspaceId =
        isRecord(body) && typeof body.workspaceId === 'string' ? body.workspaceId : ''
      if (!workspaceId || workspaceId.length > 256)
        return yield* Effect.fail(new MarketplaceRouteInvalidRequest())
      const page = isRecord(body) ? marketplaceInstallationsPage(body) : null
      if (!page) return yield* Effect.fail(new MarketplaceRouteInvalidRequest())
      const authorization = yield* requestAuthorizationEffect(
        authority,
        resolution.principal,
        'workspace.read',
        workspaceId,
        { database }
      )
      if (!authorization.allowed) return yield* Effect.fail(new MarketplaceRouteForbidden())
      return yield* marketplaceProxyStep(
        Effect.gen(function* () {
          const response = yield* proxyMarketplaceInstallationsEffect(
            { ...page, userId: resolution.principal.userId, workspaceId },
            inboundCorrelation(request),
            { resolveControlPlaneScope: controlPlaneScopeResolver(workspaceId, undefined, client) }
          )
          return workspaceJsonResponse(
            yield* readHttpResponseJsonEffect(response),
            resolution,
            request,
            {
              headers: { 'cache-control': 'private, no-store' },
            }
          )
        })
      )
    })
  )
}

function isInstallInput(value: unknown): value is {
  canonicalContentDigest: string
  idempotencyKey: string
  pluginId: string
  releaseId: string
  requestedHarness: string
  installationInstanceId?: string
  workspaceIdentity: { userId: string; workspaceId: string }
} {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const input = value as Record<string, unknown>
  const identity = input.workspaceIdentity
  return (
    typeof input.pluginId === 'string' &&
    /^plugin:[a-z0-9-]+:[a-z0-9][a-z0-9-]{1,127}$/u.test(input.pluginId) &&
    typeof input.releaseId === 'string' &&
    /^release:[a-f0-9]{64}$/u.test(input.releaseId) &&
    typeof input.canonicalContentDigest === 'string' &&
    /^sha256:[a-f0-9]{64}$/u.test(input.canonicalContentDigest) &&
    typeof input.requestedHarness === 'string' &&
    input.requestedHarness.length > 0 &&
    input.requestedHarness.length < 128 &&
    (input.installationInstanceId === undefined ||
      (typeof input.installationInstanceId === 'string' &&
        input.installationInstanceId.length > 0 &&
        input.installationInstanceId.length <= 256)) &&
    typeof input.idempotencyKey === 'string' &&
    input.idempotencyKey.length >= 16 &&
    input.idempotencyKey.length < 128 &&
    isRecord(identity) &&
    typeof identity.workspaceId === 'string' &&
    identity.workspaceId.length > 0 &&
    typeof identity.userId === 'string' &&
    identity.userId.length > 0
  )
}

export function marketplaceInstallProgram(
  request: Request
): Effect.Effect<Response, MarketplaceRouteFailure, RequestAuthority> {
  return provideRequestDatabase(
    Effect.gen(function* () {
      yield* guardMarketplaceRoute(request)
      const authority = yield* RequestAuthority
      const { client } = yield* RequestDatabase
      const database = yield* client
      const resolution = yield* requestPrincipalEffect(authority, request, {
        createTemporary: true,
        database,
      })
      if (!resolution) return yield* Effect.fail(new MarketplaceRouteUnauthenticated())
      const body = yield* readMarketplaceJson(request)
      if (!isInstallInput(body)) return yield* Effect.fail(new MarketplaceRouteInvalidRequest())
      const workspaceId = body.workspaceIdentity.workspaceId
      const authorization = yield* requestAuthorizationEffect(
        authority,
        resolution.principal,
        'workspace.update',
        workspaceId,
        { database }
      )
      if (!authorization.allowed) return yield* Effect.fail(new MarketplaceRouteForbidden())
      return yield* marketplaceProxyStep(
        Effect.gen(function* () {
          const response = yield* proxyMarketplaceInstallEffect(
            {
              ...body,
              workspaceIdentity: { ...body.workspaceIdentity, userId: resolution.principal.userId },
            },
            inboundCorrelation(request),
            { resolveControlPlaneScope: controlPlaneScopeResolver(workspaceId, undefined, client) }
          )
          return workspaceJsonResponse(
            yield* readHttpResponseJsonEffect(response),
            resolution,
            request,
            {
              headers: { 'cache-control': 'no-store' },
            }
          )
        })
      )
    })
  )
}

function marketplaceProxyStep<A, E>(
  program: Effect.Effect<A, E>
): Effect.Effect<A, MarketplaceRouteProxyFailed> {
  return program.pipe(
    Effect.mapError((cause) => new MarketplaceRouteProxyFailed({ cause })),
    Effect.catchDefect((cause) => Effect.fail(new MarketplaceRouteProxyFailed({ cause })))
  )
}
