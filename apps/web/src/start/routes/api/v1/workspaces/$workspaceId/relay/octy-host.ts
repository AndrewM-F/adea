import { createFileRoute } from '@tanstack/solid-router'
import { handleDesktopWorkspacePreflight } from '../../../../../../../server/desktop-workspace'
import { handlePiDeviceRelayOctyHost } from '../../../../../../../server/pi-device-relay-routes'
export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/relay/octy-host')({
  server: {
    handlers: {
      GET: ({ request, params }) => handlePiDeviceRelayOctyHost(request, params),
      PUT: ({ request, params }) => handlePiDeviceRelayOctyHost(request, params),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
