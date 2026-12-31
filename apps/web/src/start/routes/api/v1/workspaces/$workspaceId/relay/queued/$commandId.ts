import { createFileRoute } from '@tanstack/solid-router'
import { handleDesktopWorkspacePreflight } from '../../../../../../../../server/desktop-workspace'

// Relay handlers pull the relay protocol and lead-turn runtime graph; load them on the relay
// path instead of evaluating them at isolate startup.
const relayRoutes = () => import('../../../../../../../../server/pi-device-relay-routes')
export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/relay/queued/$commandId')({
  server: {
    handlers: {
      GET: async ({ request, params }) =>
        (await relayRoutes()).handlePiDeviceRelayQueued(request, params),
      DELETE: async ({ request, params }) =>
        (await relayRoutes()).handlePiDeviceRelayQueued(request, params),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
