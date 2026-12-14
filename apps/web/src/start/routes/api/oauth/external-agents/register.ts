import { createFileRoute } from '@tanstack/solid-router'

import { runWriteRequest } from '../../../../../server/effect/boundary'
import {
  externalAgentOAuthProgram,
  externalAgentRouteMapping,
} from '../../../../../server/effect/external-agents'

/** OAuth for provider connectors signing in to Adea's MCP server (#387). */
export const Route = createFileRoute('/api/oauth/external-agents/register')({
  server: {
    handlers: {
      POST: async ({ request }) =>
        runWriteRequest(externalAgentOAuthProgram(request, 'register'), {
          request,
          mapping: externalAgentRouteMapping(request),
        }),
    },
  },
})
