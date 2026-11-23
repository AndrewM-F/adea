import { createFileRoute } from '@tanstack/solid-router'
import { handleLeadTurnRequest } from '../../../../../../../../server/lead-turn-routes'
import { handleDesktopWorkspacePreflight } from '../../../../../../../../server/desktop-workspace'
export const Route = createFileRoute(
  '/api/v1/workspaces/$workspaceId/channels/$channelId/lead-turns'
)({
  server: {
    handlers: {
      GET: ({ request, params }) => handleLeadTurnRequest(request, params, 'recent'),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
