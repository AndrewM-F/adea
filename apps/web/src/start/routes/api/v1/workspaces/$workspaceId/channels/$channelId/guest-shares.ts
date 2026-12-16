import { createFileRoute } from '@tanstack/solid-router'

import { handleDesktopWorkspacePreflight } from '../../../../../../../../server/desktop-workspace'
import { runRequest, runWriteRequest } from '../../../../../../../../server/effect/boundary'
import {
  guestShareHandlers,
  guestShareOwnerProgram,
  guestShareRouteMapping,
} from '../../../../../../../../server/effect/guest-shares'

/** The owner's guest links for one conversation (#409); off unless the deployment enables them. */
export const Route = createFileRoute(
  '/api/v1/workspaces/$workspaceId/channels/$channelId/guest-shares'
)({
  server: {
    handlers: {
      GET: async ({ request, params }) =>
        runRequest(
          guestShareOwnerProgram(
            request,
            guestShareHandlers.list(params.workspaceId, params.channelId)
          ),
          { request, mapping: guestShareRouteMapping(request) }
        ),
      POST: async ({ request, params }) =>
        runWriteRequest(
          guestShareOwnerProgram(
            request,
            guestShareHandlers.create(params.workspaceId, params.channelId),
            { workspaceId: params.workspaceId, channelId: params.channelId }
          ),
          { request, mapping: guestShareRouteMapping(request) }
        ),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
