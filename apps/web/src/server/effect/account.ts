/**
 * The account-wide directory routes (`GET /api/v1/account/*`) on the Effect request boundary.
 *
 * Each route is one program: the desktop guard, the principal gate, then the directory handler. The
 * two early answers (a refused desktop caller, an unauthenticated caller) are tagged errors that
 * `accountRouteMapping` turns back into the responses the Promise handlers sent before. The directory
 * handlers in `server/account-directory-request.ts` already answer their own errors, so they run as
 * Promise code through `Effect.promise`.
 */
import { RequestAuthority, requestPrincipalEffect } from './request-authority'
import {
  accountAgentDirectory,
  accountConversationInbox,
  accountGlance,
  accountWorkspaceSummaries,
  findAccountAgent,
  findAccountConversation,
  readUserProfile,
  saveUserProfile,
  type UserProfileRecord,
} from '@adea-ai/db'
import { Effect } from 'effect'

import {
  accountAgentDirectoryResponse,
  accountAgentLookupResponse,
  accountConversationInboxResponse,
  accountConversationLookupResponse,
} from '../account-directory-request'
import {
  PROFILE_PATCH_BODY_LIMIT,
  PROFILE_PHOTO_MAX_BYTES,
  profilePatchInput,
  profilePhotoDataUrl,
  profilePhotoType,
} from '../account-profile-input'
import { readBoundedJsonEffect, readBoundedRequestBytesEffect } from '../bounded-request-body'
import { provideRequestDatabase } from '../database'
import { desktopTrustedOrigins, rejectUntrustedDesktopWorkspaceRequest } from '../desktop-workspace'
import { type WorkspacePrincipalResolution } from '../workspace-principal'
import { workspaceJsonResponse } from '../workspace-response'
import {
  routeFailureResponse,
  type WorkspaceRouteFailure,
  WorkspaceRouteForbidden,
  WorkspaceRouteGuardRefused,
  WorkspaceRouteInvalidRequest,
  WorkspaceRouteRefusal,
  WorkspaceRouteUnauthenticated,
} from './error-catalogue'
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
export function guard(request: Request) {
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
    const resolution = yield* requestPrincipalEffect(authority, request, { database })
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

/** GET /api/v1/account/glance: how much works and waits, for a phone's widget (adea#498). */
export function accountGlanceProgram(request: Request): AccountProgram {
  return provideRequestDatabase(
    Effect.gen(function* () {
      yield* guard(request)
      const resolution = yield* accountPrincipal(request)
      const database = yield* RequestDatabase
      const glance = yield* database.use((db) => accountGlance(db, resolution.principal))
      return workspaceJsonResponse(glance, resolution, request, {
        headers: { 'cache-control': 'private, no-store' },
      })
    })
  )
}

/**
 * The profile routes: only a signed-in account has one. A guest (temporary) session is refused
 * with 403, never 401, so a client that asks by mistake keeps its guest session.
 */
export function accountPrincipal(request: Request) {
  return Effect.gen(function* () {
    const resolution = yield* principal(request)
    if (resolution.temporary) return yield* Effect.fail(new WorkspaceRouteForbidden())
    return resolution
  })
}

function profileJson(
  profile: UserProfileRecord,
  resolution: WorkspacePrincipalResolution,
  request: Request
) {
  return workspaceJsonResponse(
    {
      profile: {
        displayName: profile.displayName,
        ...(resolution.email ? { email: resolution.email } : {}),
        name: profile.name,
        photo: profile.photo,
        updatedAt: profile.updatedAt?.toISOString() ?? null,
      },
    },
    resolution,
    request,
    { headers: { 'cache-control': 'private, no-store' } }
  )
}

/** GET /api/v1/account/profile: what the account is called, its photo and confirmed email. */
export function accountProfileProgram(request: Request): AccountProgram {
  return provideRequestDatabase(
    Effect.gen(function* () {
      yield* guard(request)
      const resolution = yield* accountPrincipal(request)
      const database = yield* RequestDatabase
      const profile = yield* database.use((db) => readUserProfile(db, resolution.principal))
      return profileJson(profile, resolution, request)
    })
  )
}

/** POST /api/v1/account/profile: `{ name?: string | null, photo?: null }` sets or clears fields. */
export function accountProfileUpdateProgram(request: Request): AccountProgram {
  return provideRequestDatabase(
    Effect.gen(function* () {
      yield* guard(request)
      const resolution = yield* accountPrincipal(request)
      const read = yield* readBoundedJsonEffect(request, PROFILE_PATCH_BODY_LIMIT)
      const patch = read.ok ? profilePatchInput(read.value) : undefined
      if (!patch) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
      const database = yield* RequestDatabase
      const profile = yield* database.use((db) => saveUserProfile(db, resolution.principal, patch))
      if (!profile) return yield* Effect.fail(new WorkspaceRouteUnauthenticated())
      return profileJson(profile, resolution, request)
    })
  )
}

const photoRefusals = {
  unsupported_type: { status: 415, message: 'Use a PNG, JPEG or WebP image' },
  too_large: { status: 413, message: 'Use an image up to 512 px and 256 KB' },
  invalid_image: { status: 400, message: 'The image could not be read' },
} as const

/**
 * POST /api/v1/account/profile/photo: the body is the image itself, its `Content-Type` one of PNG,
 * JPEG or WebP, at most 256 KB and 512 px on a side. Stored on the account as a data URL.
 */
export function accountProfilePhotoProgram(request: Request): AccountProgram {
  return provideRequestDatabase(
    Effect.gen(function* () {
      yield* guard(request)
      const resolution = yield* accountPrincipal(request)
      const refuse = (reason: keyof typeof photoRefusals) =>
        Effect.fail(
          new WorkspaceRouteRefusal({
            resolution,
            status: photoRefusals[reason].status,
            body: { code: `profile_photo_${reason}`, message: photoRefusals[reason].message },
          })
        )
      const type = profilePhotoType(request.headers.get('content-type'))
      if (!type) return yield* refuse('unsupported_type')
      const bytes = yield* readBoundedRequestBytesEffect(request, PROFILE_PHOTO_MAX_BYTES)
      if (!bytes) {
        const claimed = Number(request.headers.get('content-length') ?? 0)
        return yield* refuse(claimed > PROFILE_PHOTO_MAX_BYTES ? 'too_large' : 'invalid_image')
      }
      const encoded = profilePhotoDataUrl(bytes, type)
      if (!encoded.ok) return yield* refuse(encoded.reason)
      const database = yield* RequestDatabase
      const profile = yield* database.use((db) =>
        saveUserProfile(db, resolution.principal, { photo: encoded.photo })
      )
      if (!profile) return yield* Effect.fail(new WorkspaceRouteUnauthenticated())
      return profileJson(profile, resolution, request)
    })
  )
}
