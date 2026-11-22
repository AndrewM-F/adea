import { createFileRoute } from '@tanstack/solid-router'
import { withRequestScope } from '../../../../../../../server/request-scope'
import type { ApiMessageResponse } from '@adea-ai/api-client'
import { isSealedMessageBody, type SealedMessageBody } from '@adea-ai/types'
import { deleteMessage, editMessage, getMessageForUser } from '@adea-ai/db'
import { Effect } from 'effect'

import {
  isConversationUuid,
  readConversationVersion,
} from '../../../../../../../server/conversation-request'
import { provideRequestDatabase } from '../../../../../../../server/database'
import { RequestDatabase } from '../../../../../../../server/effect/database'
import { handleDesktopWorkspacePreflight } from '../../../../../../../server/desktop-workspace'
import { runRequest, runWriteRequest } from '../../../../../../../server/effect/boundary'
import {
  admitConversationWriteRoute,
  channelRouteMapping,
} from '../../../../../../../server/effect/channel-route'
import {
  admitWorkspaceRoute,
  WorkspaceRouteInvalidRequest,
  workspaceRouteCommandStep,
} from '../../../../../../../server/effect/workspace-route'
import { workspaceJsonResponse } from '../../../../../../../server/workspace-response'
import { readJsonRequest } from '../../../../../../../server/bounded-request-body'

type Context = { params: { messageId: string; workspaceId: string } }

function get(request: Request, { params }: Context) {
  return runRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const database = yield* RequestDatabase
        const { messageId, workspaceId } = yield* Effect.promise(async () => params)
        const resolution = yield* admitWorkspaceRoute(request, 'workspace.read', workspaceId)
        const db = yield* database.client
        return yield* workspaceRouteCommandStep(resolution, async () => {
          // One snapshot checks channel access, thread ancestry and, for a group, the reader's join
          // point: earlier group entries answer exactly like missing ones.
          const payload: ApiMessageResponse = {
            message: await getMessageForUser(db, workspaceId, messageId, resolution.principal),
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
        const database = yield* RequestDatabase
        const { messageId, workspaceId } = yield* Effect.promise(async () => params)
        const resolution = yield* admitConversationWriteRoute(request, workspaceId, { messageId })
        const expectedVersion = readConversationVersion(request)
        const body = (yield* Effect.tryPromise({
          try: async () => (await readJsonRequest(request)) as Record<string, unknown>,
          catch: () => new WorkspaceRouteInvalidRequest(),
        })) as Record<string, unknown>
        const hasBodyRef = isConversationUuid(body?.bodyContentRefId)
        // An edit seals the new body for the message it changes; plain text is refused, never stored.
        const hasBodySealed = body?.bodySealed !== undefined
        if (
          !expectedVersion ||
          body?.bodyText !== undefined ||
          [hasBodyRef, hasBodySealed].filter(Boolean).length !== 1 ||
          (hasBodySealed &&
            (!isSealedMessageBody(body.bodySealed) ||
              body.bodySealed.field !== 'body' ||
              body.bodySealed.messageId !== messageId))
        )
          return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
        const db = yield* database.client
        return yield* workspaceRouteCommandStep(resolution, async () => {
          const payload: ApiMessageResponse = {
            message: await editMessage(
              db,
              workspaceId,
              messageId,
              resolution.principal,
              {
                ...(hasBodyRef ? { bodyContentRefId: body.bodyContentRefId as string } : {}),
                ...(hasBodySealed ? { bodySealed: body.bodySealed as SealedMessageBody } : {}),
              },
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
        const database = yield* RequestDatabase
        const { messageId, workspaceId } = yield* Effect.promise(async () => params)
        const resolution = yield* admitConversationWriteRoute(request, workspaceId, { messageId })
        const expectedVersion = readConversationVersion(request)
        if (!expectedVersion) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
        const db = yield* database.client
        return yield* workspaceRouteCommandStep(resolution, async () => {
          const payload: ApiMessageResponse = {
            message: await deleteMessage(
              db,
              workspaceId,
              messageId,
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

export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/messages/$messageId')({
  server: {
    handlers: {
      GET: ({ request, params }) => withRequestScope(() => get(request, { params })),
      PATCH: ({ request, params }) => withRequestScope(() => patch(request, { params })),
      DELETE: ({ request, params }) => withRequestScope(() => remove(request, { params })),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
