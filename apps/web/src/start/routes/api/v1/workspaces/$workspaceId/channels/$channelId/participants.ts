import { createFileRoute } from '@tanstack/solid-router'
import type { ApiChannelResponse } from '@adea-ai/api-client'
import {
  convertDirectConversationToGroup,
  getChannelForUser,
  setChannelParticipants,
  setGroupChannelParticipantsFromSelection,
} from '@adea-ai/db'
import { Clock, Effect } from 'effect'

import {
  parseConversationParticipant,
  parseGroupSelection,
  readConversationVersion,
} from '../../../../../../../../server/conversation-request'
import { readJsonRequest } from '../../../../../../../../server/bounded-request-body'
import { provideRequestDatabase } from '../../../../../../../../server/database'
import { RequestDatabase } from '../../../../../../../../server/effect/database'
import { handleDesktopWorkspacePreflight } from '../../../../../../../../server/desktop-workspace'
import { runWriteRequest, runPromiseRequest } from '../../../../../../../../server/effect/boundary'
import { channelRouteMapping } from '../../../../../../../../server/effect/channel-route'
import {
  admitWorkspaceRoute,
  WorkspaceRouteInvalidRequest,
  workspaceRouteCommandStep,
} from '../../../../../../../../server/effect/workspace-route'
import { workspaceJsonResponse } from '../../../../../../../../server/workspace-response'

function post(
  request: Request,
  { params }: { params: { channelId: string; workspaceId: string } }
) {
  return runWriteRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        // The instant a group change is stamped with, read once for the request from the Effect clock.
        const issuedAt = new Date(yield* Clock.currentTimeMillis).toISOString()
        const { channelId, workspaceId } = yield* Effect.promise(async () => params)
        const resolution = yield* admitWorkspaceRoute(request, 'workspace.update', workspaceId)
        const database = yield* RequestDatabase
        const expectedVersion = readConversationVersion(request)
        const body = (yield* Effect.tryPromise({
          try: async () => (await readJsonRequest(request)) as Record<string, unknown>,
          catch: () => new WorkspaceRouteInvalidRequest(),
        })) as Record<string, unknown>
        if (!expectedVersion || !body || typeof body !== 'object')
          return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
        const db = yield* database.client
        const existing = yield* workspaceRouteCommandStep(resolution, () =>
          getChannelForUser(db, workspaceId, channelId, resolution.principal)
        )
        if (existing.kind === 'group') {
          // Grant-gated roster replacement from a qualified selection. The
          // selection is the whole desired roster; the server issues every grant
          // and the transaction proves management authority, the version and each
          // member's standing. Grant bodies and unqualified participants are not
          // accepted for a group, so nothing a caller writes can stand in for a
          // grant.
          if (Object.keys(body).some((key) => key !== 'selection') || body.selection === undefined)
            return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
          const selection = parseGroupSelection(body.selection)
          if (!selection) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
          return yield* workspaceRouteCommandStep(resolution, async () => {
            const replaced = await setGroupChannelParticipantsFromSelection(
              db,
              workspaceId,
              channelId,
              resolution.principal,
              { expectedVersion, now: issuedAt, selection }
            )
            const payload: ApiChannelResponse = { channel: replaced.channel }
            return workspaceJsonResponse(payload, resolution, request)
          })
        }
        if (existing.kind === 'direct_agent' && body.selection !== undefined) {
          // Adding people or Agents to a direct conversation turns it into a group in place: the same
          // channel and history, its current members founded, the selection admitted at the frontier.
          // The same grant rules as a group roster apply; the transaction proves management authority,
          // membership in the conversation, the version and every member's standing.
          if (Object.keys(body).some((key) => key !== 'selection'))
            return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
          const selection = parseGroupSelection(body.selection)
          if (!selection) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
          return yield* workspaceRouteCommandStep(resolution, async () => {
            const converted = await convertDirectConversationToGroup(
              db,
              workspaceId,
              channelId,
              resolution.principal,
              { expectedVersion, now: issuedAt, selection }
            )
            const payload: ApiChannelResponse = { channel: converted.channel }
            return workspaceJsonResponse(payload, resolution, request)
          })
        }
        if (
          body.selection !== undefined ||
          !Array.isArray(body.participants) ||
          body.participants.length > 100
        )
          return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
        const participants = body.participants.map(parseConversationParticipant)
        if (participants.some((participant) => !participant))
          return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
        return yield* workspaceRouteCommandStep(resolution, async () => {
          const payload: ApiChannelResponse = {
            channel: await setChannelParticipants(
              db,
              workspaceId,
              channelId,
              resolution.principal,
              participants as never,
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

export const Route = createFileRoute(
  '/api/v1/workspaces/$workspaceId/channels/$channelId/participants'
)({
  server: {
    handlers: {
      POST: ({ request, params }) => runPromiseRequest(request, () => post(request, { params })),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
