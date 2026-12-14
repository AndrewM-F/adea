import { createFileRoute } from '@tanstack/solid-router'

import { handleDesktopWorkspacePreflight } from '../../../../../../../server/desktop-workspace'
import { runRequest } from '../../../../../../../server/effect/boundary'
import {
  externalAgentAccountProgram,
  externalAgentHandlers,
  externalAgentRouteMapping,
} from '../../../../../../../server/effect/external-agents'

export const Route = createFileRoute('/api/v1/account/external-agents/$connectionId/subscriptions')(
  {
    server: {
      handlers: {
        GET: async ({ request, params }) =>
          runRequest(
            externalAgentAccountProgram(
              request,
              externalAgentHandlers.subscriptions(params.connectionId)
            ),
            { request, mapping: externalAgentRouteMapping(request) }
          ),
        OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
      },
    },
  }
)
