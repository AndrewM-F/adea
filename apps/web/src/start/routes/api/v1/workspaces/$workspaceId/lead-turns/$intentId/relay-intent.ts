import { createFileRoute } from '@tanstack/solid-router'
import { handleDesktopWorkspacePreflight } from '../../../../../../../../server/desktop-workspace'
import { handlePiDeviceRelayLeadIntent } from '../../../../../../../../server/pi-device-relay-routes'
export const Route = createFileRoute(
  '/api/v1/workspaces/$workspaceId/lead-turns/$intentId/relay-intent'
)({
  server: {
    handlers: {
      GET: ({ request, params }) => handlePiDeviceRelayLeadIntent(request, params),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
