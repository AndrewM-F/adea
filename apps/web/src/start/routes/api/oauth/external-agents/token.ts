import { createFileRoute } from '@tanstack/solid-router'

import { runWriteRequest } from '../../../../../server/effect/boundary'
import {
  externalAgentOAuthProgram,
  externalAgentRouteMapping,
} from '../../../../../server/effect/external-agents'

/** OAuth for provider connectors signing in to Adea's MCP server (#387). */
export const Route = createFileRoute('/api/oauth/external-agents/token')({
  server: {
    handlers: {
      POST: async ({ request }) =>
        runWriteRequest(externalAgentOAuthProgram(request, 'token'), {
          request,
          mapping: externalAgentRouteMapping(request),
        }),
    },
  },
})
