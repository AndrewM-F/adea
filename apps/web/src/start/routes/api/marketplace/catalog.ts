import { createFileRoute } from '@tanstack/solid-router'
import { Effect } from 'effect'

import { runRequest, settledStep } from '../../../../server/effect/boundary'
import { withRequestScope } from '../../../../server/request-scope'
import { handleDesktopWorkspacePreflight } from '../../../../server/desktop-workspace'
import { authorizeWorkspace } from '../../../../server/workspace-authorization'
import { resolveWorkspacePrincipal } from '../../../../server/workspace-principal'
import { workspaceStreamResponse } from '../../../../server/workspace-response'
import {
  catalogIfNoneMatch,
  inboundCorrelation,
  marketplaceInstallationsPage,
  marketplaceKnownCatalogId,
  proxyMarketplaceCatalog,
} from '../../../../server/marketplace-proxy'
import { controlPlaneScopeResolver } from '../../../../server/control-plane-scope'
import {
  guardMarketplaceRoute,
  isRecord,
  marketplaceRouteResponse,
  MarketplaceRouteForbidden,
  MarketplaceRouteInvalidRequest,
  MarketplaceRouteProxyFailed,
  MarketplaceRouteUnauthenticated,
  readMarketplaceJson,
} from '../../../../server/marketplace-route'

function post(request: Request) {
  return runRequest(
    Effect.gen(function* () {
      yield* guardMarketplaceRoute(request)
      const resolution = yield* settledStep(() =>
        resolveWorkspacePrincipal(request, { createTemporary: true })
      )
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
      const authorization = yield* Effect.promise(() =>
        authorizeWorkspace(resolution.principal, 'workspace.read', workspaceId)
      )
      if (!authorization.allowed) return yield* Effect.fail(new MarketplaceRouteForbidden())
      const ifNoneMatch = catalogIfNoneMatch(request)
      return yield* Effect.tryPromise({
        try: async () => {
          const response = await proxyMarketplaceCatalog(
            {
              ...page,
              userId: resolution.principal.userId,
              workspaceId,
              ...(ifNoneMatch === undefined ? {} : { ifNoneMatch }),
              ...(knownCatalogId === undefined ? {} : { knownCatalogId }),
            },
            inboundCorrelation(request),
            { resolveControlPlaneScope: controlPlaneScopeResolver(workspaceId) }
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
        },
        catch: (cause) => new MarketplaceRouteProxyFailed({ cause }),
      })
    }),
    { request, mapping: (error) => marketplaceRouteResponse(error, request) }
  )
}

export const Route = createFileRoute('/api/marketplace/catalog')({
  server: {
    handlers: {
      POST: ({ request }) => withRequestScope(() => post(request)),
      OPTIONS: ({ request }) => withRequestScope(() => handleDesktopWorkspacePreflight(request)),
    },
  },
})
