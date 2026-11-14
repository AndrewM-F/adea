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
import { inboundCorrelation, proxyMarketplaceInstall } from '../../../../server/marketplace-proxy'
import { controlPlaneScopeResolver } from '../../../../server/control-plane-scope'
import {
  isRecord,
  marketplaceInvalidRequest,
  marketplaceProxyErrorResponse,
} from '../../../../server/marketplace-route'
import { readJsonRequest } from '../../../../server/bounded-request-body'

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
  if (!isInstallInput(body)) return marketplaceInvalidRequest(request)
  const workspaceId = body.workspaceIdentity.workspaceId
  const authorization = await authorizeWorkspace(
    resolution.principal,
    'workspace.update',
    workspaceId
  )
  if (!authorization.allowed) return workspaceUnavailableResponse(request, 403)
  try {
    const response = await proxyMarketplaceInstall(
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

export const Route = createFileRoute('/api/marketplace/install')({
  server: {
    handlers: {
      POST: ({ request }) => withRequestScope(() => post(request)),
      OPTIONS: ({ request }) => withRequestScope(() => handleDesktopWorkspacePreflight(request)),
    },
  },
})
