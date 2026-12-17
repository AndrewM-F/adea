import { createFileRoute } from '@tanstack/solid-router'

import { handleDesktopWorkspacePreflight } from '../../../../../../../../server/desktop-workspace'
import { runWriteRequest } from '../../../../../../../../server/effect/boundary'
import {
  externalAgentBindingRouteMapping,
  externalAgentReplyProgram,
} from '../../../../../../../../server/effect/external-agent-bindings'

/** A bound external agent's reply, sealed by the link owner's desktop, posted as the agent (#387). */
export const Route = createFileRoute(
  '/api/v1/workspaces/$workspaceId/channels/$channelId/external-replies'
)({
  server: {
    handlers: {
      POST: async ({ request, params }) =>
        runWriteRequest(externalAgentReplyProgram(request, params), {
          request,
          mapping: externalAgentBindingRouteMapping(request),
        }),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
