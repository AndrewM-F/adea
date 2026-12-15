import 'server-only'

import { Effect } from 'effect'

import { requestDatabaseClient } from './database'
import { conversationErrorResponse } from '../conversation-response'
import { authorizeConversationWriteEffect } from '../workspace-authorization'
import {
  routeFailureResponse,
  type WorkspaceRouteFailure,
  WorkspaceRouteUnavailable,
} from './error-catalogue'
import {
  authorizeWorkspaceRoute,
  guardWorkspaceRoute,
  resolveWorkspaceRoutePrincipal,
} from './workspace-route'

/**
 * The checks and the HTTP mapping of the channel and message routes that answer through the Effect
 * request boundary (adea#286). Every store failure is answered by the conversation error table, as
 * the Promise handlers always did; the shared failures keep the workspace routes' responses.
 */

/** The one HTTP mapping of the channel and message routes. */
export function channelRouteMapping(request: Request) {
  return (error: WorkspaceRouteFailure): Response =>
    routeFailureResponse(error, request, conversationErrorResponse)
}

/**
 * The channel detail routes: a missing principal is answered 404, not 401, as their own
 * `resolutionFor` always answered it. The guard runs first, then the principal, then the permission.
 */
export const admitChannelDetailRoute = (
  request: Request,
  permission: 'workspace.read' | 'workspace.update',
  workspaceId: string
) =>
  Effect.gen(function* () {
    yield* guardWorkspaceRoute(request)
    const resolution = yield* resolveWorkspaceRoutePrincipal(request).pipe(
      Effect.catchTag('WorkspaceRouteUnauthenticated', () =>
        Effect.fail(new WorkspaceRouteUnavailable())
      )
    )
    yield* authorizeWorkspaceRoute(resolution, permission, workspaceId)
    return resolution
  })

/**
 * The message write routes: the guard, the principal (401), then the conversation write check
 * (404) that names the channel or the message.
 */
export const admitConversationWriteRoute = (
  request: Request,
  workspaceId: string,
  target: Readonly<{ channelId: string } | { messageId: string }>
) =>
  Effect.gen(function* () {
    yield* guardWorkspaceRoute(request)
    const resolution = yield* resolveWorkspaceRoutePrincipal(request)
    const database = yield* requestDatabaseClient
    const allowed = yield* authorizeConversationWriteEffect(
      resolution.principal,
      workspaceId,
      target,
      database
    )
    if (!allowed) return yield* Effect.fail(new WorkspaceRouteUnavailable())
    return resolution
  })
