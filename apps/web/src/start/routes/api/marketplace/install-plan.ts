import { createFileRoute } from '@tanstack/solid-router'
import { withRequestScope } from '../../../../server/request-scope'
import {
  guardDesktopWorkspaceRequest,
  handleDesktopWorkspacePreflight,
} from '../../../../server/desktop-workspace'
import { authorizeWorkspace } from '../../../../server/workspace-authorization'
import { resolveWorkspacePrincipal } from '../../../../server/workspace-principal'
import {
  workspaceUnavailableResponse,
  workspaceJsonResponse,
} from '../../../../server/workspace-response'
import {
  inboundCorrelation,
  proxyMarketplaceInstallPlan,
} from '../../../../server/marketplace-proxy'
import { controlPlaneScopeResolver } from '../../../../server/control-plane-scope'
import {
  isRecord,
  marketplaceInvalidRequest,
  marketplaceProxyErrorResponse,
} from '../../../../server/marketplace-route'
import { readJsonRequest } from '../../../../server/bounded-request-body'

function isPlanInput(value: unknown): value is {
  pluginId: string
  releaseId: string
  instanceId: string
  requestedHarness: string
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
    typeof input.instanceId === 'string' &&
    input.instanceId.length > 0 &&
    input.instanceId.length <= 256 &&
    typeof input.requestedHarness === 'string' &&
    input.requestedHarness.length > 0 &&
    input.requestedHarness.length <= 128 &&
    isRecord(identity) &&
    typeof identity.workspaceId === 'string' &&
    identity.workspaceId.length > 0 &&
    typeof identity.userId === 'string' &&
    identity.userId.length > 0
  )
}

async function post(request: Request) {
  const rejected = guardDesktopWorkspaceRequest(request)
  if (rejected) return rejected
  const resolution = await resolveWorkspacePrincipal(request, { createTemporary: true })
  if (!resolution) return workspaceUnavailableResponse(request, 401)
  let body: unknown
  try {
    body = await readJsonRequest(request)
  } catch {
    return marketplaceInvalidRequest(request, 'Invalid marketplace plan request')
  }
  if (!isPlanInput(body))
    return marketplaceInvalidRequest(request, 'Invalid marketplace plan request')
  const workspaceId = body.workspaceIdentity.workspaceId
  const authorization = await authorizeWorkspace(
    resolution.principal,
    'workspace.update',
    workspaceId
  )
  if (!authorization.allowed) return workspaceUnavailableResponse(request, 403)
  try {
    const response = await proxyMarketplaceInstallPlan(
      {
        ...body,
        workspaceIdentity: { ...body.workspaceIdentity, userId: resolution.principal.userId },
      },
      inboundCorrelation(request),
      { resolveControlPlaneScope: controlPlaneScopeResolver(workspaceId) }
    )
    return workspaceJsonResponse(await response.json(), resolution, request, {
      headers: { 'cache-control': 'no-store' },
    })
  } catch (error) {
    return marketplaceProxyErrorResponse(request, error)
  }
}

export const Route = createFileRoute('/api/marketplace/install-plan')({
  server: {
    handlers: {
      POST: ({ request }) => withRequestScope(() => post(request)),
      OPTIONS: ({ request }) => withRequestScope(() => handleDesktopWorkspacePreflight(request)),
    },
  },
})
