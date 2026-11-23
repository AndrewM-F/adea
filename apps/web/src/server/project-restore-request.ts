/**
 * The human project-restore request handler. Kept outside the file route so
 * the authenticated request path can be exercised with the route-flow DB
 * harness without loading the Solid router runtime.
 */
import { provideRequestDatabase } from './database'
import { WorkspaceRouteRefusal } from './effect/error-catalogue'
import type { ApiProjectResponse, ApiProjectRestoreInput } from '@adea-ai/api-client'
import { Effect } from 'effect'

import { readJsonRequest } from './bounded-request-body'
import { runWriteRequest } from './effect/boundary'
import type { RequestServices } from './effect/services'
import {
  guardWorkspaceRoute,
  resolveWorkspaceRoutePrincipal,
  WorkspaceRouteInvalidRequest,
  type WorkspaceRouteFailure,
  WorkspaceRouteUnavailable,
} from './effect/workspace-route'
import { requestManagementOperations } from './management-composition'
import { projectAgentRouteMapping } from './project-agent-request'
import { workspaceJsonResponse } from './workspace-response'

export type ProjectRestoreRequestContext = {
  params: { projectId: string; workspaceId: string }
}

/** The restore program for one resolved project in one workspace. */
export function restoreProjectProgram(
  request: Request,
  { projectId, workspaceId }: { projectId: string; workspaceId: string }
): Effect.Effect<Response, WorkspaceRouteFailure, RequestServices> {
  return provideRequestDatabase(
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
      const operations = yield* requestManagementOperations
      const outcome = yield* Effect.promise(() =>
        operations.projectPromote({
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
            new WorkspaceRouteRefusal({
              resolution,
              status: 409,
              body: { code: 'project_conflict', message: outcome.failure.message },
            })
          )
        return yield* Effect.fail(new WorkspaceRouteUnavailable())
      }
      const payload: ApiProjectResponse = { project: outcome.value }
      return workspaceJsonResponse(payload, resolution, request)
    })
  )
}

export async function restoreProjectRequest(
  request: Request,
  { params }: ProjectRestoreRequestContext
): Promise<Response> {
  const { projectId, workspaceId } = await params
  return runWriteRequest(restoreProjectProgram(request, { projectId, workspaceId }), {
    request,
    mapping: projectAgentRouteMapping(request),
  })
}
