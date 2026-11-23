import { createFileRoute } from '@tanstack/solid-router'
import { handleDesktopWorkspacePreflight } from '../../../../../../../../server/desktop-workspace'
import { runWriteRequest, runPromiseRequest } from '../../../../../../../../server/effect/boundary'
import { projectAgentRouteMapping } from '../../../../../../../../server/project-agent-request'
import { agentProjectProgram } from '../../../../../../../../server/agent-route-programs'

function post(
  request: Request,
  { agentId, workspaceId }: { agentId: string; workspaceId: string }
) {
  return runWriteRequest(agentProjectProgram(request, { agentId, workspaceId }), {
    request,
    mapping: projectAgentRouteMapping(request),
  })
}
export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/agents/$agentId/project')({
  server: {
    handlers: {
      POST: ({ request, params }) => runPromiseRequest(request, () => post(request, params)),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
