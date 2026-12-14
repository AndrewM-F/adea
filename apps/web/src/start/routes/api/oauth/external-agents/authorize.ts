import { createFileRoute } from '@tanstack/solid-router'

import { runRequest, runWriteRequest } from '../../../../../server/effect/boundary'
import {
  externalAgentOAuthProgram,
  externalAgentRouteMapping,
} from '../../../../../server/effect/external-agents'

/** OAuth for provider connectors signing in to Adea's MCP server (#387). */
export const Route = createFileRoute('/api/oauth/external-agents/authorize')({
  server: {
    handlers: {
      GET: async ({ request }) =>
        runRequest(externalAgentOAuthProgram(request, 'authorize'), {
          request,
          mapping: externalAgentRouteMapping(request),
        }),
      POST: async ({ request }) =>
        runWriteRequest(externalAgentOAuthProgram(request, 'authorize'), {
          request,
          mapping: externalAgentRouteMapping(request),
        }),
    },
  },
})
