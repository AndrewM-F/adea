/**
 * The human project-update request handler (M14.03.1, #1215).
 *
 * The route module wraps this in its router/request-scope boundary; keeping the
 * handler in a plain server module lets the route-flow lane exercise the
 * genuine desktop authentication, body parsing and shared management
 * composition without the solid-router runtime (the same pattern as
 * `account-directory-request.ts`).
 */
import { provideRequestDatabase } from './database'
import type { ApiProjectResponse, ApiProjectUpdateInput } from '@adea-ai/api-client'
import { isProjectSourceKind } from '@adea-ai/db'
import { isWorkspaceAccent } from '@adea-ai/types'
import { Effect } from 'effect'

import { readJsonRequest } from './bounded-request-body'
import { runWriteRequest } from './effect/boundary'
import {
  guardWorkspaceRoute,
  resolveWorkspaceRoutePrincipal,
  WorkspaceRouteInvalidRequest,
  WorkspaceRouteUnavailable,
} from './effect/workspace-route'
import { requestManagementOperations } from './management-composition'
import { projectAgentRouteMapping } from './project-agent-request'
import { workspaceJsonResponse } from './workspace-response'

export type ProjectRequestContext = {
  params: { projectId: string; workspaceId: string }
}

export async function updateProjectRequest(
  request: Request,
  { params }: ProjectRequestContext
): Promise<Response> {
  const { projectId, workspaceId } = await params
  return runWriteRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        yield* guardWorkspaceRoute(request)
        const resolution = yield* resolveWorkspaceRoutePrincipal(request)
        const body = yield* Effect.tryPromise({
          try: () => readJsonRequest(request),
          catch: () => new WorkspaceRouteInvalidRequest(),
        })
        // `request.json()` may legally return null, an array or a primitive; only a
        // plain object can carry the update fields. Reject the rest before any
        // property check so `in` can never throw on a non-object candidate.
        if (body === null || typeof body !== 'object' || Array.isArray(body))
          return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
        const candidate = body as Record<string, unknown>
        const input: ApiProjectUpdateInput = {}
        for (const field of ['iconKey', 'name'] as const) {
          if (!(field in candidate)) continue
          const value = candidate[field]
          if (typeof value !== 'string')
            return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
          Object.assign(input, { [field]: value.trim() })
        }
        if ('accent' in candidate) {
          // A project paints with a theme accent or a custom `#rrggbb`, exactly as a
          // workspace does; null returns it to the workspace accent.
          const accent = candidate.accent
          if (accent !== null && !isWorkspaceAccent(accent))
            return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
          Object.assign(input, { accent })
        }
        if ('sourceKind' in candidate) {
          if (!isProjectSourceKind(candidate.sourceKind))
            return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
          Object.assign(input, { sourceKind: candidate.sourceKind })
        }
        if (
          Object.keys(input).length === 0 ||
          input.name === '' ||
          input.iconKey === '' ||
          (input.name?.length ?? 0) > 80 ||
          (input.iconKey?.length ?? 0) > 80
        ) {
          return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
        }
        const operations = yield* requestManagementOperations
        const outcome = yield* Effect.promise(() =>
          operations.projectUpdate({
            ...(input.accent !== undefined ? { accent: input.accent } : {}),
            ...(input.iconKey !== undefined ? { iconKey: input.iconKey } : {}),
            ...(input.name !== undefined ? { name: input.name } : {}),
            principal: resolution.principal,
            projectId,
            ...(input.sourceKind !== undefined ? { sourceKind: input.sourceKind } : {}),
            workspaceId,
          })
        )
        if (!outcome.ok) {
          if (outcome.failure.code === 'unavailable' || outcome.failure.code === 'forbidden')
            return yield* Effect.fail(new WorkspaceRouteUnavailable())
          return yield* Effect.die(new Error('Project update failed'))
        }
        const payload: ApiProjectResponse = { project: outcome.value }
        return workspaceJsonResponse(payload, resolution, request)
      })
    ),
    { request, mapping: projectAgentRouteMapping(request) }
  )
}
