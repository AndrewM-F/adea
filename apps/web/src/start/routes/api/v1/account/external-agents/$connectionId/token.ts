import { createFileRoute } from '@tanstack/solid-router'

import { handleDesktopWorkspacePreflight } from '../../../../../../../server/desktop-workspace'
import { runWriteRequest } from '../../../../../../../server/effect/boundary'
import {
  externalAgentAccountProgram,
  externalAgentHandlers,
  externalAgentRouteMapping,
} from '../../../../../../../server/effect/external-agents'

export const Route = createFileRoute('/api/v1/account/external-agents/$connectionId/token')({
  server: {
    handlers: {
      POST: async ({ request, params }) =>
        runWriteRequest(
          externalAgentAccountProgram(
            request,
            externalAgentHandlers.renewToken(params.connectionId)
          ),
          { request, mapping: externalAgentRouteMapping(request) }
        ),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
