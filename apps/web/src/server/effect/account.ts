/**
 * The account-wide directory routes (`GET /api/v1/account/*`) on the Effect request boundary.
 *
 * Each route is one program: the desktop guard, the principal gate, then the directory handler. The
 * two early answers (a refused desktop caller, an unauthenticated caller) are tagged errors that
 * `accountRouteMapping` turns back into the responses the Promise handlers sent before. The directory
 * handlers in `server/account-directory-request.ts` already answer their own errors, so they run as
 * Promise code through `Effect.promise`.
 */
import { RequestAuthority } from './request-authority'
import {
  accountAgentDirectory,
  accountConversationInbox,
  accountWorkspaceSummaries,
  findAccountAgent,
  findAccountConversation,
} from '@adea-ai/db'
import { Effect } from 'effect'

import {
  accountAgentDirectoryResponse,
  accountAgentLookupResponse,
  accountConversationInboxResponse,
  accountConversationLookupResponse,
} from '../account-directory-request'
import { provideRequestDatabase } from '../database'
import { desktopTrustedOrigins, rejectUntrustedDesktopWorkspaceRequest } from '../desktop-workspace'
import { type WorkspacePrincipalResolution } from '../workspace-principal'
import { workspaceJsonResponse } from '../workspace-response'
import {
  routeFailureResponse,
  type WorkspaceRouteFailure,
  WorkspaceRouteGuardRefused,
  WorkspaceRouteUnauthenticated,
} from './error-catalogue'
import { settledStep } from './boundary'
import { RequestDatabase, requestDatabaseClient } from './database'
import { RuntimeConfig } from './runtime-config'

/**
 * The HTTP answer for each expected failure of the account routes, as the Promise handlers gave it.
 * The failures are the shared workspace route tags, answered by the one error catalogue.
 */
export const accountRouteMapping =
  (request: Request) =>
  (error: WorkspaceRouteFailure): Response =>
    routeFailureResponse(error, request)

/** The desktop guard, against the trusted origins of the runtime configuration. */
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

/** The principal gate: a missing principal is `401`; a rejected lookup stays a defect. */
function principal(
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

/** Every account program: the shared workspace failures, over the request ports the boundary provides. */
export type AccountProgram = Effect.Effect<
  Response,
  WorkspaceRouteFailure,
  RequestAuthority | RuntimeConfig
>

/** GET /api/v1/account/agents */
export function accountAgentsProgram(request: Request): AccountProgram {
  return provideRequestDatabase(
    Effect.gen(function* () {
      yield* guard(request)
      const resolution = yield* principal(request)
      const database = yield* RequestDatabase
      return yield* database.use((db) =>
        accountAgentDirectoryResponse(request, db, resolution, accountAgentDirectory)
      )
    })
  )
}

/** GET /api/v1/account/agents/:agentId. `params` is read after the guard, as before. */
export function accountAgentLookupProgram(
  request: Request,
  params: Promise<{ agentId: string }> | { agentId: string }
): AccountProgram {
  return provideRequestDatabase(
    Effect.gen(function* () {
      yield* guard(request)
      const { agentId } = yield* Effect.promise(async () => await params)
      const resolution = yield* principal(request)
      const database = yield* RequestDatabase
      return yield* database.use((db) =>
        accountAgentLookupResponse(request, db, resolution, findAccountAgent, agentId)
      )
    })
  )
}

/** GET /api/v1/account/conversations */
export function accountConversationsProgram(request: Request): AccountProgram {
  return provideRequestDatabase(
    Effect.gen(function* () {
      yield* guard(request)
      const resolution = yield* principal(request)
      const database = yield* RequestDatabase
      return yield* database.use((db) =>
        accountConversationInboxResponse(request, db, resolution, accountConversationInbox)
      )
    })
  )
}

/** GET /api/v1/account/conversations/:conversationId */
export function accountConversationProgram(
  request: Request,
  params: Promise<{ conversationId: string }> | { conversationId: string }
): AccountProgram {
  return provideRequestDatabase(
    Effect.gen(function* () {
      yield* guard(request)
      const { conversationId } = yield* Effect.promise(async () => await params)
      const resolution = yield* principal(request)
      const database = yield* RequestDatabase
      return yield* database.use((db) =>
        accountConversationLookupResponse(
          request,
          db,
          resolution,
          findAccountConversation,
          conversationId
        )
      )
    })
  )
}

/** GET /api/v1/account/summary */
export function accountSummaryProgram(request: Request): AccountProgram {
  return provideRequestDatabase(
    Effect.gen(function* () {
      yield* guard(request)
      const resolution = yield* principal(request)
      const database = yield* RequestDatabase
      return yield* database.use(async (db) => {
        const payload = {
          workspaces: await accountWorkspaceSummaries(db, resolution.principal),
        }
        return workspaceJsonResponse(payload, resolution, request, {
          headers: { 'cache-control': 'private, no-store' },
        })
      })
    })
  )
}
