import { createFileRoute } from '@tanstack/solid-router'
import { handleDesktopWorkspacePreflight } from '../../../../../../../../server/desktop-workspace'

// Relay handlers pull the relay protocol and lead-turn runtime graph; load them on the relay
// path instead of evaluating them at isolate startup.
const relayRoutes = () => import('../../../../../../../../server/pi-device-relay-routes')
export const Route = createFileRoute(
  '/api/v1/workspaces/$workspaceId/relay/session-approvals/$requestId'
)({
  server: {
    handlers: {
      DELETE: async ({ request, params }) =>
        (await relayRoutes()).handlePiDeviceRelaySessionApproval(request, params),
      PUT: async ({ request, params }) =>
        (await relayRoutes()).handlePiDeviceRelaySessionApproval(request, params),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
