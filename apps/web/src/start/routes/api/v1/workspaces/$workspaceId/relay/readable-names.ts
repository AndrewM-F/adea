import { createFileRoute } from '@tanstack/solid-router'
import { handleDesktopWorkspacePreflight } from '../../../../../../../server/desktop-workspace'
import { handlePiDeviceRelayReadableNames } from '../../../../../../../server/pi-device-relay-routes'
export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/relay/readable-names')({
  server: {
    handlers: {
      GET: ({ request, params }) => handlePiDeviceRelayReadableNames(request, params),
      POST: ({ request, params }) => handlePiDeviceRelayReadableNames(request, params),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
