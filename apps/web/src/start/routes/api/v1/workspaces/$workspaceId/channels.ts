import { randomUUID } from 'node:crypto'

import { createFileRoute } from '@tanstack/solid-router'
import type { ApiChannelResponse } from '@adea-ai/api-client'
import {
  createDirectAgentChannel,
  createDirectAgentTopic,
  createGroupChannelFromSelection,
  createProjectChannel,
  listChannelsForUser,
} from '@adea-ai/db'
import { Clock, Effect } from 'effect'

import {
  isConversationUuid,
  parseGroupSelection,
} from '../../../../../../server/conversation-request'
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

function get(request: Request, { params }: Context) {
  return runRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const { workspaceId } = yield* Effect.promise(async () => params)
        const resolution = yield* admitWorkspaceRoute(request, 'workspace.read', workspaceId)
        const database = yield* RequestDatabase
        // The lookup was never inside the route's try: a throw here stays a defect.
        const channels = yield* database.use((db) =>
          listChannelsForUser(db, workspaceId, resolution.principal)
        )
        return workspaceJsonResponse(channels, resolution, request, {
          headers: { 'cache-control': 'private, no-store' },
        })
      })
    ),
    { request, mapping: channelRouteMapping(request) }
  )
}

function post(request: Request, { params }: Context) {
  // The id a group create mints when the body names none. Minted outside the program, as the
  // Promise handler minted it at the same point of the request.
  const mintedChannelId = randomUUID()
  return runWriteRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const { workspaceId } = yield* Effect.promise(async () => params)
        const resolution = yield* admitWorkspaceRoute(request, 'workspace.update', workspaceId)
        const database = yield* RequestDatabase
        const idempotencyKey = request.headers.get('idempotency-key')?.trim()
        const body = (yield* Effect.tryPromise({
          try: async () => (await request.json()) as Record<string, unknown>,
          catch: () => new WorkspaceRouteInvalidRequest(),
        })) as Record<string, unknown>
        if (
          !body ||
          !idempotencyKey ||
          idempotencyKey.length > 128 ||
          !['project', 'direct_agent', 'group'].includes(String(body.kind)) ||
          typeof body.title !== 'string' ||
          !body.title.trim() ||
          body.title.length > 120 ||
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
            Object.keys(body).some(
              (key) => !['kind', 'mode', 'agentId', 'projectId', 'title'].includes(key)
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
          Object.keys(body).some(
            (key) => !['kind', 'title', 'channelId', 'selection'].includes(key)
          )
        )
          return yield* invalid()
        const channelId =
          body.channelId !== undefined
            ? isConversationUuid(body.channelId)
              ? (body.channelId as string)
              : null
            : mintedChannelId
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
              channelId,
              idempotencyKey,
              now,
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
