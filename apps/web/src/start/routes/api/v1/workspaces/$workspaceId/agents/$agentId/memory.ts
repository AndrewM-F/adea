import { createFileRoute } from '@tanstack/solid-router'
import { handleDesktopWorkspacePreflight } from '../../../../../../../../server/desktop-workspace'
import {
  runPromiseRequest,
  runRequest,
  runWriteRequest,
} from '../../../../../../../../server/effect/boundary'
import { projectAgentRouteMapping } from '../../../../../../../../server/project-agent-request'
import {
  agentMemoryReadProgram,
  agentMemorySaveProgram,
} from '../../../../../../../../server/agent-memory-programs'

export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/agents/$agentId/memory')({
  server: {
    handlers: {
      GET: ({ request, params }) =>
        runPromiseRequest(request, () =>
          runRequest(agentMemoryReadProgram(request, params), {
            request,
            mapping: projectAgentRouteMapping(request),
          })
        ),
      POST: ({ request, params }) =>
        runPromiseRequest(request, () =>
          runWriteRequest(agentMemorySaveProgram(request, params), {
            request,
            mapping: projectAgentRouteMapping(request),
          })
        ),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
