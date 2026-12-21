import { createFileRoute } from '@tanstack/solid-router'
import { handleDesktopWorkspacePreflight } from '../../../../../../../../server/desktop-workspace'
import { runPromiseRequest, runWriteRequest } from '../../../../../../../../server/effect/boundary'
import { projectAgentRouteMapping } from '../../../../../../../../server/project-agent-request'
import { agentModelProfilePickProgram } from '../../../../../../../../server/agent-model-profile-programs'

export const Route = createFileRoute(
  '/api/v1/workspaces/$workspaceId/agents/$agentId/model-profile'
)({
  server: {
    handlers: {
      PUT: ({ request, params }) =>
        runPromiseRequest(request, () =>
          runWriteRequest(agentModelProfilePickProgram(request, params), {
            request,
            mapping: projectAgentRouteMapping(request),
          })
        ),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
