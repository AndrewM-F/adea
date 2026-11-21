import type { AgentHqDatabase } from '@adea-ai/db'
import { listProjectsForUser } from '@adea-ai/db'
import type { UserPrincipalRef, WorkspacePermission } from '@adea-ai/types'
import { Effect } from 'effect'

import { runRequest, settledStep } from './effect/boundary'
import {
  guardWorkspaceRoute,
  WorkspaceRouteInvalidRequest,
  WorkspaceRouteUnauthenticated,
  WorkspaceRouteUnavailable,
} from './effect/workspace-route'
import { projectAgentRouteMapping } from './project-agent-request'
import type { WorkspacePrincipalResolution } from './workspace-principal'
import { workspaceJsonResponse } from './workspace-response'

/**
 * The projects a caller may read in one workspace. Active projects only by default, so the sidebar's
 * list is unchanged. `includeArchived=true` lists archived projects beside them for the explicit
 * restore flow; visibility is the same project access scope either way, so a members-only project
 * stays hidden from anyone who is not on it. Any other query parameter or value is refused.
 */
export function projectListGet(
  request: Request,
  workspaceId: string,
  dependencies: Readonly<{
    authorize(
      principal: UserPrincipalRef,
      permission: WorkspacePermission,
      workspaceId: string
    ): Promise<boolean>
    database(): AgentHqDatabase
    resolvePrincipal(request: Request): Promise<WorkspacePrincipalResolution | null>
  }>
): Promise<Response> {
  return runRequest(
    Effect.gen(function* () {
      yield* guardWorkspaceRoute(request)
      const resolution = yield* settledStep(() => dependencies.resolvePrincipal(request))
      if (!resolution) return yield* Effect.fail(new WorkspaceRouteUnauthenticated())
      const allowed = yield* Effect.promise(() =>
        dependencies.authorize(resolution.principal, 'workspace.read', workspaceId)
      )
      if (!allowed) return yield* Effect.fail(new WorkspaceRouteUnavailable())
      const query = new URL(request.url).searchParams
      const includeArchived = query.get('includeArchived')
      if (
        [...query.keys()].some((key) => key !== 'includeArchived') ||
        (includeArchived !== null && includeArchived !== 'true' && includeArchived !== 'false')
      )
        return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
      const result = yield* Effect.promise(() =>
        listProjectsForUser(
          dependencies.database(),
          workspaceId,
          resolution.principal,
          includeArchived === 'true' ? { includeArchived: true } : {}
        )
      )
      return workspaceJsonResponse(result, resolution, request, {
        headers: { 'cache-control': 'private, no-store' },
      })
    }),
    { request, mapping: projectAgentRouteMapping(request) }
  )
}
