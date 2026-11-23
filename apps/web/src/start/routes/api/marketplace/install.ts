import { createFileRoute } from '@tanstack/solid-router'

import { runWriteRequest } from '../../../../server/effect/boundary'
import { handleDesktopWorkspacePreflight } from '../../../../server/desktop-workspace'
import { marketplaceRouteResponse } from '../../../../server/marketplace-route'

import { marketplaceInstallProgram } from '../../../../server/marketplace-route-programs'

function post(request: Request) {
  return runWriteRequest(marketplaceInstallProgram(request), {
    request,
    mapping: (error) => marketplaceRouteResponse(error, request),
  })
}

export const Route = createFileRoute('/api/marketplace/install')({
  server: {
    handlers: {
      POST: ({ request }) => post(request),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
