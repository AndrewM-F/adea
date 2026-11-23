import type { RequestAuthority } from './effect/request-authority'
import type { WorkspaceRouteFailure } from './effect/workspace-route'
import { type AgentHqDatabase, listProjectsForUser } from '@adea-ai/db'
import type { UserPrincipalRef, WorkspacePermission } from '@adea-ai/types'
import { Effect } from 'effect'

import { provideRequestDatabase } from './database'
import { runRequest, settledStep } from './effect/boundary'
import { requestDatabaseClient } from './effect/database'
import { RuntimeConfig, type RuntimeEnvironment } from './effect/runtime-config'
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
export function projectListProgram(
  request: Request,
  workspaceId: string,
  dependencies: Readonly<{
    authorize(
      principal: UserPrincipalRef,
      permission: WorkspacePermission,
      workspaceId: string,
      options: Readonly<{ database: AgentHqDatabase }>
    ): Promise<boolean>
    resolvePrincipal(
      request: Request,
      options: Readonly<{ database: AgentHqDatabase; environment: RuntimeEnvironment }>
    ): Promise<WorkspacePrincipalResolution | null>
  }>
): Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority | RuntimeConfig> {
  return provideRequestDatabase(
    Effect.gen(function* () {
      yield* guardWorkspaceRoute(request)
      const client = yield* requestDatabaseClient
      const { environment } = yield* RuntimeConfig
      const resolution = yield* settledStep(() =>
        dependencies.resolvePrincipal(request, { database: client, environment })
      )
      if (!resolution) return yield* Effect.fail(new WorkspaceRouteUnauthenticated())
      const allowed = yield* Effect.promise(() =>
        dependencies.authorize(resolution.principal, 'workspace.read', workspaceId, {
          database: client,
        })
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
          client,
          workspaceId,
          resolution.principal,
          includeArchived === 'true' ? { includeArchived: true } : {}
        )
      )
      return workspaceJsonResponse(result, resolution, request, {
        headers: { 'cache-control': 'private, no-store' },
      })
    })
  )
}

export function projectListGet(
  request: Request,
  workspaceId: string,
  dependencies: Readonly<{
    authorize(
      principal: UserPrincipalRef,
      permission: WorkspacePermission,
      workspaceId: string,
      options: Readonly<{ database: AgentHqDatabase }>
    ): Promise<boolean>
    resolvePrincipal(
      request: Request,
      options: Readonly<{ database: AgentHqDatabase; environment: RuntimeEnvironment }>
    ): Promise<WorkspacePrincipalResolution | null>
  }>
): Promise<Response> {
  return runRequest(projectListProgram(request, workspaceId, dependencies), {
    request,
    mapping: projectAgentRouteMapping(request),
  })
}
