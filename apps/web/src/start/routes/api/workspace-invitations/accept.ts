import { createFileRoute } from '@tanstack/solid-router'
import type { ApiWorkspaceInvitationAcceptResponse } from '@adea-ai/api-client'
import { acceptWorkspaceInvitation, isInvitationToken } from '@adea-ai/db'
import { Effect } from 'effect'

import { applicationDatabase } from '../../../../server/database'
import { handleDesktopWorkspacePreflight } from '../../../../server/desktop-workspace'
import { runWriteRequest } from '../../../../server/effect/boundary'
import {
  WorkspaceRouteInvalidRequest,
  WorkspaceRouteUnauthenticated,
} from '../../../../server/effect/workspace-route'
import { withRequestScope } from '../../../../server/request-scope'
import { sharingErrorResponse } from '../../../../server/sharing-request'
import {
  guardLifecycleRoute,
  LifecycleCommandFailed,
  lifecycleMapping,
  readLifecycleBody,
  resolveLifecyclePrincipal,
} from '../../../../server/workspace-lifecycle-request'
import { workspaceJsonResponse } from '../../../../server/workspace-response'
import { readJsonRequest } from '../../../../server/bounded-request-body'

/**
 * Accept a workspace invitation (ADR 0012). Not scoped to a workspace: the
 * token names it. Requires a signed-in account whose provider email matches
 * the invitation; temporary guests are asked to sign in first. Every refusal
 * after authentication — unknown, expired, revoked, already used by someone
 * else, or another email — answers the same 404, so a token cannot be probed.
 */
function acceptProgram(request: Request) {
  return Effect.gen(function* () {
    yield* guardLifecycleRoute(request)
    const resolution = yield* resolveLifecyclePrincipal(request)
    if (resolution.temporary) return yield* Effect.fail(new WorkspaceRouteUnauthenticated())
    const body = (yield* readLifecycleBody(() => readJsonRequest(request))) as Record<
      string,
      unknown
    >
    if (
      !body ||
      typeof body !== 'object' ||
      Object.keys(body).length !== 1 ||
      !isInvitationToken(body.token)
    )
      return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
    const payload: ApiWorkspaceInvitationAcceptResponse = yield* Effect.tryPromise({
      try: () =>
        acceptWorkspaceInvitation(applicationDatabase(), resolution.principal, {
          email: resolution.email ?? null,
          token: body.token as string,
        }),
      catch: (cause) => new LifecycleCommandFailed({ cause, resolution }),
    })
    return workspaceJsonResponse(payload, resolution, request, {
      headers: { 'cache-control': 'no-store' },
    })
  })
}

async function post(request: Request) {
  return runWriteRequest(acceptProgram(request), {
    request,
    mapping: lifecycleMapping(request, (cause, resolution) =>
      sharingErrorResponse(cause, resolution, request)
    ),
  })
}

export const Route = createFileRoute('/api/workspace-invitations/accept')({
  server: {
    handlers: {
      POST: ({ request }) => withRequestScope(() => post(request)),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
