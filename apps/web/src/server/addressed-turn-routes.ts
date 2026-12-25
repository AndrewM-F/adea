import { routeFailureResponse } from './effect/error-catalogue'
import 'server-only'

import type {
  ApiAddressedTurnCancelResponse,
  ApiAddressedTurnPage,
  ApiAddressedTurnResponse,
} from '@adea-ai/api-client'
import {
  addressGroupTurn,
  cancelGroupTurn,
  listAddressedTurnsForUser,
  readGroupAddressRequest,
} from '@adea-ai/db'
import { Effect } from 'effect'

import {
  addressedTurnErrorResponse,
  addressedTurnReplayErrorResponse,
  ADDRESSED_TURN_BODY_LIMIT,
  ADDRESSED_TURN_CANCEL_BODY_LIMIT,
  parseAddressedTurnBody,
  parseAddressedTurnQuery,
} from './addressed-turn-request'
import { readBoundedRequestBytes } from './bounded-request-body'
import { isConversationUuid } from './conversation-request'
import { provideRequestDatabase } from './database'
import type { RequestAuthority } from './effect/request-authority'
import { RequestDatabase, requestDatabaseClient, requestDatabaseOpener } from './effect/database'
import { runRequest, runWriteRequest } from './effect/boundary'
import {
  authorizeWorkspaceRoute,
  guardWorkspaceRoute,
  resolveWorkspaceRoutePrincipal,
  type WorkspaceRouteFailure,
  WorkspaceRouteInvalidRequest,
  WorkspaceRouteUnavailable,
  workspaceRouteCommandStep,
} from './effect/workspace-route'
import { authorizeConversationWriteEffect } from './workspace-authorization'
import type { WorkspacePrincipalResolution } from './workspace-principal'
import { workspaceJsonResponse } from './workspace-response'

export type AddressedTurnParams = Readonly<{
  channelId: string
  turnId?: string
  workspaceId: string
}>

/**
 * The checks every addressed-turn route makes, in the order its Promise handler always made them:
 * the desktop origin guard, the path ids (and, for cancel, the turn id), the principal (401), then
 * the permission: a conversation write for the writes, the workspace read for the reads.
 */
const admitAddressedTurnRoute = (
  request: Request,
  params: AddressedTurnParams,
  write: boolean,
  pathIsValid: boolean
) =>
  Effect.gen(function* () {
    yield* guardWorkspaceRoute(request)
    if (!pathIsValid) return yield* Effect.fail(new WorkspaceRouteUnavailable())
    const resolution = yield* resolveWorkspaceRoutePrincipal(request)
    if (write) {
      const database = yield* requestDatabaseClient
      const allowed = yield* authorizeConversationWriteEffect(
        resolution.principal,
        params.workspaceId,
        { channelId: params.channelId },
        database
      )
      if (!allowed) return yield* Effect.fail(new WorkspaceRouteUnavailable())
    } else {
      yield* authorizeWorkspaceRoute(resolution, 'workspace.read', params.workspaceId)
    }
    return resolution
  })

const addressedPathIsValid = (params: AddressedTurnParams) =>
  isConversationUuid(params.workspaceId) && isConversationUuid(params.channelId)

/** The one HTTP mapping of an addressed-turn route: its own store table answers the store failures. */
const addressedTurnMapping =
  (
    request: Request,
    commandFailed: (cause: unknown, resolution: WorkspacePrincipalResolution) => Response
  ) =>
  (error: WorkspaceRouteFailure): Response =>
    routeFailureResponse(error, request, commandFailed)

/**
 * Authenticated product handlers over the durable addressed-turn coordinator (M15.02, #1179).
 * Principal resolution and the workspace gate come first; the coordinator then re-proves the addresser,
 * the trigger binding and the Agent's enlistment in its own transaction, so a request that was valid when
 * it was sent but is stale by the time it runs dispatches nothing.
 */
export const addressTurnRequestProgram = (
  request: Request,
  params: AddressedTurnParams
): Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority | RequestDatabase> =>
  Effect.gen(function* () {
    const resolution = yield* admitAddressedTurnRoute(
      request,
      params,
      true,
      addressedPathIsValid(params)
    )
    const openDatabase = yield* requestDatabaseOpener
    const bytes = yield* Effect.promise(() =>
      readBoundedRequestBytes(request, ADDRESSED_TURN_BODY_LIMIT)
    )
    let parsed: ReturnType<typeof parseAddressedTurnBody> = null
    try {
      parsed = bytes ? parseAddressedTurnBody(JSON.parse(new TextDecoder().decode(bytes))) : null
    } catch {
      parsed = null
    }
    if (!parsed) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
    const input = parsed
    return yield* workspaceRouteCommandStep(resolution, async () => {
      const result = await addressGroupTurn(
        openDatabase(),
        params.workspaceId,
        params.channelId,
        resolution.principal,
        input
      )
      const payload: ApiAddressedTurnResponse = {
        created: result.created,
        dispatch: result.dispatch,
        turn: result.turn,
      }
      return workspaceJsonResponse(payload, resolution, request, {
        headers: { 'cache-control': 'private, no-store' },
        status: result.created ? 201 : 200,
      })
    })
  })

export function addressTurnRequest(
  request: Request,
  params: AddressedTurnParams
): Promise<Response> {
  return runWriteRequest(provideRequestDatabase(addressTurnRequestProgram(request, params)), {
    request,
    mapping: addressedTurnMapping(request, (cause, resolution) =>
      addressedTurnErrorResponse(cause, resolution, request)
    ),
  })
}

export const listTurnsRequestProgram = (
  request: Request,
  params: AddressedTurnParams
): Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority | RequestDatabase> =>
  Effect.gen(function* () {
    const resolution = yield* admitAddressedTurnRoute(
      request,
      params,
      false,
      addressedPathIsValid(params)
    )
    const openDatabase = yield* requestDatabaseOpener
    const parameters = new URL(request.url).searchParams
    if (parameters.has('requestMessageId')) {
      const values = parameters.getAll('requestMessageId')
      if (
        [...parameters.keys()].length !== 1 ||
        values.length !== 1 ||
        !isConversationUuid(values[0])
      )
        return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
      const requestMessageId = values[0]!
      return yield* workspaceRouteCommandStep(resolution, async () => {
        const groupAddressRequest = await readGroupAddressRequest(
          openDatabase(),
          params.workspaceId,
          params.channelId,
          requestMessageId,
          resolution.principal
        )
        return workspaceJsonResponse({ groupAddressRequest }, resolution, request, {
          headers: { 'cache-control': 'private, no-store' },
        })
      })
    }
    const query = parseAddressedTurnQuery(new URL(request.url))
    if (!query) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
    return yield* workspaceRouteCommandStep(resolution, async () => {
      const page = await listAddressedTurnsForUser(
        openDatabase(),
        params.workspaceId,
        params.channelId,
        resolution.principal,
        query
      )
      const payload: ApiAddressedTurnPage = { nextAfter: page.nextAfter, turns: page.turns }
      return workspaceJsonResponse(payload, resolution, request, {
        headers: { 'cache-control': 'private, no-store' },
      })
    })
  })

export function listTurnsRequest(request: Request, params: AddressedTurnParams): Promise<Response> {
  return runRequest(provideRequestDatabase(listTurnsRequestProgram(request, params)), {
    request,
    // A replay failure is an error the client retries, never an empty or short page it would page past.
    mapping: addressedTurnMapping(request, (cause, resolution) =>
      addressedTurnReplayErrorResponse(cause, resolution, request)
    ),
  })
}

/**
 * Cancellation carries no input: only an empty body, or a JSON object with no keys, is accepted. Any
 * other body, or one that does not parse, is refused.
 */
function isEmptyCancelBody(bytes: Uint8Array): boolean {
  try {
    const body = bytes.byteLength ? JSON.parse(new TextDecoder().decode(bytes)) : {}
    return (
      Boolean(body) &&
      typeof body === 'object' &&
      !Array.isArray(body) &&
      Object.keys(body).length === 0
    )
  } catch {
    return false
  }
}

export const cancelTurnRequestProgram = (
  request: Request,
  params: AddressedTurnParams
): Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority | RequestDatabase> =>
  Effect.gen(function* () {
    const resolution = yield* admitAddressedTurnRoute(
      request,
      params,
      true,
      addressedPathIsValid(params) && isConversationUuid(params.turnId)
    )
    const openDatabase = yield* requestDatabaseOpener
    // Cancel carries no input: the turn is named by the path, the actor by the session. Only a body that is
    // genuinely absent reads as "no input"; an oversized, malformed-length or failed read is refused before
    // any side effect, because cancellation cannot be undone.
    const bodyless =
      request.body === null &&
      (request.headers.get('content-length') === null ||
        request.headers.get('content-length') === '0')
    const bytes = bodyless
      ? new Uint8Array(0)
      : yield* Effect.promise(() =>
          readBoundedRequestBytes(request, ADDRESSED_TURN_CANCEL_BODY_LIMIT)
        )
    if (bytes === null || !isEmptyCancelBody(bytes))
      return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
    const turnId = params.turnId!
    return yield* workspaceRouteCommandStep(resolution, async () => {
      const result = await cancelGroupTurn(
        openDatabase(),
        params.workspaceId,
        params.channelId,
        resolution.principal,
        turnId
      )
      const payload: ApiAddressedTurnCancelResponse = {
        runtimeCancelRequested: result.runtimeCancelRequested,
        turn: result.turn,
      }
      return workspaceJsonResponse(payload, resolution, request, {
        headers: { 'cache-control': 'private, no-store' },
      })
    })
  })

export function cancelTurnRequest(
  request: Request,
  params: AddressedTurnParams
): Promise<Response> {
  return runWriteRequest(provideRequestDatabase(cancelTurnRequestProgram(request, params)), {
    request,
    mapping: addressedTurnMapping(request, (cause, resolution) =>
      addressedTurnErrorResponse(cause, resolution, request)
    ),
  })
}
