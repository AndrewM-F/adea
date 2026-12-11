import { createFileRoute } from '@tanstack/solid-router'
import { handleLeadTurnRequest } from '../../../../../../server/lead-turn-routes'
import { handleDesktopWorkspacePreflight } from '../../../../../../server/desktop-workspace'
export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/lead-turns')({
  server: {
    handlers: {
      GET: ({ request, params }) => handleLeadTurnRequest(request, params, 'awaiting'),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
