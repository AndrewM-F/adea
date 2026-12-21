import { createFileRoute } from '@tanstack/solid-router'
import { handleDesktopWorkspacePreflight } from '../../../../../../../server/desktop-workspace'
import { runPromiseRequest, runWriteRequest } from '../../../../../../../server/effect/boundary'
import { projectAgentRouteMapping } from '../../../../../../../server/project-agent-request'
import {
  agentModelProfileDeleteProgram,
  agentModelProfileUpdateProgram,
} from '../../../../../../../server/agent-model-profile-programs'

export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/model-profiles/$profileId')({
  server: {
    handlers: {
      PATCH: ({ request, params }) =>
        runPromiseRequest(request, () =>
          runWriteRequest(
            agentModelProfileUpdateProgram(request, params.workspaceId, params.profileId),
            {
              request,
              mapping: projectAgentRouteMapping(request),
            }
          )
        ),
      DELETE: ({ request, params }) =>
        runPromiseRequest(request, () =>
          runWriteRequest(
            agentModelProfileDeleteProgram(request, params.workspaceId, params.profileId),
            {
              request,
              mapping: projectAgentRouteMapping(request),
            }
          )
        ),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
