import { createFileRoute } from '@tanstack/solid-router'
import { withRequestScope } from '../../../../../../../server/request-scope'
import { Effect } from 'effect'

import { handleDesktopWorkspacePreflight } from '../../../../../../../server/desktop-workspace'
import { runWriteRequest } from '../../../../../../../server/effect/boundary'
import {
  admitWorkspaceRoute,
  WorkspaceRouteInvalidRequest,
  WorkspaceRouteUnavailable,
} from '../../../../../../../server/effect/workspace-route'
import { applicationManagementOperations } from '../../../../../../../server/management-composition'
import { projectAgentRouteMapping } from '../../../../../../../server/project-agent-request'
import { workspaceJsonResponse } from '../../../../../../../server/workspace-response'
import { readJsonRequest } from '../../../../../../../server/bounded-request-body'

function post(request: Request, workspaceId: string) {
  return runWriteRequest(
    Effect.gen(function* () {
      const resolution = yield* admitWorkspaceRoute(request, 'workspace.update', workspaceId)
      const body = yield* Effect.tryPromise({
        try: () => readJsonRequest(request),
        catch: () => new WorkspaceRouteInvalidRequest(),
      })
      const projectIds = (body as Record<string, unknown>).projectIds
      if (
        !Array.isArray(projectIds) ||
        projectIds.some((id) => typeof id !== 'string' || !id.trim())
      ) {
        return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
      }
      const outcome = yield* Effect.promise(() =>
        applicationManagementOperations().projectReorder({
          principal: resolution.principal,
          projectIds,
          workspaceId,
        })
      )
      if (!outcome.ok) {
        if (outcome.failure.code === 'stale_revision')
          return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
        return yield* Effect.fail(new WorkspaceRouteUnavailable())
      }
      return workspaceJsonResponse(outcome.value, resolution, request)
    }),
    { request, mapping: projectAgentRouteMapping(request) }
  )
}

function options(request: Request) {
  return handleDesktopWorkspacePreflight(request)
}
export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/projects/reorder')({
  server: {
    handlers: {
      POST: ({ request, params }) => withRequestScope(() => post(request, params.workspaceId)),
      OPTIONS: ({ request }) => withRequestScope(() => options(request)),
    },
  },
})
