import { createFileRoute } from '@tanstack/solid-router'
import { withRequestScope } from '../../../../server/request-scope'
import {
  guardDesktopWorkspaceRequest,
  handleDesktopWorkspacePreflight,
} from '../../../../server/desktop-workspace'
import { authorizeWorkspace } from '../../../../server/workspace-authorization'
import { resolveWorkspacePrincipal } from '../../../../server/workspace-principal'
import {
  workspaceStreamResponse,
  workspaceUnavailableResponse,
} from '../../../../server/workspace-response'
import {
  inboundCorrelation,
  marketplaceCatalogPage,
  proxyMarketplaceCatalog,
} from '../../../../server/marketplace-proxy'
import { controlPlaneScopeResolver } from '../../../../server/control-plane-scope'
import {
  isRecord,
  marketplaceInvalidRequest,
  marketplaceProxyErrorResponse,
} from '../../../../server/marketplace-route'

async function post(request: Request) {
  const rejected = guardDesktopWorkspaceRequest(request)
  if (rejected) return rejected
  const resolution = await resolveWorkspacePrincipal(request, { createTemporary: true })
  if (!resolution) return workspaceUnavailableResponse(request, 401)
  let body: unknown
  try {
    body = await request.json()
  } catch {
    return marketplaceInvalidRequest(request)
  }
  const workspaceId = isRecord(body) && typeof body.workspaceId === 'string' ? body.workspaceId : ''
  if (!workspaceId || workspaceId.length > 256) return marketplaceInvalidRequest(request)
  const page = isRecord(body) ? marketplaceCatalogPage(body) : null
  if (!page) return marketplaceInvalidRequest(request)
  const authorization = await authorizeWorkspace(
    resolution.principal,
    'workspace.read',
    workspaceId
  )
  if (!authorization.allowed) return workspaceUnavailableResponse(request, 403)
  try {
    const response = await proxyMarketplaceCatalog(
      {
        ...page,
        userId: resolution.principal.userId,
        workspaceId,
      },
      inboundCorrelation(request),
      { resolveControlPlaneScope: controlPlaneScopeResolver(workspaceId) }
    )
    // The catalog is tens of megabytes. Pass the Control Plane body through
    // unparsed: reading it into a value and encoding it again holds both copies
    // in the worker at once, which trips Cloudflare's resource limits
    // (error 1102) and reaches the client as a failed read of a healthy
    // request. `workspaceJsonResponse` is for the small payloads below.
    return workspaceStreamResponse(response, resolution, request, {
      headers: { 'cache-control': 'no-store' },
    })
  } catch (error) {
    return marketplaceProxyErrorResponse(request, error)
  }
}

export const Route = createFileRoute('/api/marketplace/catalog')({
  server: {
    handlers: {
      POST: ({ request }) => withRequestScope(() => post(request)),
      OPTIONS: ({ request }) => withRequestScope(() => handleDesktopWorkspacePreflight(request)),
    },
  },
})
