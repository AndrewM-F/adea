import { createFileRoute } from '@tanstack/solid-router'
import { cancelTurnRequest } from '../../../../../../../../../../server/addressed-turn-routes'
import { handleDesktopWorkspacePreflight } from '../../../../../../../../../../server/desktop-workspace'

export const Route = createFileRoute(
  '/api/v1/workspaces/$workspaceId/channels/$channelId/turns/$turnId/cancel'
)({
  server: {
    handlers: {
      POST: ({ request, params }) => cancelTurnRequest(request, params),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
