import { createFileRoute } from '@tanstack/solid-router'

import { handleDesktopWorkspacePreflight } from '../../../../../server/desktop-workspace'
import { runRequest, runWriteRequest } from '../../../../../server/effect/boundary'
import {
  externalAgentAccountProgram,
  externalAgentHandlers,
  externalAgentRouteMapping,
} from '../../../../../server/effect/external-agents'

/** The person's links to agents that live with a provider (#387). */
export const Route = createFileRoute('/api/v1/account/external-agents')({
  server: {
    handlers: {
      GET: async ({ request }) =>
        runRequest(externalAgentAccountProgram(request, externalAgentHandlers.list), {
          request,
          mapping: externalAgentRouteMapping(request),
        }),
      POST: async ({ request }) =>
        runWriteRequest(externalAgentAccountProgram(request, externalAgentHandlers.create), {
          request,
          mapping: externalAgentRouteMapping(request),
        }),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
