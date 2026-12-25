import {
  WorkspaceRouteInvalidRequest,
  WorkspaceRoutePortableImportRefused,
  WorkspaceRoutePortableTooLarge,
  WorkspaceRouteUnavailable,
  routeFailureResponse,
} from './effect/error-catalogue'
import 'server-only'

import {
  type AgentHqDatabase,
  exportPortableWorkspace,
  type PortableExportHooks,
  importPortableWorkspace,
  PortableExportError,
  PortableImportError,
} from '@adea-ai/db'
import {
  PORTABLE_WORKSPACE_EXPORT_MAX_BYTES,
  portableJsonUtf8ByteLength,
} from '@adea-ai/types/portable-export'
import type { UserPrincipalRef } from '@adea-ai/types'
import { Effect } from 'effect'

import { runRequest, runWriteRequest } from './effect/boundary'
import { readBoundedJsonEffect } from './bounded-request-body'
import { isConversationUuid } from './conversation-request'
import type { WorkspacePrincipalResolution } from './workspace-principal'
import { workspaceJsonResponse, workspaceStoredJsonResponse } from './workspace-response'

/**
 * The largest portable bundle the API will read or emit. A bundle over the bound
 * is refused, never truncated, so every exported workspace can also be imported
 * through the same API.
 */
export const PORTABLE_API_MAX_BYTES = PORTABLE_WORKSPACE_EXPORT_MAX_BYTES

/** Issues are capped so one malformed bundle cannot produce an unbounded error body. */
const MAX_REPORTED_ISSUES = 50

const NO_STORE_HEADERS = {
  'cache-control': 'private, no-store',
  'x-content-type-options': 'nosniff',
} as const

/*
 * The portable routes' expected failures. Each one has exactly one HTTP mapping
 * (`routeFailureResponse` in the error catalogue), so a status or body cannot drift between the route and the helpers.
 */

type Settled<A, F> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly failure: F }

/**
 * Runs one Promise helper. A rejection that `classify` names becomes a typed failure; any other
 * rejection is rethrown unchanged, so it stays a defect and the Worker entry handles it as before.
 */
function attempt<A, F>(
  run: () => Promise<A>,
  classify: (error: unknown) => F | undefined
): Effect.Effect<A, F> {
  return Effect.promise(() =>
    run().then(
      (value): Settled<A, F> => ({ ok: true, value }),
      (error: unknown): Settled<A, F> => {
        const failure = classify(error)
        if (failure === undefined) throw error
        return { ok: false, failure }
      }
    )
  ).pipe(
    Effect.flatMap((settled) =>
      settled.ok ? Effect.succeed(settled.value) : Effect.fail(settled.failure)
    )
  )
}

/** The read program: the requester's export of one workspace, for an already resolved principal. */
export function portableExportEffect(
  request: Request,
  database: AgentHqDatabase,
  resolution: WorkspacePrincipalResolution,
  workspaceId: string,
  options: Readonly<{ hooks?: PortableExportHooks }> = {}
): Effect.Effect<
  Response,
  WorkspaceRouteInvalidRequest | WorkspaceRouteUnavailable | WorkspaceRoutePortableTooLarge
> {
  return Effect.gen(function* () {
    if (!isConversationUuid(workspaceId)) return yield* new WorkspaceRouteInvalidRequest()
    const document = yield* attempt(
      () =>
        exportPortableWorkspace(database, {
          hooks: options.hooks,
          principal: resolution.principal,
          workspaceId,
        }),
      (error) => {
        if (!(error instanceof PortableExportError)) return undefined
        if (error.code === 'denied') return new WorkspaceRouteUnavailable()
        if (error.code === 'too_large')
          return new WorkspaceRoutePortableTooLarge({ maxBytes: PORTABLE_API_MAX_BYTES })
        return undefined
      }
    )
    const size = portableJsonUtf8ByteLength(document)
    if (size > PORTABLE_API_MAX_BYTES)
      return yield* new WorkspaceRoutePortableTooLarge({ maxBytes: PORTABLE_API_MAX_BYTES })
    return workspaceStoredJsonResponse(document, resolution, request, {
      headers: {
        ...NO_STORE_HEADERS,
        'content-disposition': `attachment; filename="workspace-${workspaceId}.portable.json"`,
      },
    })
  })
}

/**
 * GET the requester's portable export of one workspace. Non-members, removed
 * members and deleted or being-deleted workspaces all receive the same
 * "unavailable" response, so the endpoint never reveals that a workspace exists.
 */
export function portableWorkspaceExportResponse(
  request: Request,
  database: AgentHqDatabase,
  resolution: WorkspacePrincipalResolution,
  workspaceId: string,
  options: Readonly<{ hooks?: PortableExportHooks }> = {}
): Promise<Response> {
  return runRequest(portableExportEffect(request, database, resolution, workspaceId, options), {
    request,
    mapping: (failure) => routeFailureResponse(failure, request),
  })
}

/**
 * The write program: restore a bundle as a new workspace for an already resolved principal. The
 * caller must be allowed to create workspaces; the body is bounded before it is read.
 */
export function portableImportEffect(
  request: Request,
  database: AgentHqDatabase,
  resolution: WorkspacePrincipalResolution,
  mayCreateWorkspace: (principal: UserPrincipalRef) => Promise<boolean>
): Effect.Effect<
  Response,
  | WorkspaceRouteUnavailable
  | WorkspaceRouteInvalidRequest
  | WorkspaceRoutePortableTooLarge
  | WorkspaceRoutePortableImportRefused
> {
  return Effect.gen(function* () {
    const allowed = yield* Effect.promise(() => mayCreateWorkspace(resolution.principal))
    if (!allowed) return yield* new WorkspaceRouteUnavailable()
    const read = yield* readBoundedJsonEffect(request, PORTABLE_API_MAX_BYTES)
    if (!read.ok)
      return yield* read.reason === 'too_large'
        ? new WorkspaceRoutePortableTooLarge({ maxBytes: PORTABLE_API_MAX_BYTES })
        : new WorkspaceRouteInvalidRequest()
    const result = yield* attempt(
      () =>
        importPortableWorkspace(database, { bundle: read.value, importer: resolution.principal }),
      (error) => {
        if (!(error instanceof PortableImportError)) return undefined
        return new WorkspaceRoutePortableImportRefused({
          code: error.code,
          issues: error.issues.slice(0, MAX_REPORTED_ISSUES),
          message: error.message,
        })
      }
    )
    return workspaceJsonResponse(result, resolution, request, {
      headers: NO_STORE_HEADERS,
      status: 201,
    })
  })
}

/**
 * POST a portable bundle to restore it as a new workspace owned by the caller.
 * The bundle grants nothing: the caller becomes the owner, every referenced user
 * must already exist in this destination, and global user display names remain
 * unchanged. The returned digest is verified against export-time display-name
 * snapshots, not a later raw destination reread.
 */
export function portableImportResponse(
  request: Request,
  database: AgentHqDatabase,
  resolution: WorkspacePrincipalResolution,
  mayCreateWorkspace: (principal: UserPrincipalRef) => Promise<boolean>
): Promise<Response> {
  return runWriteRequest(portableImportEffect(request, database, resolution, mayCreateWorkspace), {
    request,
    mapping: (failure) => routeFailureResponse(failure, request),
  })
}
