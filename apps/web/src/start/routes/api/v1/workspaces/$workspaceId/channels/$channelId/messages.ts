import { createFileRoute } from '@tanstack/solid-router'
import type { ApiMessagePage } from '@adea-ai/api-client'
import { listMessagesForUser } from '@adea-ai/db'
import { Effect } from 'effect'

import { withRequestScope } from '../../../../../../../../server/request-scope'
import { postChannelMessage } from '../../../../../../../../server/channel-message-post'

import { isConversationUuid } from '../../../../../../../../server/conversation-request'
import { provideRequestDatabase } from '../../../../../../../../server/database'
import { RequestDatabase } from '../../../../../../../../server/effect/database'
import { handleDesktopWorkspacePreflight } from '../../../../../../../../server/desktop-workspace'
import { runRequest } from '../../../../../../../../server/effect/boundary'
import { channelRouteMapping } from '../../../../../../../../server/effect/channel-route'
import {
  admitWorkspaceRoute,
  WorkspaceRouteInvalidRequest,
  workspaceRouteCommandStep,
} from '../../../../../../../../server/effect/workspace-route'
import { workspaceJsonResponse } from '../../../../../../../../server/workspace-response'

type Context = { params: { channelId: string; workspaceId: string } }

function get(request: Request, { params }: Context) {
  return runRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const { channelId, workspaceId } = yield* Effect.promise(async () => params)
        const resolution = yield* admitWorkspaceRoute(request, 'workspace.read', workspaceId)
        const database = yield* RequestDatabase
        const url = new URL(request.url)
        const afterSequence = url.searchParams.has('afterSequence')
          ? Number(url.searchParams.get('afterSequence'))
          : undefined
        const beforeSequence = url.searchParams.has('beforeSequence')
          ? Number(url.searchParams.get('beforeSequence'))
          : undefined
        const tailParameter = url.searchParams.get('tail')
        const tail = tailParameter === 'true' ? true : undefined
        const limit = url.searchParams.has('limit')
          ? Number(url.searchParams.get('limit'))
          : undefined
        const threadRootMessageId = url.searchParams.get('threadRootMessageId') ?? undefined
        if (
          (afterSequence !== undefined &&
            (!Number.isSafeInteger(afterSequence) || afterSequence < 0)) ||
          (beforeSequence !== undefined &&
            (!Number.isSafeInteger(beforeSequence) || beforeSequence < 1)) ||
          (tailParameter !== null && tailParameter !== 'true') ||
          [afterSequence, beforeSequence, tail].filter((value) => value !== undefined).length > 1 ||
          (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 100)) ||
          (threadRootMessageId !== undefined && !isConversationUuid(threadRootMessageId))
        )
          return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
        const db = yield* database.client
        return yield* workspaceRouteCommandStep(resolution, async () => {
          // One read authorizes the channel and pages it, group or not: a group's join-point history
          // filter lives in the same reader.
          const payload: ApiMessagePage = await listMessagesForUser(
            db,
            workspaceId,
            channelId,
            resolution.principal,
            { afterSequence, beforeSequence, limit, tail, threadRootMessageId }
          )
          return workspaceJsonResponse(payload, resolution, request, {
            headers: { 'cache-control': 'private, no-store' },
          })
        })
      })
    ),
    { request, mapping: channelRouteMapping(request) }
  )
}

export const Route = createFileRoute(
  '/api/v1/workspaces/$workspaceId/channels/$channelId/messages'
)({
  server: {
    handlers: {
      GET: ({ request, params }) => withRequestScope(() => get(request, { params })),
      POST: ({ request, params }) => withRequestScope(() => postChannelMessage(request, params)),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
