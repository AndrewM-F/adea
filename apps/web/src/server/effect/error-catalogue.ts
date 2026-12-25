import type { PortableImportError } from '@adea-ai/db'
import { Data } from 'effect'

import { databaseUnavailableResponse, temporaryDatabaseFailure } from '../database-failure'
import { withDesktopWorkspaceCors } from '../desktop-workspace'
import type { WorkspacePrincipalResolution } from '../workspace-principal'
import {
  agentRevisionConflictResponse,
  projectConflictResponse,
  workspaceInvalidRequestResponse,
  workspaceJsonResponse,
  workspaceUnavailableResponse,
} from '../workspace-response'

/**
 * The one error catalogue of the Effect request boundary (adea#284 C2). Every expected failure of a
 * route family is one of the tagged errors below, and {@link routeFailureResponse} is the only
 * place that turns a tag into an HTTP status, code and body. A family's mapping is a call to it.
 *
 * Shared tags carry the answers every workspace route gives (401, 404, 400, 403, the JSON refusal
 * with the session headers). `WorkspaceRouteCommandFailed` carries a store step's cause and is answered by
 * the family's own classifier, passed in as `commandFailed`, because that table is the family's
 * knowledge of its store errors. Nothing here reads a store or the request body.
 *
 * Behavior is pinned by the route tests: a status, code, body or header must not change here.
 */

/** The desktop origin guard refused the request; the guard's own response is the answer. */
export class WorkspaceRouteGuardRefused extends Data.TaggedError('WorkspaceRouteGuardRefused')<{
  readonly response: Response
}> {}
/** No resolvable principal: 401 workspace_unavailable. */
export class WorkspaceRouteUnauthenticated extends Data.TaggedError(
  'WorkspaceRouteUnauthenticated'
)<{}> {}
/** The workspace is unavailable to the caller, or a path id is not valid: 404 workspace_unavailable. */
export class WorkspaceRouteUnavailable extends Data.TaggedError('WorkspaceRouteUnavailable')<{}> {}
/** The caller may not do this: 403 workspace_unavailable (the lifecycle routes). */
export class WorkspaceRouteForbidden extends Data.TaggedError('WorkspaceRouteForbidden')<{}> {}
/** The body or its fields are invalid: 400 invalid_request, nothing written. */
export class WorkspaceRouteInvalidRequest extends Data.TaggedError(
  'WorkspaceRouteInvalidRequest'
)<{}> {}
/** A JSON refusal that carries the session the response belongs to (cookies and CORS). */
export class WorkspaceRouteRefusal extends Data.TaggedError('WorkspaceRouteRefusal')<{
  readonly resolution: WorkspacePrincipalResolution
  readonly status: number
  readonly body: unknown
  readonly headers?: Record<string, string>
}> {}
/** A JSON answer that carries no session. `cors` is false for the endpoints outside the workspace API. */
export class WorkspaceRouteJsonFailure extends Data.TaggedError('WorkspaceRouteJsonFailure')<{
  readonly status: number
  readonly body: unknown
  readonly headers?: Record<string, string>
  readonly cors: boolean
}> {}
/** A store step threw. The family's classifier answers the cause. */
export class WorkspaceRouteCommandFailed extends Data.TaggedError('WorkspaceRouteCommandFailed')<{
  readonly cause: unknown
  readonly resolution: WorkspacePrincipalResolution
}> {}
/** The database could not finish the step for now: 503 with `Retry-After`. */
export class WorkspaceRouteDatabaseUnavailable extends Data.TaggedError(
  'WorkspaceRouteDatabaseUnavailable'
)<{
  readonly code: string
}> {}
/** A project already exists with different fields: 409 project_conflict. */
export class WorkspaceRouteProjectConflict extends Data.TaggedError(
  'WorkspaceRouteProjectConflict'
)<{}> {}
/** The Agent changed under the request: 409 AGENT_REVISION_CONFLICT. */
export class WorkspaceRouteAgentRevisionConflict extends Data.TaggedError(
  'WorkspaceRouteAgentRevisionConflict'
)<{}> {}
/** A refused portable import, with the code the database layer named. */
export class WorkspaceRoutePortableImportRefused extends Data.TaggedError(
  'WorkspaceRoutePortableImportRefused'
)<{
  readonly code: PortableImportError['code']
  readonly issues: readonly PortableImportError['issues'][number][]
  readonly message: string
}> {}
/** A bundle or export over the byte bound: 413 too_large. */
export class WorkspaceRoutePortableTooLarge extends Data.TaggedError(
  'WorkspaceRoutePortableTooLarge'
)<{
  readonly maxBytes: number
}> {}

/** A store-step classifier: the family's own table of store errors to responses. */
export type CommandFailureTable = (
  cause: unknown,
  resolution: WorkspacePrincipalResolution,
  request: Request
) => Response

export type WorkspaceRouteFailure =
  | WorkspaceRouteGuardRefused
  | WorkspaceRouteUnauthenticated
  | WorkspaceRouteUnavailable
  | WorkspaceRouteForbidden
  | WorkspaceRouteInvalidRequest
  | WorkspaceRouteRefusal
  | WorkspaceRouteJsonFailure
  | WorkspaceRouteCommandFailed
  | WorkspaceRouteDatabaseUnavailable
  | WorkspaceRouteProjectConflict
  | WorkspaceRouteAgentRevisionConflict
  | WorkspaceRoutePortableImportRefused
  | WorkspaceRoutePortableTooLarge

/**
 * A `tryPromise` catch for a step whose failures the route answers itself: `refusal` names the
 * answer, and a temporary database failure stays one.
 */
export const storeRefusal =
  <E>(refusal: (cause: unknown) => E) =>
  (cause: unknown): E | WorkspaceRouteDatabaseUnavailable => {
    const code = temporaryDatabaseFailure(cause)
    return code ? new WorkspaceRouteDatabaseUnavailable({ code }) : refusal(cause)
  }

/** The portable routes' private, no-store JSON answer (the bytes match `Response.json`). */
const PORTABLE_HEADERS = {
  'cache-control': 'private, no-store',
  'x-content-type-options': 'nosniff',
  'content-type': 'application/json; charset=utf-8',
} as const

const failureJson = (
  request: Request,
  body: unknown,
  status: number,
  headers: Record<string, string> | undefined,
  cors: boolean
): Response => {
  const response = Response.json(body, headers ? { status, headers } : { status })
  return cors ? withDesktopWorkspaceCors(response, request) : response
}

/** The HTTP answer of each portable import refusal code, as the portable routes always gave it. */
function portableImportResponse(
  error: WorkspaceRoutePortableImportRefused,
  request: Request
): Response {
  const { code, issues, message } = error
  switch (code) {
    case 'invalid_document':
    case 'digest_mismatch':
      return portableJson(request, 422, { error: code, issues })
    case 'unresolved_users':
      return portableJson(request, 422, { error: code, message })
    case 'importer_unavailable':
      return portableJson(request, 403, { error: code })
    case 'target_exists':
      return portableJson(request, 409, { error: code })
    case 'verification_failed':
      return portableJson(request, 500, { error: code })
  }
}

function portableJson(request: Request, status: number, body: Record<string, unknown>) {
  return failureJson(request, body, status, PORTABLE_HEADERS, true)
}

/**
 * The one HTTP mapping of the Effect route families. `commandFailed` answers
 * {@link WorkspaceRouteCommandFailed} with the family's classifier; a family that never raises it may omit
 * it, and an unmapped cause then rethrows as a defect.
 */
export function routeFailureResponse(
  error: WorkspaceRouteFailure,
  request: Request,
  commandFailed?: CommandFailureTable
): Response {
  // oxlint-disable-next-line no-underscore-dangle -- Data.TaggedError's own discriminant
  switch (error._tag) {
    case 'WorkspaceRouteGuardRefused':
      return error.response
    case 'WorkspaceRouteUnauthenticated':
      return workspaceUnavailableResponse(request, 401)
    case 'WorkspaceRouteUnavailable':
      return workspaceUnavailableResponse(request)
    case 'WorkspaceRouteForbidden':
      return workspaceUnavailableResponse(request, 403)
    case 'WorkspaceRouteInvalidRequest':
      return workspaceInvalidRequestResponse(request)
    case 'WorkspaceRouteRefusal':
      return workspaceJsonResponse(error.body, error.resolution, request, {
        status: error.status,
        ...(error.headers ? { headers: error.headers } : {}),
      })
    case 'WorkspaceRouteJsonFailure':
      return failureJson(request, error.body, error.status, error.headers, error.cors)
    case 'WorkspaceRouteCommandFailed': {
      if (!commandFailed) throw error.cause
      // A family's table knows its store's refusals. A lost connection or a deadlock is none of them.
      const temporary = temporaryDatabaseFailure(error.cause)
      if (temporary) return databaseUnavailableResponse(request, temporary)
      return commandFailed(error.cause, error.resolution, request)
    }
    case 'WorkspaceRouteDatabaseUnavailable':
      return databaseUnavailableResponse(request, error.code)
    case 'WorkspaceRouteProjectConflict':
      return projectConflictResponse(request)
    case 'WorkspaceRouteAgentRevisionConflict':
      return agentRevisionConflictResponse(request)
    case 'WorkspaceRoutePortableImportRefused':
      return portableImportResponse(error, request)
    case 'WorkspaceRoutePortableTooLarge':
      return portableJson(request, 413, { error: 'too_large', maxBytes: error.maxBytes })
  }
}
