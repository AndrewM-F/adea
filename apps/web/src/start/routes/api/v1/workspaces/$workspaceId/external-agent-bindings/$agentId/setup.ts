import { createFileRoute } from '@tanstack/solid-router'

import { handleDesktopWorkspacePreflight } from '../../../../../../../../server/desktop-workspace'
import { runWriteRequest } from '../../../../../../../../server/effect/boundary'
import {
  externalAgentBindingRouteMapping,
  externalAgentSetupProgram,
} from '../../../../../../../../server/effect/external-agent-bindings'

/** The link's owner finished the provider's side of a bound external agent (#387). */
export const Route = createFileRoute(
  '/api/v1/workspaces/$workspaceId/external-agent-bindings/$agentId/setup'
)({
  server: {
    handlers: {
      POST: async ({ request, params }) =>
        runWriteRequest(externalAgentSetupProgram(request, params), {
          request,
          mapping: externalAgentBindingRouteMapping(request),
        }),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
