import { createFileRoute } from '@tanstack/solid-router'
import { workspaceDeletionState } from '@adea-ai/db'
import { Effect } from 'effect'
import { applicationDatabase } from '../../../../../server/database'
import { resolveWorkspacePrincipal } from '../../../../../server/workspace-principal'
import { handleDesktopWorkspacePreflight } from '../../../../../server/desktop-workspace'
import { runRequest } from '../../../../../server/effect/boundary'
import {
  WorkspaceRouteInvalidRequest,
  WorkspaceRouteUnavailable,
} from '../../../../../server/effect/workspace-route'
import {
  guardLifecycleRoute,
  isWorkspaceUuid,
  lifecycleMapping,
  resolveLifecyclePrincipal,
} from '../../../../../server/workspace-lifecycle-request'
import { workspaceDeletionPost } from '../../../../../server/workspace-deletion-handler'
import { workspaceJsonResponse } from '../../../../../server/workspace-response'
import { withRequestScope } from '../../../../../server/request-scope'

function deletionStateProgram(request: Request, workspaceId: string) {
  return Effect.gen(function* () {
    yield* guardLifecycleRoute(request)
    const resolution = yield* resolveLifecyclePrincipal(request)
    if (!isWorkspaceUuid(workspaceId)) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
    const state = yield* Effect.promise(() =>
      workspaceDeletionState(applicationDatabase(), workspaceId, resolution.principal)
    )
    if (!state) return yield* Effect.fail(new WorkspaceRouteUnavailable())
    return workspaceJsonResponse({ workspaceId, state }, resolution, request, {
      headers: { 'cache-control': 'no-store' },
    })
  })
}

export const Route = createFileRoute('/api/workspaces/$workspaceId/delete')({
  server: {
    handlers: {
      GET: ({ request, params }) =>
        withRequestScope(() =>
          runRequest(deletionStateProgram(request, params.workspaceId), {
            request,
            mapping: lifecycleMapping(request, (cause) => {
              throw cause
            }),
          })
        ),
      POST: ({ request, params }) =>
        withRequestScope(() =>
          workspaceDeletionPost(request, params.workspaceId, {
            database: applicationDatabase,
            resolvePrincipal: resolveWorkspacePrincipal,
          })
        ),
      OPTIONS: ({ request }) => withRequestScope(() => handleDesktopWorkspacePreflight(request)),
    },
  },
})
