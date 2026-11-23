import { createFileRoute } from '@tanstack/solid-router'
import { handleDesktopWorkspacePreflight } from '../../../../../../../../server/desktop-workspace'
import { runWriteRequest, runPromiseRequest } from '../../../../../../../../server/effect/boundary'
import { projectAgentRouteMapping } from '../../../../../../../../server/project-agent-request'
import { agentPresentationProgram } from '../../../../../../../../server/agent-route-programs'

function patch(
  request: Request,
  { agentId, workspaceId }: { agentId: string; workspaceId: string }
) {
  return runWriteRequest(agentPresentationProgram(request, { agentId, workspaceId }), {
    request,
    mapping: projectAgentRouteMapping(request),
  })
}
export const Route = createFileRoute(
  '/api/v1/workspaces/$workspaceId/agents/$agentId/presentation'
)({
  server: {
    handlers: {
      PATCH: ({ request, params }) => runPromiseRequest(request, () => patch(request, params)),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
