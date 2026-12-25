/**
 * Guest shares (#409) on the Effect request boundary. The owner's routes: desktop guard, the
 * write-origin and JSON check on writes, the principal gate, the conversation write check on
 * create, then the handler over the bound store. The guest's routes: no session; a per-address
 * request budget, then the handler checks the capability token. Every route answers 404 unless the
 * deployment sets `ADEA_GUEST_SHARES=enabled`.
 */
import {
  type AgentHqDatabase,
  createGuestShare,
  decideGuestFeedback,
  listGuestFeedback,
  listGuestShares,
  openGuestShare,
  readGuestSharePolicy,
  revokeGuestShare,
  setGuestSharePolicy,
  submitGuestFeedback,
} from '@adea-ai/db'
import { guestSha256Hex, newGuestShareSecret } from '@adea-ai/api-client/guest-shares'
import { Effect } from 'effect'

import { provideRequestDatabase } from '../database'
import { desktopTrustedOrigins, rejectUntrustedDesktopWorkspaceRequest } from '../desktop-workspace'
import { createSyncRateLimiter } from '../device-sync-rate-limit'
import {
  guestFeedbackDecisionResponse,
  guestMissing,
  guestShareAccountRequired,
  guestShareCreateResponse,
  guestShareFeedbackListResponse,
  guestShareFeedbackResponse,
  guestLinkOrigin,
  guestShareListResponse,
  guestSharePolicyResponse,
  guestSharePolicyUpdateResponse,
  guestShareOpenResponse,
  guestShareRevokeResponse,
  guestSharesEnabled,
  type GuestShareStore,
  GUEST_REQUESTS_PER_MINUTE,
  guestAddressBucket,
  guestShareWriteRefusal,
  guestTooManyRequests,
} from '../guest-share-request'
import { type GuestShareLimiter, workerBindings } from '../worker-bindings'
import { authorizeConversationWriteEffect } from '../workspace-authorization'
import type { WorkspacePrincipalResolution } from '../workspace-principal'
import { settledStep } from './boundary'
import { RequestDatabase, requestDatabaseClient } from './database'
import {
  routeFailureResponse,
  type WorkspaceRouteFailure,
  WorkspaceRouteGuardRefused,
  WorkspaceRouteUnauthenticated,
  WorkspaceRouteUnavailable,
} from './error-catalogue'
import { RequestAuthority } from './request-authority'
import { RuntimeConfig } from './runtime-config'

function guestShareStore(database: AgentHqDatabase): GuestShareStore {
  return {
    create: (principal, input) => createGuestShare(database, principal, input),
    list: (principal, workspaceId, channelId) =>
      listGuestShares(database, principal, workspaceId, channelId),
    revoke: (principal, workspaceId, shareId) =>
      revokeGuestShare(database, principal, workspaceId, shareId),
    feedback: (principal, workspaceId, shareId) =>
      listGuestFeedback(database, principal, workspaceId, shareId),
    decide: (principal, workspaceId, feedbackId, decision) =>
      decideGuestFeedback(database, principal, workspaceId, feedbackId, decision),
    open: (input) => openGuestShare(database, input),
    submit: (input) => submitGuestFeedback(database, input),
    policy: (principal, workspaceId) => readGuestSharePolicy(database, principal, workspaceId),
    setPolicy: (principal, workspaceId, enabled) =>
      setGuestSharePolicy(database, principal, workspaceId, enabled),
  }
}

export const guestShareRouteMapping =
  (request: Request) =>
  (error: WorkspaceRouteFailure): Response =>
    routeFailureResponse(error, request)

type OwnerHandler = (
  request: Request,
  store: GuestShareStore,
  resolution: WorkspacePrincipalResolution,
  environment: Readonly<Record<string, string | undefined>>
) => Promise<Response>

export type GuestShareProgram = Effect.Effect<
  Response,
  WorkspaceRouteFailure,
  RequestAuthority | RuntimeConfig
>

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * One owner route: off unless enabled, then the desktop guard and, on writes, the origin and JSON
 * check, the principal, and the handler. `create` names the conversation a new link would show:
 * the owner must be able to write it (the workspace write role, or a members-only project's editor,
 * in a workspace not waiting for deletion), the same check a message write passes, and a temporary
 * session is refused before anything is read.
 */
export function guestShareOwnerProgram(
  request: Request,
  handler: OwnerHandler,
  create?: Readonly<{ workspaceId: string; channelId: string }>
): GuestShareProgram {
  return provideRequestDatabase(
    Effect.gen(function* () {
      const config = yield* RuntimeConfig
      if (!guestSharesEnabled(config.environment)) return guestMissing()
      const trustedOrigins = desktopTrustedOrigins(config.environment)
      const rejected = rejectUntrustedDesktopWorkspaceRequest(request, trustedOrigins)
      if (rejected)
        return yield* Effect.fail(new WorkspaceRouteGuardRefused({ response: rejected }))
      const refusedWrite = guestShareWriteRefusal(request, trustedOrigins)
      if (refusedWrite)
        return yield* Effect.fail(new WorkspaceRouteGuardRefused({ response: refusedWrite }))
      const authority = yield* RequestAuthority
      const client = yield* requestDatabaseClient
      const resolution = yield* settledStep(() =>
        authority.resolvePrincipal(request, { database: client })
      )
      if (!resolution) return yield* Effect.fail(new WorkspaceRouteUnauthenticated())
      if (create && UUID.test(create.workspaceId) && UUID.test(create.channelId)) {
        if (resolution.temporary) return guestShareAccountRequired(resolution, request)
        const allowed = yield* authorizeConversationWriteEffect(
          resolution.principal,
          create.workspaceId,
          { channelId: create.channelId },
          client
        )
        if (!allowed) return yield* Effect.fail(new WorkspaceRouteUnavailable())
      }
      const database = yield* RequestDatabase
      return yield* database.use((db) =>
        handler(request, guestShareStore(db), resolution, config.environment)
      )
    })
  )
}

/** Where the Worker has no rate-limit binding (local development, tests): this isolate's count. */
const isolateLimiter = createSyncRateLimiter({ limit: GUEST_REQUESTS_PER_MINUTE, windowMs: 60_000 })

/**
 * Draws one call without a session from the address's budget (an IPv6 address's /64) in `scope`:
 * the guest routes share one, and registering an external agent's OAuth client and creating a
 * guest identity each have their own. The key is a digest of the address, which is not kept
 * anywhere: Cloudflare's rate limiter counts it for a minute. A limiter that fails falls back to
 * this isolate's own count rather than letting every call through.
 */
export function takeAddressRequest(
  request: Request,
  scope: 'guest-shares' | 'external-agent-register' | 'guest-identity',
  limiter: GuestShareLimiter | undefined = workerBindings()?.GUEST_SHARE_LIMITER,
  nowMs: number = Date.now()
): Effect.Effect<Readonly<{ allowed: boolean; retryAfterSeconds: number }>> {
  return Effect.gen(function* () {
    const address = guestAddressBucket(request.headers.get('cf-connecting-ip') ?? 'unknown')
    const key = (yield* Effect.promise(() => guestSha256Hex(`${scope}:${address}`))).slice(0, 32)
    if (limiter) {
      const outcome = yield* Effect.tryPromise(() => limiter.limit({ key })).pipe(
        Effect.catch(() => Effect.succeed(undefined))
      )
      if (outcome) return { allowed: outcome.success, retryAfterSeconds: 60 }
    }
    return isolateLimiter.take(key, nowMs)
  })
}

/** One guest route: off unless enabled; no session; a per-address budget before any read. */
export function guestShareGuestProgram(
  request: Request,
  route: 'open' | 'feedback',
  limiter?: GuestShareLimiter
): GuestShareProgram {
  return provideRequestDatabase(
    Effect.gen(function* () {
      const config = yield* RuntimeConfig
      if (!guestSharesEnabled(config.environment)) return guestMissing()
      const budget = yield* takeAddressRequest(
        request,
        'guest-shares',
        limiter ?? workerBindings()?.GUEST_SHARE_LIMITER
      )
      if (!budget.allowed) return guestTooManyRequests(budget.retryAfterSeconds)
      const database = yield* RequestDatabase
      return yield* database.use((db) =>
        route === 'open'
          ? guestShareOpenResponse(request, guestShareStore(db))
          : guestShareFeedbackResponse(request, guestShareStore(db))
      )
    })
  )
}

export const guestShareHandlers = {
  list:
    (workspaceId: string, channelId: string): OwnerHandler =>
    (request, store, resolution) =>
      guestShareListResponse(request, store, resolution, workspaceId, channelId),
  create:
    (workspaceId: string, channelId: string): OwnerHandler =>
    (request, store, resolution, environment) =>
      guestShareCreateResponse(
        request,
        store,
        resolution,
        workspaceId,
        channelId,
        newGuestShareSecret(),
        new Date(),
        guestLinkOrigin(environment)
      ),
  revoke:
    (workspaceId: string, shareId: string): OwnerHandler =>
    (request, store, resolution) =>
      guestShareRevokeResponse(request, store, resolution, workspaceId, shareId),
  feedback:
    (workspaceId: string, shareId: string): OwnerHandler =>
    (request, store, resolution) =>
      guestShareFeedbackListResponse(request, store, resolution, workspaceId, shareId),
  policy:
    (workspaceId: string): OwnerHandler =>
    (request, store, resolution) =>
      guestSharePolicyResponse(request, store, resolution, workspaceId),
  setPolicy:
    (workspaceId: string): OwnerHandler =>
    (request, store, resolution) =>
      guestSharePolicyUpdateResponse(request, store, resolution, workspaceId),
  decide:
    (workspaceId: string, feedbackId: string): OwnerHandler =>
    (request, store, resolution) =>
      guestFeedbackDecisionResponse(request, store, resolution, workspaceId, feedbackId),
}
