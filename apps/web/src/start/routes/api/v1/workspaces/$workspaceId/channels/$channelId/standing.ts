import { createFileRoute } from '@tanstack/solid-router'
import { readGroupStandingModel } from '@adea-ai/db'
import { Effect } from 'effect'

import { withRequestScope } from '../../../../../../../../server/request-scope'
import { provideRequestDatabase } from '../../../../../../../../server/database'
import { RequestDatabase } from '../../../../../../../../server/effect/database'
import { handleDesktopWorkspacePreflight } from '../../../../../../../../server/desktop-workspace'
import { runRequest } from '../../../../../../../../server/effect/boundary'
import { channelRouteMapping } from '../../../../../../../../server/effect/channel-route'
import {
  admitWorkspaceRoute,
  workspaceRouteCommandStep,
} from '../../../../../../../../server/effect/workspace-route'
import { readGroupStanding } from '../../../../../../../../server/group-standing-read'
import { workspaceJsonResponse } from '../../../../../../../../server/workspace-response'

/**
 * GET a group's member standing (#1178): for each roster member, the grant state, whether it is in
 * force, the join point and when access ends. The canonical read applies the product's own
 * channel-read chain, so a non-member, a revoked member and a missing group all get the same 404.
 * No grant id, revision or content is ever in the answer.
 */
function get(request: Request, { params }: { params: { channelId: string; workspaceId: string } }) {
  return runRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const { channelId, workspaceId } = yield* Effect.promise(async () => params)
        const resolution = yield* admitWorkspaceRoute(request, 'workspace.read', workspaceId)
        const database = yield* RequestDatabase
        const db = yield* database.client
        return yield* workspaceRouteCommandStep(resolution, async () => {
          const standing = await readGroupStanding(resolution.principal, channelId, {
            readStanding: ({ channelId: groupId, requester }) =>
              readGroupStandingModel(db, {
                channelId: groupId,
                requester,
                workspaceId,
              }),
          })
          return workspaceJsonResponse({ standing }, resolution, request)
        })
      })
    ),
    { request, mapping: channelRouteMapping(request) }
  )
}

export const Route = createFileRoute(
  '/api/v1/workspaces/$workspaceId/channels/$channelId/standing'
)({
  server: {
    handlers: {
      GET: ({ request, params }) => withRequestScope(() => get(request, { params })),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
