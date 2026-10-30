import { createFileRoute } from '@tanstack/solid-router'
import { handleLeadChildCancelRequest } from '../../../../../../../../server/lead-turn-routes'
import { withRequestScope } from '../../../../../../../../server/request-scope'
import { handleDesktopWorkspacePreflight } from '../../../../../../../../server/desktop-workspace'
export const Route = createFileRoute(
  '/api/v1/workspaces/$workspaceId/lead-turns/$intentId/child-cancel'
)({
  server: {
    handlers: {
      POST: ({ request, params }) =>
        withRequestScope(() => handleLeadChildCancelRequest(request, params)),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
