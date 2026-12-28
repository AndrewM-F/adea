import 'server-only'
import {
  listActiveLeadTurnsForUser,
  listAwaitingLeadTurnsForUser,
  MAX_FOLLOWED_LEAD_CHANNELS,
  MAX_RECENT_LEAD_TURNS,
  readFollowedLeadTurns,
} from '@adea-ai/db'
import { Effect } from 'effect'

import { provideRequestDatabase } from './database'
import { isConversationUuid } from './conversation-request'
import { runRequest, settledStep } from './effect/boundary'
import type { RequestAuthority } from './effect/request-authority'
import { RequestDatabase } from './effect/database'
import {
  type WorkspaceRouteFailure,
  admitWorkspaceRoute,
  guardWorkspaceRoute,
  WorkspaceRouteInvalidRequest,
  workspaceRouteCommandEffect,
  workspaceRouteResponse,
} from './effect/workspace-route'
import { workspaceJsonResponse, workspaceUnavailableResponse } from './workspace-response'
import { createLeadTurnProductEffect } from './lead-turn-product'
import { withDesktopWorkspaceCors } from './desktop-workspace'
import { oldHomeSweepWait } from './old-home-sweep'

export type LeadTurnOperation = 'status' | 'latest' | 'recent' | 'awaiting'
/**
 * Adea's record of a lead turn, a channel's latest, a channel's most recent turns, or the turns
 * across the workspace that wait on the reader (`awaiting`, `?state=awaiting_input`). An open Tasks
 * view asks for the active ones with `&channelIds=a,b` and is told, in the same read, each named
 * conversation's latest turn too (`latest`), so following 24 tasks is one request. The member's
 * machine runs the turn; its sessions drive it over the relay, so Adea itself never calls the machine.
 */
export const handleLeadTurnRequestProgram = (
  request: Request,
  params: Readonly<{ workspaceId: string; intentId?: string; channelId?: string }>,
  operation: LeadTurnOperation
): Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority | RequestDatabase> => {
  const pathIsValid =
    isConversationUuid(params.workspaceId) &&
    (operation === 'status'
      ? isConversationUuid(params.intentId)
      : operation === 'awaiting' || isConversationUuid(params.channelId))
  return Effect.gen(function* () {
    if (operation === 'recent' && pathIsValid) {
      yield* guardWorkspaceRoute(request)
      const wait = yield* Effect.promise(() => oldHomeSweepWait(request, params.workspaceId))
      if (wait !== null)
        return withDesktopWorkspaceCors(
          Response.json(
            { code: 'lead_turn_reads_limited' },
            {
              status: 429,
              headers: { 'cache-control': 'private, no-store', 'retry-after': String(wait) },
            }
          ),
          request
        )
    }
    const resolution = yield* admitWorkspaceRoute(
      request,
      'workspace.read',
      params.workspaceId,
      pathIsValid
    )
    const url = new URL(request.url)
    const targetSessionId = url.searchParams.get('targetSessionId') ?? undefined
    const limitParam = url.searchParams.get('limit')
    const limit = limitParam === null ? MAX_RECENT_LEAD_TURNS : Number(limitParam)
    const state = url.searchParams.get('state') ?? ''
    // The conversations an open Tasks view follows; an empty list follows none.
    const followed = url.searchParams.get('channelIds')
    const channelIds = followed ? followed.split(',') : []
    const allowed =
      operation === 'latest'
        ? 'targetSessionId'
        : operation === 'recent'
          ? 'limit'
          : operation === 'awaiting'
            ? 'state'
            : ''
    if (
      [...url.searchParams.keys()].some(
        (key) => key !== allowed && !(key === 'channelIds' && state === 'active')
      ) ||
      (operation === 'awaiting' && !['awaiting_input', 'active'].includes(state)) ||
      channelIds.length > MAX_FOLLOWED_LEAD_CHANNELS ||
      !channelIds.every(isConversationUuid) ||
      (targetSessionId !== undefined &&
        (!targetSessionId.trim() || targetSessionId.trim().length > 256)) ||
      (limitParam !== null && !/^[1-9][0-9]?$/.test(limitParam)) ||
      limit > MAX_RECENT_LEAD_TURNS
    )
      return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
    // No canonical body or query detail enters the public error: every failure of the product
    // reads answers the same unavailable response, as the Promise handler always did.
    const database = yield* (yield* RequestDatabase).client
    return yield* workspaceRouteCommandEffect(
      resolution,
      Effect.gen(function* () {
        const userId = resolution.principal.userId
        if (operation === 'awaiting' && followed !== null)
          return workspaceJsonResponse(
            yield* settledStep(() =>
              readFollowedLeadTurns(database, params.workspaceId, resolution.principal, channelIds)
            ),
            resolution,
            request,
            { headers: { 'cache-control': 'private, no-store' } }
          )
        if (operation === 'awaiting')
          return workspaceJsonResponse(
            {
              leadTurns: yield* settledStep(() =>
                (state === 'active' ? listActiveLeadTurnsForUser : listAwaitingLeadTurnsForUser)(
                  database,
                  params.workspaceId,
                  resolution.principal
                )
              ),
            },
            resolution,
            request,
            { headers: { 'cache-control': 'private, no-store' } }
          )
        const service = createLeadTurnProductEffect(database)
        if (operation === 'recent')
          return workspaceJsonResponse(
            {
              leadTurns: yield* service.recent(
                params.workspaceId,
                params.channelId!,
                userId,
                limit
              ),
            },
            resolution,
            request,
            { headers: { 'cache-control': 'private, no-store' } }
          )
        const payload = {
          leadTurn:
            operation === 'status'
              ? yield* service.status({
                  workspaceId: params.workspaceId,
                  intentId: params.intentId!,
                  userId,
                })
              : targetSessionId === undefined
                ? yield* service.latest(params.workspaceId, params.channelId!, userId)
                : yield* service.latestForTarget(
                    params.workspaceId,
                    params.channelId!,
                    targetSessionId.trim(),
                    userId
                  ),
        }
        return workspaceJsonResponse(payload, resolution, request, {
          headers: { 'cache-control': 'private, no-store' },
        })
      })
    )
  })
}

export function handleLeadTurnRequest(
  request: Request,
  params: Readonly<{ workspaceId: string; intentId?: string; channelId?: string }>,
  operation: LeadTurnOperation
): Promise<Response> {
  return runRequest(
    provideRequestDatabase(handleLeadTurnRequestProgram(request, params, operation)),
    {
      request,
      mapping: (error) =>
        workspaceRouteResponse(error, request, () => workspaceUnavailableResponse(request)),
    }
  )
}
