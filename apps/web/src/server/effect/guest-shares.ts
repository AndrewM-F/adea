/**
 * Guest shares (#409) on the Effect request boundary. The owner's routes: desktop guard, the
 * principal gate, then the handler over the bound store. The guest's routes: no session; the
 * handler checks the capability token. Every route answers 404 while the deployment leaves
 * `ADEA_GUEST_SHARES` unset.
 */
import {
  type AgentHqDatabase,
  createGuestShare,
  decideGuestFeedback,
  listGuestFeedback,
  listGuestShares,
  openGuestShare,
  revokeGuestShare,
  submitGuestFeedback,
} from '@adea-ai/db'
import { newGuestShareSecret } from '@adea-ai/api-client/guest-shares'
import { Effect } from 'effect'

import { provideRequestDatabase } from '../database'
import { desktopTrustedOrigins, rejectUntrustedDesktopWorkspaceRequest } from '../desktop-workspace'
import {
  guestFeedbackDecisionResponse,
  guestMissing,
  guestShareCreateResponse,
  guestShareFeedbackListResponse,
  guestShareFeedbackResponse,
  guestShareListResponse,
  guestShareOpenResponse,
  guestShareRevokeResponse,
  guestSharesEnabled,
  type GuestShareStore,
} from '../guest-share-request'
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
  }
}

export const guestShareRouteMapping =
  (request: Request) =>
  (error: WorkspaceRouteFailure): Response =>
    routeFailureResponse(error, request)

type OwnerHandler = (
  request: Request,
  store: GuestShareStore,
  resolution: WorkspacePrincipalResolution
) => Promise<Response>

export type GuestShareProgram = Effect.Effect<
  Response,
  WorkspaceRouteFailure,
  RequestAuthority | RuntimeConfig
>

/** One owner route: off unless enabled, then guard, principal, and the handler. */
export function guestShareOwnerProgram(request: Request, handler: OwnerHandler): GuestShareProgram {
  return provideRequestDatabase(
    Effect.gen(function* () {
      const config = yield* RuntimeConfig
      if (!guestSharesEnabled(config.environment)) return guestMissing()
      const rejected = rejectUntrustedDesktopWorkspaceRequest(
        request,
        desktopTrustedOrigins(config.environment)
      )
      if (rejected)
        return yield* Effect.fail(new WorkspaceRouteGuardRefused({ response: rejected }))
      const authority = yield* RequestAuthority
      const client = yield* requestDatabaseClient
      const resolution = yield* settledStep(() =>
        authority.resolvePrincipal(request, { database: client })
      )
      if (!resolution) return yield* Effect.fail(new WorkspaceRouteUnauthenticated())
      const database = yield* RequestDatabase
      return yield* database.use((db) => handler(request, guestShareStore(db), resolution))
    })
  )
}

/** One guest route: off unless enabled; no session. */
export function guestShareGuestProgram(
  request: Request,
  route: 'open' | 'feedback'
): GuestShareProgram {
  return provideRequestDatabase(
    Effect.gen(function* () {
      const config = yield* RuntimeConfig
      if (!guestSharesEnabled(config.environment)) return guestMissing()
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
    (request, store, resolution) =>
      guestShareCreateResponse(
        request,
        store,
        resolution,
        workspaceId,
        channelId,
        newGuestShareSecret()
      ),
  revoke:
    (workspaceId: string, shareId: string): OwnerHandler =>
    (request, store, resolution) =>
      guestShareRevokeResponse(request, store, resolution, workspaceId, shareId),
  feedback:
    (workspaceId: string, shareId: string): OwnerHandler =>
    (request, store, resolution) =>
      guestShareFeedbackListResponse(request, store, resolution, workspaceId, shareId),
  decide:
    (workspaceId: string, feedbackId: string): OwnerHandler =>
    (request, store, resolution) =>
      guestFeedbackDecisionResponse(request, store, resolution, workspaceId, feedbackId),
}
