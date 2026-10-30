import { createFileRoute } from '@tanstack/solid-router'
import { handleDesktopWorkspacePreflight } from '../../../../../../../server/desktop-workspace'
import { handlePiDeviceRelayKeyring } from '../../../../../../../server/pi-device-relay-routes'
import { withRequestScope } from '../../../../../../../server/request-scope'
export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/relay/keyring')({
  server: {
    handlers: {
      PUT: ({ request, params }) =>
        withRequestScope(() => handlePiDeviceRelayKeyring(request, params)),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
