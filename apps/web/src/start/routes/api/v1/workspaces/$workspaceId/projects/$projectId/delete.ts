import { createFileRoute } from '@tanstack/solid-router'
import { withRequestScope } from '../../../../../../../../server/request-scope'
import type { ApiProjectDeleteResponse } from '@adea-ai/api-client'
import { Effect } from 'effect'

import { handleDesktopWorkspacePreflight } from '../../../../../../../../server/desktop-workspace'
import { runWriteRequest } from '../../../../../../../../server/effect/boundary'
import {
  guardWorkspaceRoute,
  resolveWorkspaceRoutePrincipal,
  WorkspaceRouteUnavailable,
} from '../../../../../../../../server/effect/workspace-route'
import { applicationManagementOperations } from '../../../../../../../../server/management-composition'
import { projectAgentRouteMapping } from '../../../../../../../../server/project-agent-request'
import { workspaceJsonResponse } from '../../../../../../../../server/workspace-response'

type Context = { params: { projectId: string; workspaceId: string } }

/** Soft-delete: the project leaves every listing; its rows and history stay. */
function post(request: Request, { params }: Context) {
  const { projectId, workspaceId } = params
  return runWriteRequest(
    Effect.gen(function* () {
      yield* guardWorkspaceRoute(request)
      const resolution = yield* resolveWorkspaceRoutePrincipal(request)
      const outcome = yield* Effect.promise(() =>
        applicationManagementOperations().projectDelete({
          principal: resolution.principal,
          projectId,
          workspaceId,
        })
      )
      if (!outcome.ok) return yield* Effect.fail(new WorkspaceRouteUnavailable())
      const payload: ApiProjectDeleteResponse = { deleted: true }
      return workspaceJsonResponse(payload, resolution, request)
    }),
    { request, mapping: projectAgentRouteMapping(request) }
  )
}

function options(request: Request) {
  return handleDesktopWorkspacePreflight(request)
}
export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/projects/$projectId/delete')({
  server: {
    handlers: {
      POST: ({ request, params }) => withRequestScope(() => post(request, { params })),
      OPTIONS: ({ request }) => withRequestScope(() => options(request)),
    },
  },
})
