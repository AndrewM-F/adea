import { createFileRoute } from '@tanstack/solid-router'
import { handleDesktopWorkspacePreflight } from '../../../../../../../server/desktop-workspace'
import {
  runRequest,
  runWriteRequest,
  runPromiseRequest,
} from '../../../../../../../server/effect/boundary'
import { projectAgentRouteMapping } from '../../../../../../../server/project-agent-request'
import {
  agentDetailProgram,
  agentRemoveProgram,
} from '../../../../../../../server/agent-route-programs'

type Context = { params: { agentId: string; workspaceId: string } }

function get(request: Request, { agentId, workspaceId }: Context['params']) {
  return runRequest(agentDetailProgram(request, { agentId, workspaceId }), {
    request,
    mapping: projectAgentRouteMapping(request),
  })
}

function remove(request: Request, { agentId, workspaceId }: Context['params']) {
  return runWriteRequest(agentRemoveProgram(request, { agentId, workspaceId }), {
    request,
    mapping: projectAgentRouteMapping(request),
  })
}
export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/agents/$agentId')({
  server: {
    handlers: {
      GET: ({ request, params }) => runPromiseRequest(request, () => get(request, params)),
      DELETE: ({ request, params }) => runPromiseRequest(request, () => remove(request, params)),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
