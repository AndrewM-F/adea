import { createFileRoute } from '@tanstack/solid-router'

import { controlPlaneScopeResolver } from '../../../../../server/control-plane-scope'
import { readJsonRequest } from '../../../../../server/bounded-request-body'
import {
  guardDesktopWorkspaceRequest,
  handleDesktopWorkspacePreflight,
} from '../../../../../server/desktop-workspace'
import {
  inboundCorrelation,
  marketplaceInstallationsPage,
  proxyMarketplaceInstallations,
} from '../../../../../server/marketplace-proxy'
import {
  isRecord,
  marketplaceInvalidRequest,
  marketplaceProxyErrorResponse,
} from '../../../../../server/marketplace-route'
import { withRequestScope } from '../../../../../server/request-scope'
import { authorizeWorkspace } from '../../../../../server/workspace-authorization'
import { resolveWorkspacePrincipal } from '../../../../../server/workspace-principal'
import {
  workspaceJsonResponse,
  workspaceUnavailableResponse,
} from '../../../../../server/workspace-response'

/** One page of the workspace's marketplace installations, without the catalog. */
async function post(request: Request) {
  const rejected = guardDesktopWorkspaceRequest(request)
  if (rejected) return rejected
  const resolution = await resolveWorkspacePrincipal(request, { createTemporary: true })
  if (!resolution) return workspaceUnavailableResponse(request, 401)
  let body: unknown
  try {
    body = await readJsonRequest(request)
  } catch {
    return marketplaceInvalidRequest(request)
  }
  const workspaceId = isRecord(body) && typeof body.workspaceId === 'string' ? body.workspaceId : ''
  if (!workspaceId || workspaceId.length > 256) return marketplaceInvalidRequest(request)
  const page = isRecord(body) ? marketplaceInstallationsPage(body) : null
  if (!page) return marketplaceInvalidRequest(request)
  const authorization = await authorizeWorkspace(
    resolution.principal,
    'workspace.read',
    workspaceId
  )
  if (!authorization.allowed) return workspaceUnavailableResponse(request, 403)
  try {
    const response = await proxyMarketplaceInstallations(
      { ...page, userId: resolution.principal.userId, workspaceId },
      inboundCorrelation(request),
      { resolveControlPlaneScope: controlPlaneScopeResolver(workspaceId) }
    )
    return workspaceJsonResponse(await response.json(), resolution, request, {
      headers: { 'cache-control': 'private, no-store' },
    })
  } catch (error) {
    return marketplaceProxyErrorResponse(request, error)
  }
}

export const Route = createFileRoute('/api/marketplace/installations/list')({
  server: {
    handlers: {
      POST: ({ request }) => withRequestScope(() => post(request)),
      OPTIONS: ({ request }) => withRequestScope(() => handleDesktopWorkspacePreflight(request)),
    },
  },
})
