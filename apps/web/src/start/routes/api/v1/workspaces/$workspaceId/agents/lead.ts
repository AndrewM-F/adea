import { createFileRoute } from '@tanstack/solid-router'
import { handleDesktopWorkspacePreflight } from '../../../../../../../server/desktop-workspace'
import {
  runRequest,
  runWriteRequest,
  runPromiseRequest,
} from '../../../../../../../server/effect/boundary'
import { projectAgentRouteMapping } from '../../../../../../../server/project-agent-request'
import { agentLeadProgram } from '../../../../../../../server/agent-route-programs'

function handle(request: Request, workspaceId: string, provision: boolean) {
  const program = agentLeadProgram(request, workspaceId, provision)
  const options = { request, mapping: projectAgentRouteMapping(request) }
  return provision ? runWriteRequest(program, options) : runRequest(program, options)
}

export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/agents/lead')({
  server: {
    handlers: {
      GET: ({ request, params }) =>
        runPromiseRequest(request, () => handle(request, params.workspaceId, false)),
      POST: ({ request, params }) =>
        runPromiseRequest(request, () => handle(request, params.workspaceId, true)),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
