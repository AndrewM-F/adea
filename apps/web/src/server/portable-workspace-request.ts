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
import { Data, Effect } from 'effect'

import { runRequest, runWriteRequest } from './effect/boundary'
import { readBoundedJson } from './bounded-request-body'
import { isConversationUuid } from './conversation-request'
import { withDesktopWorkspaceCors } from './desktop-workspace'
import type { WorkspacePrincipalResolution } from './workspace-principal'
import {
  workspaceInvalidRequestResponse,
  workspaceJsonResponse,
  workspaceUnavailableResponse,
} from './workspace-response'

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

function portableErrorResponse(request: Request, status: number, body: Record<string, unknown>) {
  return withDesktopWorkspaceCors(
    new Response(JSON.stringify(body), {
      headers: { ...NO_STORE_HEADERS, 'content-type': 'application/json; charset=utf-8' },
      status,
    }),
    request
  )
}

/*
 * The portable routes' expected failures. Each one has exactly one HTTP mapping
 * (`portableFailureResponse`), so a status or body cannot drift between the route and the helpers.
 */

/** The desktop origin guard refused the request; the response is the guard's own. */
export class PortableGuardRejected extends Data.TaggedError('PortableGuardRejected')<{
  readonly response: Response
}> {}
/** No resolvable principal: 401 workspace_unavailable. */
export class PortableUnauthenticated extends Data.TaggedError('PortableUnauthenticated')<{}> {}
/** Denied, non-member, deleted or unknown: 404 workspace_unavailable, the same for all of them. */
export class PortableUnavailable extends Data.TaggedError('PortableUnavailable')<{}> {}
/** A malformed id or body: 400 invalid_request. */
export class PortableInvalidRequest extends Data.TaggedError('PortableInvalidRequest')<{}> {}
/** A bundle or export over the byte bound: 413 too_large. */
export class PortableTooLarge extends Data.TaggedError('PortableTooLarge')<{}> {}
/** A refused import, with the code the database layer named. */
export class PortableImportRefused extends Data.TaggedError('PortableImportRefused')<{
  readonly code: PortableImportError['code']
  readonly issues: readonly PortableImportError['issues'][number][]
  readonly message: string
}> {}

export type PortableFailure =
  | PortableGuardRejected
  | PortableUnauthenticated
  | PortableUnavailable
  | PortableInvalidRequest
  | PortableTooLarge
  | PortableImportRefused

/** The one HTTP mapping of every portable failure. */
export function portableFailureResponse(request: Request, failure: PortableFailure): Response {
  if (failure instanceof PortableGuardRejected) return failure.response
  if (failure instanceof PortableUnauthenticated) return workspaceUnavailableResponse(request, 401)
  if (failure instanceof PortableUnavailable) return workspaceUnavailableResponse(request)
  if (failure instanceof PortableInvalidRequest) return workspaceInvalidRequestResponse(request)
  if (failure instanceof PortableTooLarge)
    return portableErrorResponse(request, 413, {
      error: 'too_large',
      maxBytes: PORTABLE_API_MAX_BYTES,
    })
  switch (failure.code) {
    case 'invalid_document':
    case 'digest_mismatch':
      return portableErrorResponse(request, 422, { error: failure.code, issues: failure.issues })
    case 'unresolved_users':
      return portableErrorResponse(request, 422, { error: failure.code, message: failure.message })
    case 'importer_unavailable':
      return portableErrorResponse(request, 403, { error: failure.code })
    case 'target_exists':
      return portableErrorResponse(request, 409, { error: failure.code })
    case 'verification_failed':
      return portableErrorResponse(request, 500, { error: failure.code })
  }
}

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
): Effect.Effect<Response, PortableInvalidRequest | PortableUnavailable | PortableTooLarge> {
  return Effect.gen(function* () {
    if (!isConversationUuid(workspaceId)) return yield* new PortableInvalidRequest()
    const document = yield* attempt(
      () =>
        exportPortableWorkspace(database, {
          hooks: options.hooks,
          principal: resolution.principal,
          workspaceId,
        }),
      (error) => {
        if (!(error instanceof PortableExportError)) return undefined
        if (error.code === 'denied') return new PortableUnavailable()
        if (error.code === 'too_large') return new PortableTooLarge()
        return undefined
      }
    )
    const size = portableJsonUtf8ByteLength(document)
    if (size > PORTABLE_API_MAX_BYTES) return yield* new PortableTooLarge()
    return workspaceJsonResponse(document, resolution, request, {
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
    mapping: (failure) => portableFailureResponse(request, failure),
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
  PortableUnavailable | PortableInvalidRequest | PortableTooLarge | PortableImportRefused
> {
  return Effect.gen(function* () {
    const allowed = yield* Effect.promise(() => mayCreateWorkspace(resolution.principal))
    if (!allowed) return yield* new PortableUnavailable()
    const read = yield* Effect.promise(() => readBoundedJson(request, PORTABLE_API_MAX_BYTES))
    if (!read.ok)
      return yield* read.reason === 'too_large'
        ? new PortableTooLarge()
        : new PortableInvalidRequest()
    const result = yield* attempt(
      () =>
        importPortableWorkspace(database, { bundle: read.value, importer: resolution.principal }),
      (error) => {
        if (!(error instanceof PortableImportError)) return undefined
        return new PortableImportRefused({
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
    mapping: (failure) => portableFailureResponse(request, failure),
  })
}
