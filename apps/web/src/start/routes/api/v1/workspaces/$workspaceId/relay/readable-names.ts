import { createFileRoute } from '@tanstack/solid-router'
import { handleDesktopWorkspacePreflight } from '../../../../../../../server/desktop-workspace'

// Relay handlers pull the relay protocol and lead-turn runtime graph; load them on the relay
// path instead of evaluating them at isolate startup.
const relayRoutes = () => import('../../../../../../../server/pi-device-relay-routes')
export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/relay/readable-names')({
  server: {
    handlers: {
      GET: async ({ request, params }) =>
        (await relayRoutes()).handlePiDeviceRelayReadableNames(request, params),
      POST: async ({ request, params }) =>
        (await relayRoutes()).handlePiDeviceRelayReadableNames(request, params),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
