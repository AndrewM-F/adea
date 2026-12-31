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
  deleteExternalAgentSubscription,
  externalAgentCallbackVerified,
  externalAgentLinkForBearer,
  externalAgentOAuthClient,
  externalAgentReplyTarget,
  issueExternalAgentAuthorizationCode,
  issueExternalAgentOAuthTokens,
  listExternalAgentConnections,
  listExternalAgentReplies,
  listExternalAgentSubscriptions,
  recordExternalAgentDelivery,
  redeemExternalAgentAuthorizationCode,
  registerExternalAgentOAuthClient,
  renewExternalAgentConnectionToken,
  revokeExternalAgentConnection,
  rotateExternalAgentRefreshToken,
  saveExternalAgentSubscription,
  settleExternalAgentDelivery,
  ownedExternalAgentConnection,
  storeExternalAgentPost,
  externalAgentReceipts,
  storeExternalAgentReply,
} from '@adea-ai/db'
import { Effect } from 'effect'

import {
  externalAgentSharedFileDownloadResponse,
  externalAgentSharedFilesEndResponse,
  externalAgentSharedFileUploadResponse,
} from '../external-agent-files'

import { provideRequestDatabase } from '../database'
import { desktopTrustedOrigins, rejectUntrustedDesktopWorkspaceRequest } from '../desktop-workspace'
import {
  nudgeExternalAgentRelay,
  pushExternalAgentRelayStatus,
  revokeExternalAgentRelay,
} from '../external-agent-relay'
import { workerBindings } from '../worker-bindings'
import {
  externalAgentAuthorizeResponse,
  type ExternalAgentOAuthStore,
  externalAgentRegisterResponse,
  externalAgentRegisterTooManyResponse,
  externalAgentTokenResponse,
} from '../external-agent-oauth'
import {
  externalAgentAcknowledgeResponse,
  externalAgentCreateResponse,
  externalAgentDeliveryResponse,
  externalAgentDeliverySettleResponse,
  externalAgentListResponse,
  externalAgentMcpResponse,
  externalAgentRenewTokenResponse,
  externalAgentRepliesResponse,
  externalAgentRevokeResponse,
  type ExternalAgentStore,
  externalAgentSubscriptionsResponse,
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
import { takeAddressRequest } from './guest-shares'
import { RequestAuthority } from './request-authority'
import { RuntimeConfig } from './runtime-config'

/** The relay store, bound to one request's database. */
function externalAgentStore(database: AgentHqDatabase): ExternalAgentStore {
  return {
    create: (principal, input) => createExternalAgentConnection(database, principal, input),
    list: (principal) => listExternalAgentConnections(database, principal),
    renewToken: (principal, id, tokenDigest) =>
      renewExternalAgentConnectionToken(database, principal, id, tokenDigest),
    revoke: (principal, id) => revokeExternalAgentConnection(database, principal, id),
    record: (principal, id, input) => recordExternalAgentDelivery(database, principal, id, input),
    settle: (principal, id, key, outcome) =>
      settleExternalAgentDelivery(database, principal, id, key, outcome),
    replies: (principal, id) => listExternalAgentReplies(database, principal, id),
    acknowledge: (principal, id, replyIds) =>
      acknowledgeExternalAgentReplies(database, principal, id, replyIds),
    subscriptions: (principal, id, now) =>
      listExternalAgentSubscriptions(database, principal, id, now),
    link: (digest, now) => externalAgentLinkForBearer(database, digest, now),
    target: (input) => externalAgentReplyTarget(database, input),
    store: (target, input) => storeExternalAgentReply(database, target, input),
    storePost: (input) => storeExternalAgentPost(database, input),
    receipts: (connectionId, replyIds) => externalAgentReceipts(database, connectionId, replyIds),
    callbackVerified: (input) => externalAgentCallbackVerified(database, input),
    saveSubscription: (input) => saveExternalAgentSubscription(database, input),
    deleteSubscription: (input) => deleteExternalAgentSubscription(database, input),
  }
}

/** The OAuth store for provider connectors, bound to one request's database. */
function externalAgentOAuthStore(database: AgentHqDatabase): ExternalAgentOAuthStore {
  return {
    registerClient: (input) => registerExternalAgentOAuthClient(database, input),
    client: (clientId) => externalAgentOAuthClient(database, clientId),
    issueCode: (input) => issueExternalAgentAuthorizationCode(database, input),
    redeemCode: (input) => redeemExternalAgentAuthorizationCode(database, input),
    issueTokens: (input) => issueExternalAgentOAuthTokens(database, input),
    rotate: (input) => rotateExternalAgentRefreshToken(database, input),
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
  renewToken:
    (connectionId: string): Handler =>
    (request, store, resolution) =>
      externalAgentRenewTokenResponse(request, store, resolution, connectionId),
  revoke:
    (connectionId: string): Handler =>
    async (request, store, resolution) => {
      const response = await externalAgentRevokeResponse(request, store, resolution, connectionId)
      if (response.status === 200)
        await revokeExternalAgentRelay(workerBindings()?.EXTERNAL_AGENT_RELAY, connectionId)
      return response
    },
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
  subscriptions:
    (connectionId: string): Handler =>
    (request, store, resolution) =>
      externalAgentSubscriptionsResponse(request, store, resolution, connectionId),
}

const oauthHandlers = {
  register: externalAgentRegisterResponse,
  authorize: externalAgentAuthorizeResponse,
  token: externalAgentTokenResponse,
}

/**
 * The OAuth endpoints a provider's connector signs in with: no session; the person approves with
 * the connection key Adea showed them, which names the link. Registering a client needs no
 * credential and writes a row, so it draws from a per-address budget first.
 */
export function externalAgentOAuthProgram(
  request: Request,
  endpoint: keyof typeof oauthHandlers
): ExternalAgentProgram {
  return provideRequestDatabase(
    Effect.gen(function* () {
      if (endpoint === 'register') {
        const budget = yield* takeAddressRequest(request, 'external-agent-register')
        if (!budget.allowed) return externalAgentRegisterTooManyResponse(budget.retryAfterSeconds)
      }
      const database = yield* RequestDatabase
      return yield* database.use((db) =>
        oauthHandlers[endpoint](request, externalAgentOAuthStore(db))
      )
    })
  )
}

/** GET /api/v1/account/external-agents/:connectionId/replies/stream: desktop push WebSocket. */
export function externalAgentStreamProgram(
  request: Request,
  connectionId: string
): ExternalAgentProgram {
  return provideRequestDatabase(
    Effect.gen(function* () {
      yield* guard(request)
      const resolution = yield* principalOf(request)
      const database = yield* RequestDatabase
      const connection = yield* database.use((db) =>
        ownedExternalAgentConnection(db, resolution.principal, connectionId)
      )
      if (!connection) {
        return Response.json(
          { code: 'not_found', message: 'Not found' },
          { status: 404, headers: { 'cache-control': 'private, no-store' } }
        )
      }
      const namespace = workerBindings()?.EXTERNAL_AGENT_RELAY
      if (!namespace) {
        return Response.json(
          { code: 'stream_unavailable', message: 'Push stream is not available' },
          { status: 503, headers: { 'cache-control': 'private, no-store' } }
        )
      }
      const stub = namespace.get(namespace.idFromName(connection.id) as never)
      return yield* settledStep(() =>
        stub.fetch(
          new Request('https://external-agent-relay/connect', {
            method: 'GET',
            headers: { upgrade: 'websocket' },
          })
        )
      )
    })
  )
}

/** POST /api/mcp/external-agents: no session; the connector token is checked by the handler. */
export function externalAgentMcpProgram(request: Request): ExternalAgentProgram {
  return provideRequestDatabase(
    Effect.gen(function* () {
      const database = yield* RequestDatabase
      const namespace = workerBindings()?.EXTERNAL_AGENT_RELAY
      return yield* database.use((db) =>
        externalAgentMcpResponse(
          request,
          externalAgentStore(db),
          undefined,
          undefined,
          (id) => nudgeExternalAgentRelay(namespace, id),
          (id, frame) => pushExternalAgentRelayStatus(namespace, id, frame)
        )
      )
    })
  )
}

/** POST upload of one short-lived shared file for a link the person owns. */
export function externalAgentSharedFileUploadProgram(
  request: Request,
  connectionId: string
): ExternalAgentProgram {
  return provideRequestDatabase(
    Effect.gen(function* () {
      yield* guard(request)
      const resolution = yield* principalOf(request)
      const database = yield* RequestDatabase
      return yield* database.use((db) =>
        externalAgentSharedFileUploadResponse(request, db, resolution.principal, connectionId)
      )
    })
  )
}

/** DELETE every shared file of a link the person owns, so links already sent stop working. */
export function externalAgentSharedFilesEndProgram(
  request: Request,
  connectionId: string
): ExternalAgentProgram {
  return provideRequestDatabase(
    Effect.gen(function* () {
      yield* guard(request)
      const resolution = yield* principalOf(request)
      const database = yield* RequestDatabase
      return yield* database.use((db) =>
        externalAgentSharedFilesEndResponse(db, resolution.principal, connectionId)
      )
    })
  )
}

/** GET a shared file by its unguessable token. No session: the agent fetches it. */
export function externalAgentSharedFileDownloadProgram(
  request: Request,
  token: string
): ExternalAgentProgram {
  return provideRequestDatabase(
    Effect.gen(function* () {
      const database = yield* RequestDatabase
      return yield* database.use((db) =>
        externalAgentSharedFileDownloadResponse(request, db, token)
      )
    })
  )
}
