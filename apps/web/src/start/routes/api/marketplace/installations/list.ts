import { createFileRoute } from '@tanstack/solid-router'

import { handleDesktopWorkspacePreflight } from '../../../../../server/desktop-workspace'
import { runRequest } from '../../../../../server/effect/boundary'
import { marketplaceRouteResponse } from '../../../../../server/marketplace-route'

/** One page of the workspace's marketplace installations, without the catalog. */
import { marketplaceInstallationsListProgram } from '../../../../../server/marketplace-route-programs'

function post(request: Request) {
  return runRequest(marketplaceInstallationsListProgram(request), {
    request,
    mapping: (error) => marketplaceRouteResponse(error, request),
  })
}

export const Route = createFileRoute('/api/marketplace/installations/list')({
  server: {
    handlers: {
      POST: ({ request }) => post(request),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
