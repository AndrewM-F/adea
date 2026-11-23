import { createFileRoute } from '@tanstack/solid-router'
import { runPromiseRequest, runWriteRequest } from '../../../../../../server/effect/boundary'
import { handleDesktopWorkspacePreflight } from '../../../../../../server/desktop-workspace'
import { projectAgentRouteMapping } from '../../../../../../server/project-agent-request'
import { projectListGet } from '../../../../../../server/project-list-handler'
import { authorizeWorkspace } from '../../../../../../server/workspace-authorization'
import { resolveWorkspacePrincipalAtEdge } from '../../../../../../server/workspace-principal-edge'
import { projectCreateProgram } from '../../../../../../server/project-route-programs'

async function get(request: Request, { params }: { params: { workspaceId: string } }) {
  const { workspaceId } = await params
  return projectListGet(request, workspaceId, {
    authorize: async (principal, permission, id, scope) =>
      (await authorizeWorkspace(principal, permission, id, scope)).allowed,
    resolvePrincipal: resolveWorkspacePrincipalAtEdge,
  })
}

async function post(request: Request, { params }: { params: { workspaceId: string } }) {
  const { workspaceId } = await params
  return runWriteRequest(projectCreateProgram(request, workspaceId), {
    request,
    mapping: projectAgentRouteMapping(request),
  })
}

function options(request: Request) {
  return handleDesktopWorkspacePreflight(request)
}
export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/projects')({
  server: {
    handlers: {
      GET: ({ request, params }) => runPromiseRequest(request, () => get(request, { params })),
      POST: ({ request, params }) => runPromiseRequest(request, () => post(request, { params })),
      OPTIONS: ({ request }) => runPromiseRequest(request, () => options(request)),
    },
  },
})
