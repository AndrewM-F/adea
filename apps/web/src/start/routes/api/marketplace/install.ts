import { createFileRoute } from '@tanstack/solid-router'
import { Effect } from 'effect'

import { runWriteRequest, settledStep } from '../../../../server/effect/boundary'
import { withRequestScope } from '../../../../server/request-scope'
import { handleDesktopWorkspacePreflight } from '../../../../server/desktop-workspace'
import { authorizeWorkspace } from '../../../../server/workspace-authorization'
import { resolveWorkspacePrincipal } from '../../../../server/workspace-principal'
import { workspaceJsonResponse } from '../../../../server/workspace-response'
import { inboundCorrelation, proxyMarketplaceInstall } from '../../../../server/marketplace-proxy'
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

function post(request: Request) {
  return runWriteRequest(
    Effect.gen(function* () {
      yield* guardMarketplaceRoute(request)
      const resolution = yield* settledStep(() =>
        resolveWorkspacePrincipal(request, { createTemporary: true })
      )
      if (!resolution) return yield* Effect.fail(new MarketplaceRouteUnauthenticated())
      const body = yield* readMarketplaceJson(request)
      if (!isInstallInput(body)) return yield* Effect.fail(new MarketplaceRouteInvalidRequest())
      const workspaceId = body.workspaceIdentity.workspaceId
      const authorization = yield* Effect.promise(() =>
        authorizeWorkspace(resolution.principal, 'workspace.update', workspaceId)
      )
      if (!authorization.allowed) return yield* Effect.fail(new MarketplaceRouteForbidden())
      return yield* Effect.tryPromise({
        try: async () => {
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
        },
        catch: (cause) => new MarketplaceRouteProxyFailed({ cause }),
      })
    }),
    { request, mapping: (error) => marketplaceRouteResponse(error, request) }
  )
}

export const Route = createFileRoute('/api/marketplace/install')({
  server: {
    handlers: {
      POST: ({ request }) => withRequestScope(() => post(request)),
      OPTIONS: ({ request }) => withRequestScope(() => handleDesktopWorkspacePreflight(request)),
    },
  },
})
