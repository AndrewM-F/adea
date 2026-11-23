import { createFileRoute } from '@tanstack/solid-router'
import { handleDesktopWorkspacePreflight } from '../../../../../../server/desktop-workspace'
import {
  runRequest,
  runWriteRequest,
  runPromiseRequest,
} from '../../../../../../server/effect/boundary'
import { projectAgentRouteMapping } from '../../../../../../server/project-agent-request'
import { agentListProgram, agentCreateProgram } from '../../../../../../server/agent-route-programs'

function get(request: Request, workspaceId: string) {
  return runRequest(agentListProgram(request, workspaceId), {
    request,
    mapping: projectAgentRouteMapping(request),
  })
}

function post(request: Request, workspaceId: string) {
  return runWriteRequest(agentCreateProgram(request, workspaceId), {
    request,
    mapping: projectAgentRouteMapping(request),
  })
}
export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/agents')({
  server: {
    handlers: {
      GET: ({ request, params }) =>
        runPromiseRequest(request, () => get(request, params.workspaceId)),
      POST: ({ request, params }) =>
        runPromiseRequest(request, () => post(request, params.workspaceId)),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
