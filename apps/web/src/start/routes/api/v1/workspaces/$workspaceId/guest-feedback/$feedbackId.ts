import { createFileRoute } from '@tanstack/solid-router'

import { handleDesktopWorkspacePreflight } from '../../../../../../../server/desktop-workspace'
import { runWriteRequest } from '../../../../../../../server/effect/boundary'
import {
  guestShareHandlers,
  guestShareOwnerProgram,
  guestShareRouteMapping,
} from '../../../../../../../server/effect/guest-shares'

/** The owner's decision on one guest suggestion (#409): used as their own draft, or dismissed. */
export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/guest-feedback/$feedbackId')({
  server: {
    handlers: {
      POST: async ({ request, params }) =>
        runWriteRequest(
          guestShareOwnerProgram(
            request,
            guestShareHandlers.decide(params.workspaceId, params.feedbackId)
          ),
          { request, mapping: guestShareRouteMapping(request) }
        ),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
