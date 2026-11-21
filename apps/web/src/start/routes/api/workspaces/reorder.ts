import { createFileRoute } from '@tanstack/solid-router'
import { reorderWorkspaces } from '@adea-ai/db'
import { Effect } from 'effect'

import { applicationDatabase } from '../../../../server/database'
import { handleDesktopWorkspacePreflight } from '../../../../server/desktop-workspace'
import { runWriteRequest } from '../../../../server/effect/boundary'
import { WorkspaceRouteInvalidRequest } from '../../../../server/effect/workspace-route'
import {
  guardLifecycleRoute,
  LifecycleRefusal,
  lifecycleMapping,
  readLifecycleBody,
  resolveLifecyclePrincipal,
} from '../../../../server/workspace-lifecycle-request'
import { parseWorkspaceOrder } from '../../../../server/workspace-request'
import { workspaceJsonResponse } from '../../../../server/workspace-response'
import { withRequestScope } from '../../../../server/request-scope'
import { readJsonRequest } from '../../../../server/bounded-request-body'

function isOrderConflict(error: unknown) {
  return error instanceof Error && error.message === 'Workspace order conflict'
}

function reorderProgram(request: Request) {
  return Effect.gen(function* () {
    yield* guardLifecycleRoute(request)
    const resolution = yield* resolveLifecyclePrincipal(request)
    const body = yield* readLifecycleBody(() => readJsonRequest(request))
    const ids = parseWorkspaceOrder(body)
    if (!ids) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
    // Only an order conflict is answered; any other failure is a defect and rethrows unchanged.
    const workspaces = yield* Effect.tryPromise({
      try: () => reorderWorkspaces(applicationDatabase(), resolution.principal, ids),
      catch: (cause) => cause,
    }).pipe(
      Effect.catch((cause) =>
        isOrderConflict(cause)
          ? Effect.fail(
              new LifecycleRefusal({
                body: {
                  code: 'workspace_order_conflict',
                  message: 'Your workspace list changed. Refresh it and try again.',
                },
                resolution,
                status: 409,
              })
            )
          : Effect.die(cause)
      )
    )
    return workspaceJsonResponse(workspaces, resolution, request, {
      headers: { 'cache-control': 'private, no-store' },
    })
  })
}

async function post(request: Request) {
  return runWriteRequest(reorderProgram(request), {
    request,
    mapping: lifecycleMapping(request, (cause) => {
      throw cause
    }),
  })
}

function options(request: Request) {
  return handleDesktopWorkspacePreflight(request)
}
export const Route = createFileRoute('/api/workspaces/reorder')({
  server: {
    handlers: {
      POST: ({ request }) => withRequestScope(() => post(request)),
      OPTIONS: ({ request }) => withRequestScope(() => options(request)),
    },
  },
})
