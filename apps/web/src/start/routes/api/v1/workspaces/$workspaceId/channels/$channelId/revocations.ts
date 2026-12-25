import { createFileRoute } from '@tanstack/solid-router'
import {
  findGroupParticipationGrant,
  findGroupSharingGrant,
  revokeGroupGrant,
  shareGroupHistory,
} from '@adea-ai/db'
import { Effect } from 'effect'

import { provideRequestDatabase } from '../../../../../../../../server/database'
import { RequestDatabase } from '../../../../../../../../server/effect/database'
import { handleDesktopWorkspacePreflight } from '../../../../../../../../server/desktop-workspace'
import { runWriteRequest, runPromiseRequest } from '../../../../../../../../server/effect/boundary'
import { channelRouteMapping } from '../../../../../../../../server/effect/channel-route'
import { storeRefusal } from '../../../../../../../../server/effect/error-catalogue'
import {
  admitWorkspaceRoute,
  WorkspaceRouteInvalidRequest,
  WorkspaceRouteUnavailable,
} from '../../../../../../../../server/effect/workspace-route'
import { revokeGroupGrantCommand } from '../../../../../../../../server/group-grant-commands'
import { parseGroupRevokeRequest } from '../../../../../../../../server/group-grant-requests'
import { workspaceJsonResponse } from '../../../../../../../../server/workspace-response'
import { readJsonRequest } from '../../../../../../../../server/bounded-request-body'

/**
 * POST a revocation (#1178). The body names a member (`participant`) and, to revoke one of their
 * sharing grants instead of their participation, a `scope`. The server resolves the stored grant;
 * the client never sends a grant id. The store proves group-management authority and revokes in one
 * transaction, effective for the next read, turn and publication. Jobs the member owns keep running
 * and their late results are held by the publication gate. Every refusal is the same 404.
 */
function post(
  request: Request,
  { params }: { params: { channelId: string; workspaceId: string } }
) {
  return runWriteRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const { channelId, workspaceId } = yield* Effect.promise(async () => params)
        const resolution = yield* admitWorkspaceRoute(request, 'workspace.update', workspaceId)
        const database = yield* RequestDatabase
        const body = yield* Effect.tryPromise({
          try: () => readJsonRequest(request),
          catch: () => new WorkspaceRouteInvalidRequest(),
        })
        const revoke = parseGroupRevokeRequest(body)
        if (!revoke) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
        const db = yield* database.client
        // A failed lookup answers the same refusal as a missing grant.
        const target = yield* Effect.tryPromise({
          try: () =>
            revoke.scope
              ? findGroupSharingGrant(db, workspaceId, channelId, revoke.participant, revoke.scope)
              : findGroupParticipationGrant(db, workspaceId, channelId, revoke.participant),
          catch: storeRefusal(() => new WorkspaceRouteUnavailable()),
        })
        if (!target) return yield* Effect.fail(new WorkspaceRouteUnavailable())
        const outcome = yield* Effect.promise(() =>
          revokeGroupGrantCommand(
            { grantId: target.grantId, groupId: channelId, kind: target.kind, workspaceId },
            {
              database: db,
              operations: { revokeGroupGrant, shareGroupHistory },
              principal: resolution.principal,
            }
          )
        )
        if (!outcome.ok) return yield* Effect.fail(new WorkspaceRouteUnavailable())
        return workspaceJsonResponse({ revoked: outcome.revoked }, resolution, request)
      })
    ),
    { request, mapping: channelRouteMapping(request) }
  )
}

export const Route = createFileRoute(
  '/api/v1/workspaces/$workspaceId/channels/$channelId/revocations'
)({
  server: {
    handlers: {
      POST: ({ request, params }) => runPromiseRequest(request, () => post(request, { params })),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
