import { createFileRoute } from '@tanstack/solid-router'
import type { ApiWorkspaceClaimResponse } from '@adea-ai/api-client'
import { claimTemporaryUserSessionForUser } from '@adea-ai/db'
import { Effect } from 'effect'

import { applicationDatabase } from '../../../../server/database'
import {
  desktopTrustedOrigins,
  handleDesktopWorkspacePreflight,
  trustedDesktopWorkspaceRequest,
} from '../../../../server/desktop-workspace'
import { runWriteRequest } from '../../../../server/effect/boundary'
import { withRequestScope } from '../../../../server/request-scope'
import {
  WorkspaceRouteUnauthenticated,
  WorkspaceRouteUnavailable,
} from '../../../../server/effect/workspace-route'
import {
  digestTemporaryCredential,
  parseTemporaryCredential,
} from '../../../../server/temporary-session'
import {
  guardLifecycleRoute,
  lifecycleMapping,
  resolveLifecyclePrincipal,
} from '../../../../server/workspace-lifecycle-request'
import { workspaceJsonResponse } from '../../../../server/workspace-response'

function claimProgram(request: Request) {
  return Effect.gen(function* () {
    yield* guardLifecycleRoute(request)
    if (!trustedDesktopWorkspaceRequest(request, desktopTrustedOrigins()))
      return yield* Effect.fail(new WorkspaceRouteUnavailable())

    const resolution = yield* resolveLifecyclePrincipal(request)
    if (resolution.temporary) return yield* Effect.fail(new WorkspaceRouteUnauthenticated())
    const credential = parseTemporaryCredential(request.headers.get('x-adea-temporary-session'))
    if (!credential) return yield* Effect.fail(new WorkspaceRouteUnavailable())

    // Any failure of the claim, its digest included, answers the same 404.
    yield* Effect.tryPromise({
      try: async () => {
        await claimTemporaryUserSessionForUser(applicationDatabase(), {
          credentialDigest: await digestTemporaryCredential(credential),
          target: resolution.principal,
        })
      },
      catch: () => new WorkspaceRouteUnavailable(),
    })
    const payload: ApiWorkspaceClaimResponse = { claimed: true }
    return workspaceJsonResponse(payload, resolution, request, {
      headers: { 'cache-control': 'no-store' },
    })
  })
}

async function post(request: Request) {
  return runWriteRequest(claimProgram(request), {
    request,
    mapping: lifecycleMapping(request, (cause) => {
      throw cause
    }),
  })
}

function options(request: Request) {
  return handleDesktopWorkspacePreflight(request)
}
export const Route = createFileRoute('/api/workspaces/claim')({
  server: {
    handlers: {
      POST: ({ request }) => withRequestScope(() => post(request)),
      OPTIONS: ({ request }) => withRequestScope(() => options(request)),
    },
  },
})
