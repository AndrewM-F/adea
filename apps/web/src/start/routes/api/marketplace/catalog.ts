import { createFileRoute } from '@tanstack/solid-router'

import { runRequest } from '../../../../server/effect/boundary'
import { handleDesktopWorkspacePreflight } from '../../../../server/desktop-workspace'
import { marketplaceRouteResponse } from '../../../../server/marketplace-route'
import { marketplaceCatalogProgram } from '../../../../server/marketplace-route-programs'

function post(request: Request) {
  return runRequest(marketplaceCatalogProgram(request), {
    request,
    mapping: (error) => marketplaceRouteResponse(error, request),
  })
}

export const Route = createFileRoute('/api/marketplace/catalog')({
  server: {
    handlers: {
      POST: ({ request }) => post(request),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
