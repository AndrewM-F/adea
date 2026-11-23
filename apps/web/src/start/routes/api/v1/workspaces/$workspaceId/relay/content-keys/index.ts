import { createFileRoute } from '@tanstack/solid-router'
import { handleDesktopWorkspacePreflight } from '../../../../../../../../server/desktop-workspace'
import { handlePiDeviceRelayContentKeys } from '../../../../../../../../server/pi-device-relay-routes'
export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/relay/content-keys/')({
  server: {
    handlers: {
      PUT: ({ request, params }) => handlePiDeviceRelayContentKeys(request, params),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
