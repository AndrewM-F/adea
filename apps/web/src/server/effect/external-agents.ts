/**
 * External durable agents (#387) on the Effect request boundary: the person's links under
 * `/api/v1/account/external-agents` (desktop guard, then the principal gate, as the account routes)
 * and the MCP endpoint the provider's agent calls (its connector token is its only credential).
 * The handlers in `server/external-agent-request.ts` answer their own errors.
 */
import {
  acknowledgeExternalAgentReplies,
  type AgentHqDatabase,
  createExternalAgentConnection,
  externalAgentConnectionForToken,
  externalAgentReplyTarget,
  listExternalAgentConnections,
  listExternalAgentReplies,
  recordExternalAgentDelivery,
  revokeExternalAgentConnection,
  settleExternalAgentDelivery,
  storeExternalAgentReply,
} from '@adea-ai/db'
import { Effect } from 'effect'

import { provideRequestDatabase } from '../database'
import { desktopTrustedOrigins, rejectUntrustedDesktopWorkspaceRequest } from '../desktop-workspace'
import {
  externalAgentAcknowledgeResponse,
  externalAgentCreateResponse,
  externalAgentDeliveryResponse,
  externalAgentDeliverySettleResponse,
  externalAgentListResponse,
  externalAgentMcpResponse,
  externalAgentRepliesResponse,
  externalAgentRevokeResponse,
  type ExternalAgentStore,
} from '../external-agent-request'
import type { WorkspacePrincipalResolution } from '../workspace-principal'
import { settledStep } from './boundary'
import { RequestDatabase, requestDatabaseClient } from './database'
import {
  routeFailureResponse,
  type WorkspaceRouteFailure,
  WorkspaceRouteGuardRefused,
  WorkspaceRouteUnauthenticated,
} from './error-catalogue'
import { RequestAuthority } from './request-authority'
import { RuntimeConfig } from './runtime-config'

/** The relay store, bound to one request's database. */
function externalAgentStore(database: AgentHqDatabase): ExternalAgentStore {
  return {
    create: (principal, input) => createExternalAgentConnection(database, principal, input),
    list: (principal) => listExternalAgentConnections(database, principal),
    revoke: (principal, id) => revokeExternalAgentConnection(database, principal, id),
    record: (principal, id, input) => recordExternalAgentDelivery(database, principal, id, input),
    settle: (principal, id, key, outcome) =>
      settleExternalAgentDelivery(database, principal, id, key, outcome),
    replies: (principal, id) => listExternalAgentReplies(database, principal, id),
    acknowledge: (principal, id, replyIds) =>
      acknowledgeExternalAgentReplies(database, principal, id, replyIds),
    connection: (tokenDigest) => externalAgentConnectionForToken(database, tokenDigest),
    target: (input) => externalAgentReplyTarget(database, input),
    store: (target, input) => storeExternalAgentReply(database, target, input),
  }
}

export const externalAgentRouteMapping =
  (request: Request) =>
  (error: WorkspaceRouteFailure): Response =>
    routeFailureResponse(error, request)

function guard(request: Request) {
  return Effect.gen(function* () {
    const config = yield* RuntimeConfig
    const rejected = rejectUntrustedDesktopWorkspaceRequest(
      request,
      desktopTrustedOrigins(config.environment)
    )
    if (rejected) return yield* Effect.fail(new WorkspaceRouteGuardRefused({ response: rejected }))
  })
}

function principalOf(
  request: Request
): Effect.Effect<
  WorkspacePrincipalResolution,
  WorkspaceRouteUnauthenticated,
  RequestAuthority | RequestDatabase
> {
  return Effect.gen(function* () {
    const authority = yield* RequestAuthority
    const database = yield* requestDatabaseClient
    const resolution = yield* settledStep(() => authority.resolvePrincipal(request, { database }))
    if (!resolution) return yield* Effect.fail(new WorkspaceRouteUnauthenticated())
    return resolution
  })
}

export type ExternalAgentProgram = Effect.Effect<
  Response,
  WorkspaceRouteFailure,
  RequestAuthority | RuntimeConfig
>

type Handler = (
  request: Request,
  store: ExternalAgentStore,
  resolution: WorkspacePrincipalResolution
) => Promise<Response>

/** One account-scoped relay route: guard, principal, then the handler over the bound store. */
export function externalAgentAccountProgram(
  request: Request,
  handler: Handler
): ExternalAgentProgram {
  return provideRequestDatabase(
    Effect.gen(function* () {
      yield* guard(request)
      const resolution = yield* principalOf(request)
      const database = yield* RequestDatabase
      return yield* database.use((db) => handler(request, externalAgentStore(db), resolution))
    })
  )
}

export const externalAgentHandlers = {
  list: externalAgentListResponse,
  create: externalAgentCreateResponse,
  revoke:
    (connectionId: string): Handler =>
    (request, store, resolution) =>
      externalAgentRevokeResponse(request, store, resolution, connectionId),
  deliver:
    (connectionId: string): Handler =>
    (request, store, resolution) =>
      externalAgentDeliveryResponse(request, store, resolution, connectionId),
  settle:
    (connectionId: string, deliveryKey: string): Handler =>
    (request, store, resolution) =>
      externalAgentDeliverySettleResponse(request, store, resolution, connectionId, deliveryKey),
  replies:
    (connectionId: string): Handler =>
    (request, store, resolution) =>
      externalAgentRepliesResponse(request, store, resolution, connectionId),
  acknowledge:
    (connectionId: string): Handler =>
    (request, store, resolution) =>
      externalAgentAcknowledgeResponse(request, store, resolution, connectionId),
}

/** POST /api/mcp/external-agents: no session; the connector token is checked by the handler. */
export function externalAgentMcpProgram(request: Request): ExternalAgentProgram {
  return provideRequestDatabase(
    Effect.gen(function* () {
      const database = yield* RequestDatabase
      return yield* database.use((db) => externalAgentMcpResponse(request, externalAgentStore(db)))
    })
  )
}
