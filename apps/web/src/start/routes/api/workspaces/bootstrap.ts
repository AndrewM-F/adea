import { createFileRoute } from '@tanstack/solid-router'
import { withRequestScope } from '../../../../server/request-scope'
import type { ApiWorkspaceBootstrapResponse } from '@adea-ai/api-client'
import { ensureBootstrapWorkspaces, getUserDisplayName } from '@adea-ai/db'
import { Effect } from 'effect'

import { applicationDatabase } from '../../../../server/database'
import {
  desktopTrustedOrigins,
  handleDesktopWorkspacePreflight,
  trustedDesktopWorkspaceRequest,
} from '../../../../server/desktop-workspace'
import { runWriteRequest } from '../../../../server/effect/boundary'
import { WorkspaceRouteUnavailable } from '../../../../server/effect/workspace-route'
import {
  authorizeLifecycle,
  guardLifecycleRoute,
  lifecycleMapping,
  resolveLifecyclePrincipal,
} from '../../../../server/workspace-lifecycle-request'
import { workspaceJsonResponse } from '../../../../server/workspace-response'

function isPersonalRootUnavailable(error: unknown) {
  return error instanceof Error && error.name === 'WorkspacePersonalRootUnavailableError'
}

function bootstrapProgram(request: Request) {
  return Effect.gen(function* () {
    yield* guardLifecycleRoute(request)
    const resolution = yield* resolveLifecyclePrincipal(request, { createTemporary: true })
    yield* authorizeLifecycle(resolution, 'workspace.create', null)

    // The bootstrap is replay-safe: a repeated call for the same principal
    // converges on the same protected Home instead of minting a second one.
    // A bootstrap that cannot establish exactly one protected personal root has
    // not provisioned Home. Fail closed instead of handing back a session whose
    // workspace list omits it. Any other failure is a defect.
    const workspaces = yield* Effect.tryPromise({
      try: () => ensureBootstrapWorkspaces(applicationDatabase(), resolution.principal),
      catch: (error) => error,
    }).pipe(
      Effect.catch((error) =>
        isPersonalRootUnavailable(error)
          ? Effect.fail(new WorkspaceRouteUnavailable())
          : Effect.die(error)
      )
    )
    const displayName = yield* Effect.promise(() =>
      getUserDisplayName(applicationDatabase(), resolution.principal)
    )

    // Home is the caller's own protected personal root. It is the only workspace
    // this entry may activate: any other workspace in the list is shared with
    // the caller and is never their active workspace.
    const payload: ApiWorkspaceBootstrapResponse = {
      activeWorkspace: workspaces.find((workspace) => workspace.isPersonal) ?? null,
      principal: {
        ...(displayName ? { displayName } : {}),
        temporary: resolution.temporary,
        userId: resolution.principal.userId,
      },
      sessionRotated: resolution.sessionRotated,
      ...(resolution.createdCredential &&
      trustedDesktopWorkspaceRequest(request, desktopTrustedOrigins())
        ? { temporaryCredential: resolution.createdCredential }
        : {}),
      workspaces,
    }
    return workspaceJsonResponse(payload, resolution, request, {
      headers: { 'cache-control': 'no-store' },
    })
  })
}

async function post(request: Request) {
  return runWriteRequest(bootstrapProgram(request), {
    request,
    mapping: lifecycleMapping(request, (cause) => {
      throw cause
    }),
  })
}

function options(request: Request) {
  return handleDesktopWorkspacePreflight(request)
}
export const Route = createFileRoute('/api/workspaces/bootstrap')({
  server: {
    handlers: {
      POST: ({ request }) => withRequestScope(() => post(request)),
      OPTIONS: ({ request }) => withRequestScope(() => options(request)),
    },
  },
})
