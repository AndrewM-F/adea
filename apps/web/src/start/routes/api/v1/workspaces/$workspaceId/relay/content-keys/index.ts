import { createFileRoute } from '@tanstack/solid-router'
import { handleDesktopWorkspacePreflight } from '../../../../../../../../server/desktop-workspace'
import { handlePiDeviceRelayContentKeys } from '../../../../../../../../server/pi-device-relay-routes'
import { withRequestScope } from '../../../../../../../../server/request-scope'
export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/relay/content-keys/')({
  server: {
    handlers: {
      PUT: ({ request, params }) =>
        withRequestScope(() => handlePiDeviceRelayContentKeys(request, params)),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
