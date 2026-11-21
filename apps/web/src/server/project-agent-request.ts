import 'server-only'

import { Data } from 'effect'

import type { WorkspaceRouteFailure } from './effect/workspace-route'
import { workspaceRouteResponse } from './effect/workspace-route'
import type { WorkspacePrincipalResolution } from './workspace-principal'
import {
  agentRevisionConflictResponse,
  projectConflictResponse,
  workspaceJsonResponse,
} from './workspace-response'

/**
 * The project and agent routes' own failures on the Effect request boundary (adea#286). The shared
 * checks (desktop guard, principal, workspace permission, invalid request, unavailable) are the
 * workspace route tags; the tags here are the family's own answers, each mapped to the exact
 * response its Promise handler gave.
 */

/** A project id is already used with different fields, or a create conflicts: 409 project_conflict. */
export class ProjectConflict extends Data.TaggedError('ProjectConflict')<{}> {}
/** A project restore was refused as stale or in conflict: 409 project_conflict with the store's message. */
export class ProjectRestoreConflict extends Data.TaggedError('ProjectRestoreConflict')<{
  readonly message: string
  readonly resolution: WorkspacePrincipalResolution
}> {}
/** The Agent changed since the caller read it: 409 AGENT_REVISION_CONFLICT. */
export class AgentRevisionConflict extends Data.TaggedError('AgentRevisionConflict')<{}> {}
/** The Control Plane refused an Agent create with its own code and status. */
export class AgentCreateRefused extends Data.TaggedError('AgentCreateRefused')<{
  readonly code: string
  readonly message: string
  readonly status: number
  readonly resolution: WorkspacePrincipalResolution
}> {}

export type ProjectAgentRouteError =
  | WorkspaceRouteFailure
  | ProjectConflict
  | ProjectRestoreConflict
  | AgentRevisionConflict
  | AgentCreateRefused

/** A refused command step with no family table rethrows its cause, as the handler always did. */
const rethrowCommandFailure = (cause: unknown): Response => {
  throw cause
}

/**
 * The one HTTP mapping of the project and agent routes. `commandFailed` answers a command step's
 * failure when a route wraps its store call in a try block whose catch has a table of its own.
 */
export function projectAgentRouteMapping(
  request: Request,
  commandFailed: (
    cause: unknown,
    resolution: WorkspacePrincipalResolution
  ) => Response = rethrowCommandFailure
) {
  return (error: ProjectAgentRouteError): Response => {
    // oxlint-disable-next-line no-underscore-dangle -- Data.TaggedError's own discriminant
    switch (error._tag) {
      case 'ProjectConflict':
        return projectConflictResponse(request)
      case 'ProjectRestoreConflict':
        return workspaceJsonResponse(
          { code: 'project_conflict', message: error.message },
          error.resolution,
          request,
          { status: 409 }
        )
      case 'AgentRevisionConflict':
        return agentRevisionConflictResponse(request)
      case 'AgentCreateRefused':
        return workspaceJsonResponse(
          { code: error.code, message: error.message },
          error.resolution,
          request,
          { headers: { 'cache-control': 'private, no-store' }, status: error.status }
        )
      default:
        return workspaceRouteResponse(error, request, commandFailed)
    }
  }
}
