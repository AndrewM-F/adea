import { createFileRoute } from '@tanstack/solid-router'

import { controlPlaneScopeResolver } from '../../../../../server/control-plane-scope'
import { handleDesktopWorkspacePreflight } from '../../../../../server/desktop-workspace'
import { handleMarketplaceInstallationRequest } from '../../../../../server/marketplace-installation-request'
import { authorizeWorkspaceEffect } from '../../../../../server/workspace-authorization'
import { resolveWorkspacePrincipalAtEdgeEffect } from '../../../../../server/workspace-principal-edge'

function post(request: Request) {
  return handleMarketplaceInstallationRequest('uninstall', request, {
    authorize: (principal, permission, workspaceId, { database }) =>
      authorizeWorkspaceEffect(principal, permission, workspaceId, { database: database() }),
    resolvePrincipal: (incoming, { database, environment }) =>
      resolveWorkspacePrincipalAtEdgeEffect(incoming, {
        createTemporary: true,
        database: database(),
        environment,
      }),
    scopeResolver: (workspaceId, client) =>
      controlPlaneScopeResolver(workspaceId, undefined, client),
  })
}

export const Route = createFileRoute('/api/marketplace/installations/uninstall')({
  server: {
    handlers: {
      POST: ({ request }) => post(request),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
