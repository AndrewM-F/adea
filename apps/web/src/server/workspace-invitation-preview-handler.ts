import type { ApiWorkspaceInvitationPreviewResponse } from '@adea-ai/api-client'
import type { AgentHqDatabase } from '@adea-ai/db'
import { isInvitationToken, previewWorkspaceInvitation } from '@adea-ai/db'
import { Effect } from 'effect'

import { runRequest } from './effect/boundary'
import {
  WorkspaceRouteInvalidRequest,
  WorkspaceRouteUnauthenticated,
} from './effect/workspace-route'
import {
  guardLifecycleRoute,
  LifecycleCommandFailed,
  lifecycleMapping,
  principalFrom,
  readLifecycleBody,
} from './workspace-lifecycle-request'
import { sharingErrorResponse } from './sharing-request'
import type { WorkspacePrincipalResolution } from './workspace-principal'
import { workspaceJsonResponse } from './workspace-response'
import { readJsonRequest } from './bounded-request-body'

/**
 * Preview a workspace invitation before accepting it. It has the same gates as accepting: a
 * signed-in account (temporary guests get `401` and the page sends them through sign-in) whose
 * provider email matches the invitation. Every other refusal (unknown, expired, revoked, used by
 * someone else, another email, archived workspace) answers the same `404`, so a token cannot be
 * probed. It reads, never writes, and the token travels in the body only.
 */
export async function workspaceInvitationPreviewPost(
  request: Request,
  dependencies: Readonly<{
    database(): AgentHqDatabase
    resolvePrincipal(request: Request): Promise<WorkspacePrincipalResolution | null>
  }>
) {
  return runRequest(previewProgram(request, dependencies), {
    request,
    mapping: lifecycleMapping(request, (cause, resolution) =>
      sharingErrorResponse(cause, resolution, request)
    ),
  })
}

function previewProgram(
  request: Request,
  dependencies: Readonly<{
    database(): AgentHqDatabase
    resolvePrincipal(request: Request): Promise<WorkspacePrincipalResolution | null>
  }>
) {
  return Effect.gen(function* () {
    yield* guardLifecycleRoute(request)
    const resolution = yield* principalFrom(() => dependencies.resolvePrincipal(request))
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
    const payload: ApiWorkspaceInvitationPreviewResponse = yield* Effect.tryPromise({
      try: () =>
        previewWorkspaceInvitation(dependencies.database(), resolution.principal, {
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
