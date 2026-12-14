import { createFileRoute } from '@tanstack/solid-router'

import { runWriteRequest } from '../../../../server/effect/boundary'
import {
  externalAgentMcpProgram,
  externalAgentRouteMapping,
} from '../../../../server/effect/external-agents'

/**
 * Adea's MCP server for agents that live with a provider (#387): one tool, `reply`. It speaks
 * Streamable HTTP with JSON answers and no server-sent stream, so GET is not offered.
 */
export const Route = createFileRoute('/api/mcp/external-agents')({
  server: {
    handlers: {
      POST: async ({ request }) =>
        runWriteRequest(externalAgentMcpProgram(request), {
          request,
          mapping: externalAgentRouteMapping(request),
        }),
      GET: () => new Response(null, { status: 405, headers: { allow: 'POST' } }),
      DELETE: () => new Response(null, { status: 405, headers: { allow: 'POST' } }),
    },
  },
})
