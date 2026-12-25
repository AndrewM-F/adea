import { createFileRoute } from '@tanstack/solid-router'
import { handleDesktopWorkspacePreflight } from '../../../../../../../server/desktop-workspace'
import { handlePiDeviceRelayBackground } from '../../../../../../../server/pi-device-relay-routes'
export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/relay/background')({
  server: {
    handlers: {
      GET: ({ request, params }) => handlePiDeviceRelayBackground(request, params),
      PUT: ({ request, params }) => handlePiDeviceRelayBackground(request, params),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
