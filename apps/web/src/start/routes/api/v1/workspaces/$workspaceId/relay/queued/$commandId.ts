import { createFileRoute } from '@tanstack/solid-router'
import { handleDesktopWorkspacePreflight } from '../../../../../../../../server/desktop-workspace'
import { handlePiDeviceRelayQueued } from '../../../../../../../../server/pi-device-relay-routes'
export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/relay/queued/$commandId')({
  server: {
    handlers: {
      GET: ({ request, params }) => handlePiDeviceRelayQueued(request, params),
      DELETE: ({ request, params }) => handlePiDeviceRelayQueued(request, params),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
