import { createFileRoute } from '@tanstack/solid-router'
import { Effect } from 'effect'

import { controlPlaneScopeResolver } from '../../../../../server/control-plane-scope'
import { handleDesktopWorkspacePreflight } from '../../../../../server/desktop-workspace'
import { runRequest, settledStep } from '../../../../../server/effect/boundary'
import {
  inboundCorrelation,
  marketplaceInstallationsPage,
  proxyMarketplaceInstallations,
} from '../../../../../server/marketplace-proxy'
import {
  guardMarketplaceRoute,
  isRecord,
  marketplaceRouteResponse,
  MarketplaceRouteForbidden,
  MarketplaceRouteInvalidRequest,
  MarketplaceRouteProxyFailed,
  MarketplaceRouteUnauthenticated,
  readMarketplaceJson,
} from '../../../../../server/marketplace-route'
import { withRequestScope } from '../../../../../server/request-scope'
import { authorizeWorkspace } from '../../../../../server/workspace-authorization'
import { resolveWorkspacePrincipal } from '../../../../../server/workspace-principal'
import { workspaceJsonResponse } from '../../../../../server/workspace-response'

/** One page of the workspace's marketplace installations, without the catalog. */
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
      const page = isRecord(body) ? marketplaceInstallationsPage(body) : null
      if (!page) return yield* Effect.fail(new MarketplaceRouteInvalidRequest())
      const authorization = yield* Effect.promise(() =>
        authorizeWorkspace(resolution.principal, 'workspace.read', workspaceId)
      )
      if (!authorization.allowed) return yield* Effect.fail(new MarketplaceRouteForbidden())
      return yield* Effect.tryPromise({
        try: async () => {
          const response = await proxyMarketplaceInstallations(
            { ...page, userId: resolution.principal.userId, workspaceId },
            inboundCorrelation(request),
            { resolveControlPlaneScope: controlPlaneScopeResolver(workspaceId) }
          )
          return workspaceJsonResponse(await response.json(), resolution, request, {
            headers: { 'cache-control': 'private, no-store' },
          })
        },
        catch: (cause) => new MarketplaceRouteProxyFailed({ cause }),
      })
    }),
    { request, mapping: (error) => marketplaceRouteResponse(error, request) }
  )
}

export const Route = createFileRoute('/api/marketplace/installations/list')({
  server: {
    handlers: {
      POST: ({ request }) => withRequestScope(() => post(request)),
      OPTIONS: ({ request }) => withRequestScope(() => handleDesktopWorkspacePreflight(request)),
    },
  },
})
