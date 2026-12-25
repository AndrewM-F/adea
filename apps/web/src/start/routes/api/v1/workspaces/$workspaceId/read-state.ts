import { createFileRoute } from '@tanstack/solid-router'
import type { ApiReadStateResponse } from '@adea-ai/api-client'
import {
  listReadStateForUser,
  markAllChannelsRead,
  READ_STATE_CHANNEL_IDS_LIMIT,
} from '@adea-ai/db'
import { Effect } from 'effect'

import { provideRequestDatabase } from '../../../../../../server/database'
import { RequestDatabase } from '../../../../../../server/effect/database'
import { handleDesktopWorkspacePreflight } from '../../../../../../server/desktop-workspace'
import {
  runRequest,
  runWriteRequest,
  runPromiseRequest,
} from '../../../../../../server/effect/boundary'
import { readStateRouteMapping } from '../../../../../../server/read-state-request'
import {
  admitWorkspaceRoute,
  workspaceRouteCommandStep,
} from '../../../../../../server/effect/workspace-route'
import { workspaceJsonResponse } from '../../../../../../server/workspace-response'
import { isConversationUuid } from '../../../../../../server/conversation-request'
import { readJsonRequest } from '../../../../../../server/bounded-request-body'
import { WorkspaceRouteInvalidRequest } from '../../../../../../server/effect/error-catalogue'

type Context = { params: { workspaceId: string } }

/**
 * `?channelIds=a,b` names the conversations whose read state the caller wants (256 at most, no
 * repeats); no query answers every conversation. Anything else is refused.
 */
function changedChannelIds(search: URLSearchParams): readonly string[] | 'invalid' | undefined {
  const keys = [...search.keys()]
  if (keys.length === 0) return undefined
  if (keys.some((key) => key !== 'channelIds') || keys.length !== 1) return 'invalid'
  const raw = search.get('channelIds')!
  const ids = raw === '' ? [] : raw.split(',')
  if (
    ids.length > READ_STATE_CHANNEL_IDS_LIMIT ||
    new Set(ids).size !== ids.length ||
    ids.some((id) => !isConversationUuid(id))
  )
    return 'invalid'
  return ids
}

function get(request: Request, { params }: Context) {
  return runRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const database = yield* RequestDatabase
        const { workspaceId } = yield* Effect.promise(async () => params)
        const resolution = yield* admitWorkspaceRoute(request, 'workspace.read', workspaceId)
        const channelIds = changedChannelIds(new URL(request.url).searchParams)
        if (channelIds === 'invalid') return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
        const db = yield* database.client
        return yield* workspaceRouteCommandStep(resolution, async () => {
          const payload: ApiReadStateResponse = {
            readState: channelIds
              ? await listReadStateForUser(db, workspaceId, resolution.principal, { channelIds })
              : await listReadStateForUser(db, workspaceId, resolution.principal),
          }
          return workspaceJsonResponse(payload, resolution, request, {
            headers: { 'cache-control': 'private, no-store' },
          })
        })
      })
    ),
    { request, mapping: readStateRouteMapping(request) }
  )
}

function post(request: Request, { params }: Context) {
  return runWriteRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const database = yield* RequestDatabase
        const { workspaceId } = yield* Effect.promise(async () => params)
        const resolution = yield* admitWorkspaceRoute(request, 'workspace.update', workspaceId)
        const body = yield* Effect.tryPromise({
          try: () => readJsonRequest(request),
          catch: () => new WorkspaceRouteInvalidRequest(),
        })
        if (
          !body ||
          typeof body !== 'object' ||
          Array.isArray(body) ||
          Object.keys(body).length !== 1 ||
          (body as Record<string, unknown>).action !== 'read_all'
        )
          return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
        const db = yield* database.client
        return yield* workspaceRouteCommandStep(resolution, async () => {
          const payload: ApiReadStateResponse = {
            readState: await markAllChannelsRead(db, workspaceId, resolution.principal),
          }
          return workspaceJsonResponse(payload, resolution, request)
        })
      })
    ),
    { request, mapping: readStateRouteMapping(request) }
  )
}

export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/read-state')({
  server: {
    handlers: {
      GET: ({ request, params }) => runPromiseRequest(request, () => get(request, { params })),
      POST: ({ request, params }) => runPromiseRequest(request, () => post(request, { params })),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
