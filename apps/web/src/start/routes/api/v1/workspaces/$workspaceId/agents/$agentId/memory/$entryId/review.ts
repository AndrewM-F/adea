import { createFileRoute } from '@tanstack/solid-router'
import { handleDesktopWorkspacePreflight } from '../../../../../../../../../../server/desktop-workspace'
import {
  runPromiseRequest,
  runWriteRequest,
} from '../../../../../../../../../../server/effect/boundary'
import { projectAgentRouteMapping } from '../../../../../../../../../../server/project-agent-request'
import { agentMemoryReviewProgram } from '../../../../../../../../../../server/agent-memory-programs'

export const Route = createFileRoute(
  '/api/v1/workspaces/$workspaceId/agents/$agentId/memory/$entryId/review'
)({
  server: {
    handlers: {
      POST: ({ request, params }) =>
        runPromiseRequest(request, () =>
          runWriteRequest(agentMemoryReviewProgram(request, params, params.entryId), {
            request,
            mapping: projectAgentRouteMapping(request),
          })
        ),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
