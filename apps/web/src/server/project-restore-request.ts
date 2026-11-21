/**
 * The human project-restore request handler. Kept outside the file route so
 * the authenticated request path can be exercised with the route-flow DB
 * harness without loading the Solid router runtime.
 */
import type { ApiProjectResponse, ApiProjectRestoreInput } from '@adea-ai/api-client'
import { Effect } from 'effect'

import { readJsonRequest } from './bounded-request-body'
import { runWriteRequest } from './effect/boundary'
import {
  guardWorkspaceRoute,
  resolveWorkspaceRoutePrincipal,
  WorkspaceRouteInvalidRequest,
  WorkspaceRouteUnavailable,
} from './effect/workspace-route'
import { applicationManagementOperations } from './management-composition'
import { projectAgentRouteMapping, ProjectRestoreConflict } from './project-agent-request'
import { workspaceJsonResponse } from './workspace-response'

export type ProjectRestoreRequestContext = {
  params: { projectId: string; workspaceId: string }
}

export async function restoreProjectRequest(
  request: Request,
  { params }: ProjectRestoreRequestContext
): Promise<Response> {
  const { projectId, workspaceId } = await params
  return runWriteRequest(
    Effect.gen(function* () {
      yield* guardWorkspaceRoute(request)
      const resolution = yield* resolveWorkspaceRoutePrincipal(request)
      const body = yield* Effect.tryPromise({
        try: () => readJsonRequest(request),
        catch: () => new WorkspaceRouteInvalidRequest(),
      })
      if (body === null || typeof body !== 'object' || Array.isArray(body))
        return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
      const candidate = body as Record<string, unknown>
      const expectedVersion = candidate.expectedVersion
      const input: ApiProjectRestoreInput | null =
        candidate.confirmed === true &&
        typeof expectedVersion === 'number' &&
        Number.isSafeInteger(expectedVersion) &&
        expectedVersion >= 1
          ? { confirmed: true, expectedVersion }
          : null
      if (!input) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
      const outcome = yield* Effect.promise(() =>
        applicationManagementOperations().projectPromote({
          confirmed: input.confirmed,
          expectedVersion: input.expectedVersion,
          principal: resolution.principal,
          projectId,
          workspaceId,
        })
      )
      if (!outcome.ok) {
        if (outcome.failure.code === 'stale_revision' || outcome.failure.code === 'conflict')
          return yield* Effect.fail(
            new ProjectRestoreConflict({ message: outcome.failure.message, resolution })
          )
        return yield* Effect.fail(new WorkspaceRouteUnavailable())
      }
      const payload: ApiProjectResponse = { project: outcome.value }
      return workspaceJsonResponse(payload, resolution, request)
    }),
    { request, mapping: projectAgentRouteMapping(request) }
  )
}
