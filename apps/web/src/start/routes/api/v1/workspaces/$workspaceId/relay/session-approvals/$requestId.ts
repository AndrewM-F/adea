import { createFileRoute } from '@tanstack/solid-router'
import { handleDesktopWorkspacePreflight } from '../../../../../../../../server/desktop-workspace'
import { handlePiDeviceRelaySessionApproval } from '../../../../../../../../server/pi-device-relay-routes'
export const Route = createFileRoute(
  '/api/v1/workspaces/$workspaceId/relay/session-approvals/$requestId'
)({
  server: {
    handlers: {
      DELETE: ({ request, params }) => handlePiDeviceRelaySessionApproval(request, params),
      PUT: ({ request, params }) => handlePiDeviceRelaySessionApproval(request, params),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
