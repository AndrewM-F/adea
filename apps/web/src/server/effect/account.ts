/**
 * The account-wide directory routes (`GET /api/v1/account/*`) on the Effect request boundary.
 *
 * Each route is one program: the desktop guard, the principal gate, then the directory handler. The
 * two early answers (a refused desktop caller, an unauthenticated caller) are tagged errors that
 * `accountRouteMapping` turns back into the responses the Promise handlers sent before. The directory
 * handlers in `server/account-directory-request.ts` already answer their own errors, so they run as
 * Promise code through `Effect.promise`.
 */
import {
  accountAgentDirectory,
  accountConversationInbox,
  accountWorkspaceSummaries,
  findAccountAgent,
  findAccountConversation,
} from '@adea-ai/db'
import { Data, Effect } from 'effect'

import {
  accountAgentDirectoryResponse,
  accountAgentLookupResponse,
  accountConversationInboxResponse,
  accountConversationLookupResponse,
} from '../account-directory-request'
import { provideRequestDatabase } from '../database'
import { rejectUntrustedDesktopWorkspaceRequest } from '../desktop-workspace'
import {
  resolveWorkspacePrincipal,
  type WorkspacePrincipalResolution,
} from '../workspace-principal'
import { workspaceJsonResponse, workspaceUnavailableResponse } from '../workspace-response'
import { settledStep } from './boundary'
import { RequestDatabase } from './database'

class AccountDesktopRefused extends Data.TaggedError('AccountDesktopRefused')<{
  readonly response: Response
}> {}

export class AccountUnauthenticated extends Data.TaggedError('AccountUnauthenticated')<{
  readonly request: Request
}> {}

export type AccountRouteError = AccountDesktopRefused | AccountUnauthenticated

/** The HTTP answer for each expected failure, as the Promise handlers gave it. */
export function accountRouteMapping(error: AccountRouteError): Response {
  if (error instanceof AccountDesktopRefused) return error.response
  return workspaceUnavailableResponse(error.request, 401)
}

/** The desktop guard. `trusted` is read by the route at the boundary. */
function guard(request: Request, trusted: readonly string[]) {
  return Effect.suspend(() => {
    const rejected = rejectUntrustedDesktopWorkspaceRequest(request, trusted)
    return rejected ? Effect.fail(new AccountDesktopRefused({ response: rejected })) : Effect.void
  })
}

/** The principal gate: a missing principal is `401`; a rejected lookup stays a defect. */
function principal(
  request: Request
): Effect.Effect<WorkspacePrincipalResolution, AccountUnauthenticated> {
  return settledStep(() => resolveWorkspacePrincipal(request)).pipe(
    Effect.flatMap((resolution) =>
      resolution ? Effect.succeed(resolution) : Effect.fail(new AccountUnauthenticated({ request }))
    )
  )
}

/** GET /api/v1/account/agents */
export function accountAgentsProgram(request: Request, trusted: readonly string[]) {
  return provideRequestDatabase(
    Effect.gen(function* () {
      yield* guard(request, trusted)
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
  trusted: readonly string[],
  params: Promise<{ agentId: string }> | { agentId: string }
) {
  return provideRequestDatabase(
    Effect.gen(function* () {
      yield* guard(request, trusted)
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
export function accountConversationsProgram(request: Request, trusted: readonly string[]) {
  return provideRequestDatabase(
    Effect.gen(function* () {
      yield* guard(request, trusted)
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
  trusted: readonly string[],
  params: Promise<{ conversationId: string }> | { conversationId: string }
) {
  return provideRequestDatabase(
    Effect.gen(function* () {
      yield* guard(request, trusted)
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
export function accountSummaryProgram(request: Request, trusted: readonly string[]) {
  return provideRequestDatabase(
    Effect.gen(function* () {
      yield* guard(request, trusted)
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
