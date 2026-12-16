import { createFileRoute } from '@tanstack/solid-router'

import { handleDesktopWorkspacePreflight } from '../../../../../../../server/desktop-workspace'
import { runWriteRequest } from '../../../../../../../server/effect/boundary'
import {
  guestShareHandlers,
  guestShareOwnerProgram,
  guestShareRouteMapping,
} from '../../../../../../../server/effect/guest-shares'

/** Stops one guest link at once (#409). */
export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/guest-shares/$shareId')({
  server: {
    handlers: {
      DELETE: async ({ request, params }) =>
        runWriteRequest(
          guestShareOwnerProgram(
            request,
            guestShareHandlers.revoke(params.workspaceId, params.shareId)
          ),
          { request, mapping: guestShareRouteMapping(request) }
        ),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
