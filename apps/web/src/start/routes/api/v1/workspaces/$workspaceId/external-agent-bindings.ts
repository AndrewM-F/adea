import { createFileRoute } from '@tanstack/solid-router'

import { handleDesktopWorkspacePreflight } from '../../../../../../server/desktop-workspace'
import { runWriteRequest } from '../../../../../../server/effect/boundary'
import {
  externalAgentBindProgram,
  externalAgentBindingRouteMapping,
} from '../../../../../../server/effect/external-agent-bindings'

/** Makes a workspace agent for one of the caller's external-agent links (#387). */
export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/external-agent-bindings')({
  server: {
    handlers: {
      POST: async ({ request, params }) =>
        runWriteRequest(externalAgentBindProgram(request, params.workspaceId), {
          request,
          mapping: externalAgentBindingRouteMapping(request),
        }),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
