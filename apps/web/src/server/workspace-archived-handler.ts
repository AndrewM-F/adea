import { listArchivedWorkspacesForOwner } from '@adea-ai/db'
import type { AgentHqDatabase } from '@adea-ai/db'
import type { ApiArchivedWorkspacesResponse } from '@adea-ai/api-client'
import { Effect } from 'effect'

import { runRequest } from './effect/boundary'
import { guardLifecycleRoute, lifecycleMapping, principalFrom } from './workspace-lifecycle-request'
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
    database(): AgentHqDatabase
    resolvePrincipal(request: Request): Promise<WorkspacePrincipalResolution | null>
  }>
) {
  return runRequest(archivedProgram(request, dependencies), {
    request,
    mapping: lifecycleMapping(request, (cause) => {
      throw cause
    }),
  })
}

function archivedProgram(
  request: Request,
  dependencies: Readonly<{
    database(): AgentHqDatabase
    resolvePrincipal(request: Request): Promise<WorkspacePrincipalResolution | null>
  }>
) {
  return Effect.gen(function* () {
    yield* guardLifecycleRoute(request)
    const resolution = yield* principalFrom(() => dependencies.resolvePrincipal(request))
    const workspaces = yield* Effect.promise(() =>
      listArchivedWorkspacesForOwner(dependencies.database(), resolution.principal)
    )
    const payload: ApiArchivedWorkspacesResponse = { workspaces }
    return workspaceJsonResponse(payload, resolution, request, {
      headers: { 'cache-control': 'no-store' },
    })
  })
}
