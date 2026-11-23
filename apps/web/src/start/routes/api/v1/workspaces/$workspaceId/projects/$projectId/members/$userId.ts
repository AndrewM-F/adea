import { createFileRoute } from '@tanstack/solid-router'
import { handleDesktopWorkspacePreflight } from '../../../../../../../../../server/desktop-workspace'
import {
  runWriteRequest,
  runPromiseRequest,
} from '../../../../../../../../../server/effect/boundary'
import { projectAgentRouteMapping } from '../../../../../../../../../server/project-agent-request'
import { workspaceInvalidRequestResponse } from '../../../../../../../../../server/workspace-response'
import {
  projectMemberSetProgram,
  projectMemberRemoveProgram,
} from '../../../../../../../../../server/project-route-programs'

type Params = Readonly<{ projectId: string; userId: string; workspaceId: string }>

function put(request: Request, params: Params) {
  return runWriteRequest(projectMemberSetProgram(request, params), {
    request,
    mapping: projectAgentRouteMapping(request),
  })
}

function remove(request: Request, params: Params) {
  return runWriteRequest(projectMemberRemoveProgram(request, params), {
    request,
    mapping: projectAgentRouteMapping(request),
  })
}

export const Route = createFileRoute(
  '/api/v1/workspaces/$workspaceId/projects/$projectId/members/$userId'
)({
  server: {
    handlers: {
      PUT: ({ request, params }) =>
        params?.workspaceId && params.projectId && params.userId
          ? runPromiseRequest(request, () => put(request, params))
          : workspaceInvalidRequestResponse(request),
      DELETE: ({ request, params }) =>
        params?.workspaceId && params.projectId && params.userId
          ? runPromiseRequest(request, () => remove(request, params))
          : workspaceInvalidRequestResponse(request),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
