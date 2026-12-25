import { createFileRoute } from '@tanstack/solid-router'
import type { ApiChannelResponse } from '@adea-ai/api-client'
import { archiveChannel, getChannelForUser, updateChannel } from '@adea-ai/db'
import { storableText } from '@adea-ai/types'
import { Effect } from 'effect'

import {
  isConversationUuid,
  readConversationVersion,
} from '../../../../../../../server/conversation-request'
import { provideRequestDatabase } from '../../../../../../../server/database'
import { RequestDatabase } from '../../../../../../../server/effect/database'
import { handleDesktopWorkspacePreflight } from '../../../../../../../server/desktop-workspace'
import {
  runRequest,
  runWriteRequest,
  runPromiseRequest,
} from '../../../../../../../server/effect/boundary'
import {
  admitChannelDetailRoute,
  channelRouteMapping,
} from '../../../../../../../server/effect/channel-route'
import {
  WorkspaceRouteInvalidRequest,
  workspaceRouteCommandStep,
} from '../../../../../../../server/effect/workspace-route'
import { workspaceJsonResponse } from '../../../../../../../server/workspace-response'
import { readJsonRequest } from '../../../../../../../server/bounded-request-body'

type Context = { params: { channelId: string; workspaceId: string } }

function get(request: Request, { params }: Context) {
  return runRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const { channelId, workspaceId } = yield* Effect.promise(async () => params)
        const resolution = yield* admitChannelDetailRoute(request, 'workspace.read', workspaceId)
        const database = yield* RequestDatabase
        const db = yield* database.client
        return yield* workspaceRouteCommandStep(resolution, async () => {
          const payload: ApiChannelResponse = {
            channel: await getChannelForUser(db, workspaceId, channelId, resolution.principal),
          }
          return workspaceJsonResponse(payload, resolution, request, {
            headers: { 'cache-control': 'private, no-store' },
          })
        })
      })
    ),
    { request, mapping: channelRouteMapping(request) }
  )
}

function patch(request: Request, { params }: Context) {
  return runWriteRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const { channelId, workspaceId } = yield* Effect.promise(async () => params)
        const resolution = yield* admitChannelDetailRoute(request, 'workspace.update', workspaceId)
        const database = yield* RequestDatabase
        const expectedVersion = readConversationVersion(request)
        const body = (yield* Effect.tryPromise({
          try: async () => (await readJsonRequest(request)) as Record<string, unknown>,
          catch: () => new WorkspaceRouteInvalidRequest(),
        })) as Record<string, unknown>
        if (
          !expectedVersion ||
          !body ||
          !Object.keys(body).length ||
          (body.title !== undefined &&
            !storableText(body.title, 120, { field: 'channel-title', recordId: channelId })) ||
          (body.visibility !== undefined &&
            !['workspace', 'participants'].includes(String(body.visibility))) ||
          (body.taskId !== undefined && body.taskId !== null && !isConversationUuid(body.taskId))
        )
          return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
        const db = yield* database.client
        return yield* workspaceRouteCommandStep(resolution, async () => {
          const payload: ApiChannelResponse = {
            channel: await updateChannel(
              db,
              workspaceId,
              channelId,
              resolution.principal,
              body as never,
              expectedVersion
            ),
          }
          return workspaceJsonResponse(payload, resolution, request)
        })
      })
    ),
    { request, mapping: channelRouteMapping(request) }
  )
}

function remove(request: Request, { params }: Context) {
  return runWriteRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const { channelId, workspaceId } = yield* Effect.promise(async () => params)
        const resolution = yield* admitChannelDetailRoute(request, 'workspace.update', workspaceId)
        const database = yield* RequestDatabase
        const expectedVersion = readConversationVersion(request)
        if (!expectedVersion) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
        const db = yield* database.client
        return yield* workspaceRouteCommandStep(resolution, async () => {
          const payload: ApiChannelResponse = {
            channel: await archiveChannel(
              db,
              workspaceId,
              channelId,
              resolution.principal,
              expectedVersion
            ),
          }
          return workspaceJsonResponse(payload, resolution, request)
        })
      })
    ),
    { request, mapping: channelRouteMapping(request) }
  )
}

export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/channels/$channelId')({
  server: {
    handlers: {
      GET: ({ request, params }) => runPromiseRequest(request, () => get(request, { params })),
      PATCH: ({ request, params }) => runPromiseRequest(request, () => patch(request, { params })),
      DELETE: ({ request, params }) =>
        runPromiseRequest(request, () => remove(request, { params })),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
