import { createFileRoute } from '@tanstack/solid-router'
import type { ApiProjectMemberRemoveResponse, ApiProjectMemberResponse } from '@adea-ai/api-client'
import { isProjectMemberRole } from '@adea-ai/db'
import { Effect } from 'effect'

import { handleDesktopWorkspacePreflight } from '../../../../../../../../../server/desktop-workspace'
import { runWriteRequest } from '../../../../../../../../../server/effect/boundary'
import {
  guardWorkspaceRoute,
  resolveWorkspaceRoutePrincipal,
  WorkspaceRouteInvalidRequest,
  WorkspaceRouteUnavailable,
} from '../../../../../../../../../server/effect/workspace-route'
import { applicationManagementOperations } from '../../../../../../../../../server/management-composition'
import { withRequestScope } from '../../../../../../../../../server/request-scope'
import { projectAgentRouteMapping } from '../../../../../../../../../server/project-agent-request'
import { isUuid } from '../../../../../../../../../server/sharing-request'
import {
  workspaceInvalidRequestResponse,
  workspaceJsonResponse,
} from '../../../../../../../../../server/workspace-response'
import { readJsonRequest } from '../../../../../../../../../server/bounded-request-body'

type Params = Readonly<{ projectId: string; userId: string; workspaceId: string }>

/** Owners and admins (`membership.manage`) list people on a project and set their role. */
const authorized = (request: Request, params: Params) =>
  Effect.gen(function* () {
    yield* guardWorkspaceRoute(request)
    const resolution = yield* resolveWorkspaceRoutePrincipal(request)
    if (!isUuid(params.projectId) || !isUuid(params.userId))
      return yield* Effect.fail(new WorkspaceRouteUnavailable())
    return resolution
  })

function put(request: Request, params: Params) {
  return runWriteRequest(
    Effect.gen(function* () {
      const resolution = yield* authorized(request, params)
      const body = yield* Effect.tryPromise({
        try: () => readJsonRequest(request),
        catch: () => new WorkspaceRouteInvalidRequest(),
      })
      const fields = body as Record<string, unknown>
      const role = fields.role
      if (
        !fields ||
        typeof fields !== 'object' ||
        Object.keys(fields).length !== 1 ||
        !isProjectMemberRole(role)
      )
        return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
      const outcome = yield* Effect.promise(() =>
        applicationManagementOperations().projectMemberSet({
          principal: resolution.principal,
          projectId: params.projectId,
          role,
          userId: params.userId,
          workspaceId: params.workspaceId,
        })
      )
      if (!outcome.ok) {
        if (outcome.failure.code === 'unavailable' || outcome.failure.code === 'forbidden')
          return yield* Effect.fail(new WorkspaceRouteUnavailable())
        return yield* Effect.die(new Error('Project member update failed'))
      }
      const payload: ApiProjectMemberResponse = { member: outcome.value }
      return workspaceJsonResponse(payload, resolution, request)
    }),
    { request, mapping: projectAgentRouteMapping(request) }
  )
}

function remove(request: Request, params: Params) {
  return runWriteRequest(
    Effect.gen(function* () {
      const resolution = yield* authorized(request, params)
      const outcome = yield* Effect.promise(() =>
        applicationManagementOperations().projectMemberRemove({
          principal: resolution.principal,
          projectId: params.projectId,
          userId: params.userId,
          workspaceId: params.workspaceId,
        })
      )
      if (!outcome.ok) {
        if (outcome.failure.code === 'unavailable' || outcome.failure.code === 'forbidden')
          return yield* Effect.fail(new WorkspaceRouteUnavailable())
        return yield* Effect.die(new Error('Project member removal failed'))
      }
      const payload: ApiProjectMemberRemoveResponse = { removed: outcome.value }
      return workspaceJsonResponse(payload, resolution, request)
    }),
    { request, mapping: projectAgentRouteMapping(request) }
  )
}

export const Route = createFileRoute(
  '/api/v1/workspaces/$workspaceId/projects/$projectId/members/$userId'
)({
  server: {
    handlers: {
      PUT: ({ request, params }) =>
        params?.workspaceId && params.projectId && params.userId
          ? withRequestScope(() => put(request, params))
          : workspaceInvalidRequestResponse(request),
      DELETE: ({ request, params }) =>
        params?.workspaceId && params.projectId && params.userId
          ? withRequestScope(() => remove(request, params))
          : workspaceInvalidRequestResponse(request),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
