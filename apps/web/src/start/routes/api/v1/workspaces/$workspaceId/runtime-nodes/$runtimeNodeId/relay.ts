import { createFileRoute } from '@tanstack/solid-router'
import { handleDesktopWorkspacePreflight } from '../../../../../../../../server/desktop-workspace'
import { handlePiDeviceRelayEnvelope } from '../../../../../../../../server/pi-device-relay-routes'
export const Route = createFileRoute(
  '/api/v1/workspaces/$workspaceId/runtime-nodes/$runtimeNodeId/relay'
)({
  server: {
    handlers: {
      POST: ({ request, params }) => handlePiDeviceRelayEnvelope(request, params),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
