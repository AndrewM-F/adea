import { createFileRoute } from '@tanstack/solid-router'
import { handleDesktopWorkspacePreflight } from '../../../../../../../../../server/desktop-workspace'
import { handleLeadTurnRelay } from '../../../../../../../../../server/pi-device-relay-routes'
export const Route = createFileRoute(
  '/api/v1/workspaces/$workspaceId/lead-turns/$intentId/relay/$step'
)({
  server: {
    handlers: {
      POST: ({ request, params }) => handleLeadTurnRelay(request, params),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
