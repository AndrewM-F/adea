import { WorkspaceRouteCommandFailed } from '../../../../server/effect/error-catalogue'
import { createFileRoute } from '@tanstack/solid-router'
import type { ApiWorkspaceInvitationAcceptResponse } from '@adea-ai/api-client'
import { acceptWorkspaceInvitation, isInvitationToken } from '@adea-ai/db'
import { Effect } from 'effect'

import { provideRequestDatabase } from '../../../../server/database'
import { RequestDatabase } from '../../../../server/effect/database'
import { handleDesktopWorkspacePreflight } from '../../../../server/desktop-workspace'
import { runWriteRequest } from '../../../../server/effect/boundary'
import {
  WorkspaceRouteInvalidRequest,
  WorkspaceRouteUnauthenticated,
} from '../../../../server/effect/workspace-route'
import { sharingErrorResponse } from '../../../../server/sharing-request'
import {
  guardLifecycleRoute,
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
    const database = yield* RequestDatabase
    const client = yield* database.client
    const payload: ApiWorkspaceInvitationAcceptResponse = yield* Effect.tryPromise({
      try: () =>
        acceptWorkspaceInvitation(client, resolution.principal, {
          email: resolution.email ?? null,
          token: body.token as string,
        }),
      catch: (cause) => new WorkspaceRouteCommandFailed({ cause, resolution }),
    })
    return workspaceJsonResponse(payload, resolution, request, {
      headers: { 'cache-control': 'no-store' },
    })
  })
}

async function post(request: Request) {
  return runWriteRequest(provideRequestDatabase(acceptProgram(request)), {
    request,
    mapping: lifecycleMapping(request, (cause, resolution) =>
      sharingErrorResponse(cause, resolution, request)
    ),
  })
}

export const Route = createFileRoute('/api/workspace-invitations/accept')({
  server: {
    handlers: {
      POST: ({ request }) => post(request),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
