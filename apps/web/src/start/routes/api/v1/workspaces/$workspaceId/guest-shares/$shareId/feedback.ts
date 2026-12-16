import { createFileRoute } from '@tanstack/solid-router'

import { handleDesktopWorkspacePreflight } from '../../../../../../../../server/desktop-workspace'
import { runRequest } from '../../../../../../../../server/effect/boundary'
import {
  guestShareHandlers,
  guestShareOwnerProgram,
  guestShareRouteMapping,
} from '../../../../../../../../server/effect/guest-shares'

/** The sealed suggestions a guest left on one of the owner's links (#409). */
export const Route = createFileRoute(
  '/api/v1/workspaces/$workspaceId/guest-shares/$shareId/feedback'
)({
  server: {
    handlers: {
      GET: async ({ request, params }) =>
        runRequest(
          guestShareOwnerProgram(
            request,
            guestShareHandlers.feedback(params.workspaceId, params.shareId)
          ),
          { request, mapping: guestShareRouteMapping(request) }
        ),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
