import { createFileRoute } from '@tanstack/solid-router'
import type { ApiChannelPageResponse, ApiChannelResponse } from '@adea-ai/api-client'
import {
  CHANNEL_SUMMARY_PAGE_SIZE,
  createDirectAgentChannel,
  createDirectAgentTopic,
  createGroupChannelFromSelection,
  createProjectChannel,
  listChannelsForUser,
  listChannelsForUserPage,
} from '@adea-ai/db'
import { storableText } from '@adea-ai/types'
import { Clock, Effect } from 'effect'

import {
  isConversationUuid,
  parseGroupSelection,
} from '../../../../../../server/conversation-request'
import { readJsonRequest } from '../../../../../../server/bounded-request-body'
import { provideRequestDatabase } from '../../../../../../server/database'
import { RequestDatabase } from '../../../../../../server/effect/database'
import { handleDesktopWorkspacePreflight } from '../../../../../../server/desktop-workspace'
import {
  runRequest,
  runWriteRequest,
  runPromiseRequest,
} from '../../../../../../server/effect/boundary'
import { channelRouteMapping } from '../../../../../../server/effect/channel-route'
import {
  admitWorkspaceRoute,
  WorkspaceRouteInvalidRequest,
  workspaceRouteCommandStep,
} from '../../../../../../server/effect/workspace-route'
import { workspaceJsonResponse } from '../../../../../../server/workspace-response'

type Context = { params: { workspaceId: string } }

const invalid = () => Effect.fail(new WorkspaceRouteInvalidRequest())

/**
 * A page of the list: `limit` (1 to 256) channels in id order after the channel `after`. No query
 * at all asks for the whole list; anything else is refused.
 */
function channelPageQuery(
  search: URLSearchParams
): Readonly<{ limit: number; after?: { id: string } }> | 'invalid' | undefined {
  const keys = [...search.keys()]
  if (keys.length === 0) return undefined
  if (keys.some((key) => key !== 'limit' && key !== 'after') || search.getAll('limit').length !== 1)
    return 'invalid'
  const limitParam = search.get('limit')!
  const limit = Number(limitParam)
  const after = search.getAll('after')
  if (
    !/^[1-9][0-9]{0,2}$/.test(limitParam) ||
    limit > CHANNEL_SUMMARY_PAGE_SIZE ||
    after.length > 1 ||
    (after.length === 1 && !isConversationUuid(after[0]))
  )
    return 'invalid'
  return after.length === 1 ? { limit, after: { id: after[0]! } } : { limit }
}

function get(request: Request, { params }: Context) {
  return runRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const { workspaceId } = yield* Effect.promise(async () => params)
        const resolution = yield* admitWorkspaceRoute(request, 'workspace.read', workspaceId)
        const database = yield* RequestDatabase
        const page = channelPageQuery(new URL(request.url).searchParams)
        if (page === 'invalid') return yield* invalid()
        // Without `limit` the whole list answers as a bare array, as older clients read it.
        if (!page) {
          // The lookup was never inside the route's try: a throw here stays a defect.
          const channels = yield* database.use((db) =>
            listChannelsForUser(db, workspaceId, resolution.principal)
          )
          return workspaceJsonResponse(channels, resolution, request, {
            headers: { 'cache-control': 'private, no-store' },
          })
        }
        const listed = yield* database.use((db) =>
          listChannelsForUserPage(db, workspaceId, resolution.principal, page)
        )
        return workspaceJsonResponse(
          {
            channels: listed.channels,
            nextAfter: listed.nextAfter?.id ?? null,
          } satisfies ApiChannelPageResponse,
          resolution,
          request,
          { headers: { 'cache-control': 'private, no-store' } }
        )
      })
    ),
    { request, mapping: channelRouteMapping(request) }
  )
}

function post(request: Request, { params }: Context) {
  return runWriteRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const { workspaceId } = yield* Effect.promise(async () => params)
        const resolution = yield* admitWorkspaceRoute(request, 'workspace.update', workspaceId)
        const database = yield* RequestDatabase
        const idempotencyKey = request.headers.get('idempotency-key')?.trim()
        const body = (yield* Effect.tryPromise({
          try: async () => (await readJsonRequest(request)) as Record<string, unknown>,
          catch: () => new WorkspaceRouteInvalidRequest(),
        })) as Record<string, unknown>
        if (
          !body ||
          !idempotencyKey ||
          idempotencyKey.length > 128 ||
          !['project', 'direct_agent', 'group'].includes(String(body.kind)) ||
          (body.channelId !== undefined && !isConversationUuid(body.channelId)) ||
          !storableText(body.title, 120, {
            field: 'channel-title',
            recordId: body.channelId as string | undefined,
          }) ||
          (body.taskId !== undefined && !isConversationUuid(body.taskId))
        )
          return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
        if (body.kind === 'project') {
          if (!isConversationUuid(body.projectId)) return yield* invalid()
          const projectId = body.projectId
          const db = yield* database.client
          return yield* workspaceRouteCommandStep(resolution, async () =>
            workspaceJsonResponse(
              {
                channel: await createProjectChannel(
                  db,
                  workspaceId,
                  projectId,
                  resolution.principal,
                  {
                    ...(isConversationUuid(body.channelId) ? { channelId: body.channelId } : {}),
                    idempotencyKey,
                    ...(isConversationUuid(body.taskId) ? { taskId: body.taskId } : {}),
                    title: body.title as string,
                  }
                ),
              } satisfies ApiChannelResponse,
              resolution,
              request,
              { status: 201 }
            )
          )
        }
        if (body.kind === 'direct_agent') {
          if (
            !isConversationUuid(body.agentId) ||
            (body.mode !== undefined && body.mode !== 'new_topic') ||
            // Only a new topic takes a project, and only by id; the database checks it is active.
            (body.projectId !== undefined &&
              (body.mode !== 'new_topic' || !isConversationUuid(body.projectId))) ||
            // The default conversation has a fixed title and no id of the client's choosing.
            (body.channelId !== undefined && body.mode !== 'new_topic') ||
            Object.keys(body).some(
              (key) => !['kind', 'mode', 'agentId', 'channelId', 'projectId', 'title'].includes(key)
            )
          )
            return yield* invalid()
          const agentId = body.agentId
          if (body.mode === 'new_topic') {
            const db = yield* database.client
            return yield* workspaceRouteCommandStep(resolution, async () =>
              workspaceJsonResponse(
                {
                  channel: await createDirectAgentTopic(
                    db,
                    workspaceId,
                    agentId,
                    resolution.principal,
                    {
                      ...(isConversationUuid(body.channelId) ? { channelId: body.channelId } : {}),
                      idempotencyKey,
                      ...(isConversationUuid(body.projectId) ? { projectId: body.projectId } : {}),
                      title: body.title as string,
                    }
                  ),
                } satisfies ApiChannelResponse,
                resolution,
                request,
                { status: 201 }
              )
            )
          }
          if (idempotencyKey !== `direct-agent:${body.agentId}`) return yield* invalid()
          const db = yield* database.client
          return yield* workspaceRouteCommandStep(resolution, async () =>
            workspaceJsonResponse(
              {
                channel: await createDirectAgentChannel(
                  db,
                  workspaceId,
                  agentId,
                  resolution.principal
                ),
              } satisfies ApiChannelResponse,
              resolution,
              request,
              { status: 201 }
            )
          )
        }
        // Grant-gated groups: task bindings are rejected (groups isolate from
        // task authority) and the creator is founded explicitly. Everyone else
        // arrives as a qualified selection; the server issues their grants and
        // the creation transaction proves each one's standing. A request that
        // carries grant bodies of its own is rejected, never honoured.
        if (
          body.taskId !== undefined ||
          // By id; the database checks that it is active and that the creator can write to it.
          (body.projectId !== undefined && !isConversationUuid(body.projectId)) ||
          Object.keys(body).some(
            (key) => !['kind', 'title', 'channelId', 'projectId', 'selection'].includes(key)
          )
        )
          return yield* invalid()
        const channelId =
          body.channelId !== undefined
            ? isConversationUuid(body.channelId)
              ? (body.channelId as string)
              : null
            : undefined
        const selection = parseGroupSelection(body.selection)
        if (channelId === null || !selection) return yield* invalid()
        const title = body.title as string
        const db = yield* database.client
        const now = new Date(yield* Clock.currentTimeMillis).toISOString()
        return yield* workspaceRouteCommandStep(resolution, async () => {
          const created = await createGroupChannelFromSelection(
            db,
            workspaceId,
            resolution.principal,
            {
              ...(channelId ? { channelId } : {}),
              idempotencyKey,
              now,
              ...(isConversationUuid(body.projectId) ? { projectId: body.projectId } : {}),
              selection,
              title,
            }
          )
          const payload: ApiChannelResponse = { channel: created.channel }
          return workspaceJsonResponse(payload, resolution, request, { status: 201 })
        })
      })
    ),
    { request, mapping: channelRouteMapping(request) }
  )
}

export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/channels')({
  server: {
    handlers: {
      GET: ({ request, params }) => runPromiseRequest(request, () => get(request, { params })),
      POST: ({ request, params }) => runPromiseRequest(request, () => post(request, { params })),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
