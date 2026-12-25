import 'server-only'

import { type WorkspacePrincipalResolution } from './workspace-principal'
import { workspaceJsonResponse, workspaceUnavailableResponse } from './workspace-response'
import { routeFailureResponse, type WorkspaceRouteFailure } from './effect/error-catalogue'
export { parseReadStateInput } from './read-state-input'

function readStateErrorResponse(
  error: unknown,
  resolution: WorkspacePrincipalResolution,
  request: Request
) {
  const message = error instanceof Error ? error.message : ''
  if (message.endsWith('unavailable')) return workspaceUnavailableResponse(request)
  return workspaceJsonResponse(
    { code: 'invalid_request', message: 'Invalid request' },
    resolution,
    request,
    { status: 400 }
  )
}

/** The one HTTP mapping of every read-state route: the shared catalogue, with the read-state store table. */
export function readStateRouteMapping(request: Request) {
  return (error: WorkspaceRouteFailure): Response =>
    routeFailureResponse(error, request, readStateErrorResponse)
}
