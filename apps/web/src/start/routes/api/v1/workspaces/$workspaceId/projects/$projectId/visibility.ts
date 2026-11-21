import { createFileRoute } from '@tanstack/solid-router'
import type { ApiProjectResponse } from '@adea-ai/api-client'
import { isProjectVisibility } from '@adea-ai/db'
import { Effect } from 'effect'

import { handleDesktopWorkspacePreflight } from '../../../../../../../../server/desktop-workspace'
import { runWriteRequest } from '../../../../../../../../server/effect/boundary'
import {
  guardWorkspaceRoute,
  resolveWorkspaceRoutePrincipal,
  WorkspaceRouteInvalidRequest,
  WorkspaceRouteUnavailable,
} from '../../../../../../../../server/effect/workspace-route'
import { applicationManagementOperations } from '../../../../../../../../server/management-composition'
import { withRequestScope } from '../../../../../../../../server/request-scope'
import { projectAgentRouteMapping } from '../../../../../../../../server/project-agent-request'
import { isUuid } from '../../../../../../../../server/sharing-request'
import {
  workspaceInvalidRequestResponse,
  workspaceJsonResponse,
} from '../../../../../../../../server/workspace-response'
import { readJsonRequest } from '../../../../../../../../server/bounded-request-body'

/** Owners and admins (`membership.manage`) decide who can see a project. */
function patch(request: Request, workspaceId: string, projectId: string) {
  return runWriteRequest(
    Effect.gen(function* () {
      yield* guardWorkspaceRoute(request)
      const resolution = yield* resolveWorkspaceRoutePrincipal(request)
      if (!isUuid(projectId)) return yield* Effect.fail(new WorkspaceRouteUnavailable())
      const body = yield* Effect.tryPromise({
        try: () => readJsonRequest(request),
        catch: () => new WorkspaceRouteInvalidRequest(),
      })
      const fields = body as Record<string, unknown>
      const visibility = fields.visibility
      if (
        !fields ||
        typeof fields !== 'object' ||
        Object.keys(fields).length !== 1 ||
        !isProjectVisibility(visibility)
      )
        return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
      const outcome = yield* Effect.promise(() =>
        applicationManagementOperations().projectVisibilitySet({
          principal: resolution.principal,
          projectId,
          visibility,
          workspaceId,
        })
      )
      if (!outcome.ok) {
        if (outcome.failure.code === 'unavailable' || outcome.failure.code === 'forbidden')
          return yield* Effect.fail(new WorkspaceRouteUnavailable())
        return yield* Effect.die(new Error('Project visibility update failed'))
      }
      const payload: ApiProjectResponse = { project: outcome.value }
      return workspaceJsonResponse(payload, resolution, request)
    }),
    { request, mapping: projectAgentRouteMapping(request) }
  )
}

export const Route = createFileRoute(
  '/api/v1/workspaces/$workspaceId/projects/$projectId/visibility'
)({
  server: {
    handlers: {
      PATCH: ({ request, params }) =>
        params?.workspaceId && params.projectId
          ? withRequestScope(() => patch(request, params.workspaceId, params.projectId))
          : workspaceInvalidRequestResponse(request),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
