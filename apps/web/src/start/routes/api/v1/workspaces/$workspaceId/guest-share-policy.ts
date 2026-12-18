import { createFileRoute } from '@tanstack/solid-router'

import { handleDesktopWorkspacePreflight } from '../../../../../../server/desktop-workspace'
import { runRequest, runWriteRequest } from '../../../../../../server/effect/boundary'
import {
  guestShareHandlers,
  guestShareOwnerProgram,
  guestShareRouteMapping,
} from '../../../../../../server/effect/guest-shares'

/** A workspace's guest link switch and audit trail (#409 F5), for its owners and admins. */
export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/guest-share-policy')({
  server: {
    handlers: {
      GET: async ({ request, params }) =>
        runRequest(guestShareOwnerProgram(request, guestShareHandlers.policy(params.workspaceId)), {
          request,
          mapping: guestShareRouteMapping(request),
        }),
      POST: async ({ request, params }) =>
        runWriteRequest(
          guestShareOwnerProgram(request, guestShareHandlers.setPolicy(params.workspaceId)),
          { request, mapping: guestShareRouteMapping(request) }
        ),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
