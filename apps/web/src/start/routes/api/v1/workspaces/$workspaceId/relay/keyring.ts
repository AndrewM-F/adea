import { createFileRoute } from '@tanstack/solid-router'
import { handleDesktopWorkspacePreflight } from '../../../../../../../server/desktop-workspace'
import {
  handlePiDeviceRelayKeyring,
  handlePiDeviceRelayKeyringRead,
} from '../../../../../../../server/pi-device-relay-routes'
export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/relay/keyring')({
  server: {
    handlers: {
      GET: ({ request, params }) => handlePiDeviceRelayKeyringRead(request, params),
      PUT: ({ request, params }) => handlePiDeviceRelayKeyring(request, params),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
