import 'server-only'

import {
  type CommandFailureTable,
  routeFailureResponse,
  type WorkspaceRouteFailure,
} from './effect/error-catalogue'

/**
 * The project and agent routes' own failures on the Effect request boundary (adea#286). The shared
 * checks (desktop guard, principal, workspace permission, invalid request, unavailable) are the
 * workspace route tags; the tags here are the family's own answers, each mapped to the exact
 * response its Promise handler gave.
 */

/**
 * The one HTTP mapping of the project and agent routes: the shared catalogue. `commandFailed`
 * answers a command step's failure when a route wraps its store call in a try block whose catch
 * has a table of its own; without one, the cause is rethrown as a defect, as the handler always did.
 */
export function projectAgentRouteMapping(request: Request, commandFailed?: CommandFailureTable) {
  return (error: WorkspaceRouteFailure): Response =>
    routeFailureResponse(error, request, commandFailed)
}
