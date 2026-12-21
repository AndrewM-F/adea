import { createFileRoute } from '@tanstack/solid-router'
import { handleDesktopWorkspacePreflight } from '../../../../../../server/desktop-workspace'
import {
  runPromiseRequest,
  runRequest,
  runWriteRequest,
} from '../../../../../../server/effect/boundary'
import { projectAgentRouteMapping } from '../../../../../../server/project-agent-request'
import {
  agentModelProfileCreateProgram,
  agentModelProfileListProgram,
} from '../../../../../../server/agent-model-profile-programs'

export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/model-profiles')({
  server: {
    handlers: {
      GET: ({ request, params }) =>
        runPromiseRequest(request, () =>
          runRequest(agentModelProfileListProgram(request, params.workspaceId), {
            request,
            mapping: projectAgentRouteMapping(request),
          })
        ),
      POST: ({ request, params }) =>
        runPromiseRequest(request, () =>
          runWriteRequest(agentModelProfileCreateProgram(request, params.workspaceId), {
            request,
            mapping: projectAgentRouteMapping(request),
          })
        ),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
