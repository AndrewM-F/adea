import { createFileRoute } from '@tanstack/solid-router'
import {
  findGroupSharingGrant,
  loadGroupAdmission,
  revokeGroupGrant,
  shareGroupHistory,
  sharingGrantIdFor,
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
import { shareGroupHistoryCommand } from '../../../../../../../../server/group-grant-commands'
import { parseGroupShareRequest } from '../../../../../../../../server/group-grant-requests'
import { workspaceJsonResponse } from '../../../../../../../../server/workspace-response'
import { readJsonRequest } from '../../../../../../../../server/bounded-request-body'

/**
 * POST an audience-aware share (#1178): earlier history or earlier summary, one scope at a time,
 * with one exact member who is on the roster now. The server derives the grant id from
 * (member, scope), issues the next revision, and stamps the issue instant and expiry from its own
 * clock. A share binds to the member's current admission: if they are removed and readmitted, it
 * no longer applies. The store proves group-management authority. Every refusal is the same 404.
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
        const share = parseGroupShareRequest(body)
        if (!share) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
        const db = yield* database.client
        // Shares go to current members only, so nobody can pre-stage earlier history for a future
        // admission. A missing admission and a failed lookup answer the same refusal.
        const admission = yield* Effect.tryPromise({
          try: () => loadGroupAdmission(db, workspaceId, channelId, share.participant),
          catch: storeRefusal(() => new WorkspaceRouteUnavailable()),
        })
        if (!admission) return yield* Effect.fail(new WorkspaceRouteUnavailable())
        const stored = yield* Effect.tryPromise({
          try: () =>
            findGroupSharingGrant(db, workspaceId, channelId, share.participant, share.scope),
          catch: storeRefusal(() => new WorkspaceRouteUnavailable()),
        })
        const revision = (stored?.revision ?? 0) + 1
        const outcome = yield* Effect.promise(() =>
          shareGroupHistoryCommand(
            {
              expiresInMs: share.expiresInMs,
              grantId: sharingGrantIdFor(share.participant, share.scope),
              groupId: channelId,
              participant: share.participant,
              revision,
              scope: share.scope,
              workspaceId,
            },
            {
              database: db,
              operations: { revokeGroupGrant, shareGroupHistory },
              principal: resolution.principal,
            }
          )
        )
        if (!outcome.ok) return yield* Effect.fail(new WorkspaceRouteUnavailable())
        return workspaceJsonResponse({ shared: true }, resolution, request)
      })
    ),
    { request, mapping: channelRouteMapping(request) }
  )
}

export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/channels/$channelId/shares')({
  server: {
    handlers: {
      POST: ({ request, params }) => runPromiseRequest(request, () => post(request, { params })),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
