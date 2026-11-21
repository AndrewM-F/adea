import { createFileRoute } from '@tanstack/solid-router'
import { withRequestScope } from '../../../../../server/request-scope'
import { Effect } from 'effect'

import { handleDesktopWorkspacePreflight } from '../../../../../server/desktop-workspace'
import { runWriteRequest } from '../../../../../server/effect/boundary'
import { WorkspaceRouteUnavailable } from '../../../../../server/effect/workspace-route'
import { applicationManagementOperations } from '../../../../../server/management-composition'
import {
  guardLifecycleRoute,
  lifecycleMapping,
  resolveLifecyclePrincipal,
} from '../../../../../server/workspace-lifecycle-request'
import { workspaceJsonResponse } from '../../../../../server/workspace-response'

function reopenProgram(request: Request, workspaceId: string) {
  return Effect.gen(function* () {
    yield* guardLifecycleRoute(request)
    const resolution = yield* resolveLifecyclePrincipal(request)
    const outcome = yield* Effect.promise(() =>
      applicationManagementOperations().workspaceReopen({
        principal: resolution.principal,
        workspaceId,
      })
    )
    if (!outcome.ok) return yield* Effect.fail(new WorkspaceRouteUnavailable())
    return workspaceJsonResponse({ workspace: outcome.value }, resolution, request)
  })
}

async function post(request: Request, workspaceId: string) {
  return runWriteRequest(reopenProgram(request, workspaceId), {
    request,
    mapping: lifecycleMapping(request, (cause) => {
      throw cause
    }),
  })
}

function options(request: Request) {
  return handleDesktopWorkspacePreflight(request)
}
export const Route = createFileRoute('/api/workspaces/$workspaceId/reopen')({
  server: {
    handlers: {
      POST: ({ request, params }) =>
        withRequestScope(async () => post(request, (await params).workspaceId)),
      OPTIONS: ({ request }) => withRequestScope(() => options(request)),
    },
  },
})
