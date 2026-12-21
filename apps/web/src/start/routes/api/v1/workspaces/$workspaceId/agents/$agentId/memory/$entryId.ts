import { createFileRoute } from '@tanstack/solid-router'
import { handleDesktopWorkspacePreflight } from '../../../../../../../../../server/desktop-workspace'
import {
  runPromiseRequest,
  runWriteRequest,
} from '../../../../../../../../../server/effect/boundary'
import { projectAgentRouteMapping } from '../../../../../../../../../server/project-agent-request'
import {
  agentMemoryEditProgram,
  agentMemoryForgetProgram,
} from '../../../../../../../../../server/agent-memory-programs'

export const Route = createFileRoute(
  '/api/v1/workspaces/$workspaceId/agents/$agentId/memory/$entryId'
)({
  server: {
    handlers: {
      PATCH: ({ request, params }) =>
        runPromiseRequest(request, () =>
          runWriteRequest(agentMemoryEditProgram(request, params, params.entryId), {
            request,
            mapping: projectAgentRouteMapping(request),
          })
        ),
      DELETE: ({ request, params }) =>
        runPromiseRequest(request, () =>
          runWriteRequest(agentMemoryForgetProgram(request, params, params.entryId), {
            request,
            mapping: projectAgentRouteMapping(request),
          })
        ),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
