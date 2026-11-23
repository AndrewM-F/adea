import type { RuntimeConfig } from './effect/runtime-config'
import type { RequestAuthority } from './effect/request-authority'
import type { WorkspaceRouteFailure } from './effect/workspace-route'
import { listArchivedWorkspacesForOwner } from '@adea-ai/db'
import type { ApiArchivedWorkspacesResponse } from '@adea-ai/api-client'
import { Effect } from 'effect'

import { provideRequestDatabase } from './database'
import { runRequest } from './effect/boundary'
import { RequestDatabase } from './effect/database'
import {
  guardLifecycleRoute,
  lifecycleMapping,
  principalFrom,
  type PrincipalPorts,
} from './workspace-lifecycle-request'
import type { WorkspacePrincipalResolution } from './workspace-principal'
import { workspaceJsonResponse } from './workspace-response'

/**
 * The signed-in user's own archived workspaces, for discovery and durable reopen. The read is owner
 * scoped by `listArchivedWorkspacesForOwner`, so members, admins and other owners receive no archived
 * rows. It is not a role or permission change; reopen still runs its existing owner check.
 */
export async function workspaceArchivedGet(
  request: Request,
  dependencies: Readonly<{
    resolvePrincipal(
      request: Request,
      ports: PrincipalPorts
    ): Promise<WorkspacePrincipalResolution | null>
  }>
) {
  return runRequest(workspaceArchivedProgram(request, dependencies), {
    request,
    mapping: lifecycleMapping(request, (cause) => {
      throw cause
    }),
  })
}

export function workspaceArchivedProgram(
  request: Request,
  dependencies: Readonly<{
    resolvePrincipal(
      request: Request,
      ports: PrincipalPorts
    ): Promise<WorkspacePrincipalResolution | null>
  }>
): Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority | RuntimeConfig> {
  return provideRequestDatabase(
    Effect.gen(function* () {
      yield* guardLifecycleRoute(request)
      const resolution = yield* principalFrom((ports) =>
        dependencies.resolvePrincipal(request, ports)
      )
      const database = yield* RequestDatabase
      const workspaces = yield* database.use((db) =>
        listArchivedWorkspacesForOwner(db, resolution.principal)
      )
      const payload: ApiArchivedWorkspacesResponse = { workspaces }
      return workspaceJsonResponse(payload, resolution, request, {
        headers: { 'cache-control': 'no-store' },
      })
    })
  )
}
