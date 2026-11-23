import { createFileRoute } from '@tanstack/solid-router'
import { handleDesktopWorkspacePreflight } from '../../../../../../../../server/desktop-workspace'
import { handlePiDeviceRelaySessionApprovals } from '../../../../../../../../server/pi-device-relay-routes'
export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/relay/session-approvals/')({
  server: {
    handlers: {
      GET: ({ request, params }) => handlePiDeviceRelaySessionApprovals(request, params),
      POST: ({ request, params }) => handlePiDeviceRelaySessionApprovals(request, params),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
