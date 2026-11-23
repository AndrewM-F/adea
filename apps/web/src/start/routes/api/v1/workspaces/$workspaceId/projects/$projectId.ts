import { createFileRoute } from '@tanstack/solid-router'
import { handleDesktopWorkspacePreflight } from '../../../../../../../server/desktop-workspace'
import {
  runRequest,
  runWriteRequest,
  runPromiseRequest,
} from '../../../../../../../server/effect/boundary'
import { projectAgentRouteMapping } from '../../../../../../../server/project-agent-request'
import { updateProjectRequest } from '../../../../../../../server/project-management-request'
import {
  projectDetailProgram,
  projectUpdateProgram,
} from '../../../../../../../server/project-route-programs'

type Context = { params: { projectId: string; workspaceId: string } }

function get(request: Request, { params }: Context) {
  return runRequest(projectDetailProgram(request, { params }), {
    request,
    mapping: projectAgentRouteMapping(request),
  })
}

/** Soft-archive: the project leaves the active listing; the restore flow brings it back. */
function remove(request: Request, { params }: Context) {
  return runWriteRequest(projectUpdateProgram(request, { params }), {
    request,
    mapping: projectAgentRouteMapping(request),
  })
}

function options(request: Request) {
  return handleDesktopWorkspacePreflight(request)
}
export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/projects/$projectId')({
  server: {
    handlers: {
      GET: ({ request, params }) => runPromiseRequest(request, () => get(request, { params })),
      PATCH: ({ request, params }) =>
        runPromiseRequest(request, () => updateProjectRequest(request, { params })),
      DELETE: ({ request, params }) =>
        runPromiseRequest(request, () => remove(request, { params })),
      OPTIONS: ({ request }) => runPromiseRequest(request, () => options(request)),
    },
  },
})
