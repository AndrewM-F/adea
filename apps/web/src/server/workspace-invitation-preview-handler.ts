import { WorkspaceRouteCommandFailed } from './effect/error-catalogue'
import type { ApiWorkspaceInvitationPreviewResponse } from '@adea-ai/api-client'
import { isInvitationToken, previewWorkspaceInvitation } from '@adea-ai/db'
import { Effect } from 'effect'

import { provideRequestDatabase } from './database'
import { runRequest } from './effect/boundary'
import { RequestDatabase } from './effect/database'
import {
  WorkspaceRouteInvalidRequest,
  WorkspaceRouteUnauthenticated,
} from './effect/workspace-route'
import {
  guardLifecycleRoute,
  lifecycleMapping,
  principalFrom,
  type PrincipalPorts,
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
    resolvePrincipal(
      request: Request,
      ports: PrincipalPorts
    ): Promise<WorkspacePrincipalResolution | null>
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
    resolvePrincipal(
      request: Request,
      ports: PrincipalPorts
    ): Promise<WorkspacePrincipalResolution | null>
  }>
) {
  return provideRequestDatabase(
    Effect.gen(function* () {
      yield* guardLifecycleRoute(request)
      const resolution = yield* principalFrom((ports) =>
        dependencies.resolvePrincipal(request, ports)
      )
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
      const requestDatabase = yield* RequestDatabase
      const client = yield* requestDatabase.client
      const payload: ApiWorkspaceInvitationPreviewResponse = yield* Effect.tryPromise({
        try: () =>
          previewWorkspaceInvitation(client, resolution.principal, {
            email: resolution.email ?? null,
            token: body.token as string,
          }),
        catch: (cause) => new WorkspaceRouteCommandFailed({ cause, resolution }),
      })
      return workspaceJsonResponse(payload, resolution, request, {
        headers: { 'cache-control': 'no-store' },
      })
    })
  )
}
