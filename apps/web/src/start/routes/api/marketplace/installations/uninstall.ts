import { createFileRoute } from '@tanstack/solid-router'

import { controlPlaneScopeResolver } from '../../../../../server/control-plane-scope'
import { handleDesktopWorkspacePreflight } from '../../../../../server/desktop-workspace'
import { handleMarketplaceInstallationRequest } from '../../../../../server/marketplace-installation-request'
import { authorizeWorkspace } from '../../../../../server/workspace-authorization'
import { resolveWorkspacePrincipalAtEdge } from '../../../../../server/workspace-principal-edge'

function post(request: Request) {
  return handleMarketplaceInstallationRequest('uninstall', request, {
    authorize: (principal, permission, workspaceId, { database }) =>
      authorizeWorkspace(principal, permission, workspaceId, { database: database() }),
    resolvePrincipal: (incoming, { database, environment }) =>
      resolveWorkspacePrincipalAtEdge(incoming, {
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
