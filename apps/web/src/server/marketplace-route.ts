// What the marketplace proxy routes share: the invalid-request answer, the mapping of a proxy
// failure to an answer, and the plain-object check their input guards use. The Effect request
// boundary's expected failures of these routes are declared here too, with the one HTTP mapping
// (`marketplaceRouteResponse`).
import { Data, Effect } from 'effect'

import { guardDesktopWorkspaceRequest, withDesktopWorkspaceCors } from './desktop-workspace'
import { MarketplaceProxyError } from './marketplace-proxy'
import { readJsonRequest } from './bounded-request-body'
import { workspaceUnavailableResponse } from './workspace-response'

/** A non-array object, for reading untrusted request JSON. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** A 400 answer for a request body the route refuses. */
function marketplaceInvalidRequest(request: Request, message = 'Invalid marketplace request') {
  return withDesktopWorkspaceCors(
    Response.json({ code: 'invalid_request', message }, { status: 400 }),
    request
  )
}

/** A Control Plane proxy failure as the answer the client shows. */
function marketplaceProxyErrorResponse(request: Request, error: unknown) {
  if (error instanceof MarketplaceProxyError)
    return withDesktopWorkspaceCors(
      Response.json({ code: error.code, message: error.message }, { status: error.status }),
      request
    )
  return withDesktopWorkspaceCors(
    Response.json(
      { code: 'CONTROL_PLANE_UNAVAILABLE', message: 'Control Plane is unavailable' },
      { status: 503 }
    ),
    request
  )
}

/** The desktop origin guard refused the request; the guard's own response is the answer. */
class MarketplaceRouteRefused extends Data.TaggedError('MarketplaceRouteRefused')<{
  readonly response: Response
}> {}
/** No principal resolved for the request: 401. */
export class MarketplaceRouteUnauthenticated extends Data.TaggedError(
  'MarketplaceRouteUnauthenticated'
)<{}> {}
/** The body is unreadable or fails the route's input guard: 400. */
export class MarketplaceRouteInvalidRequest extends Data.TaggedError(
  'MarketplaceRouteInvalidRequest'
)<{}> {}
/** The principal does not hold the permission on the workspace: 403. */
export class MarketplaceRouteForbidden extends Data.TaggedError('MarketplaceRouteForbidden')<{}> {}
/** The Control Plane proxy call or the answer it produced threw; mapped as the proxy error is. */
export class MarketplaceRouteProxyFailed extends Data.TaggedError('MarketplaceRouteProxyFailed')<{
  readonly cause: unknown
}> {}

export type MarketplaceRouteFailure =
  | MarketplaceRouteRefused
  | MarketplaceRouteUnauthenticated
  | MarketplaceRouteInvalidRequest
  | MarketplaceRouteForbidden
  | MarketplaceRouteProxyFailed

/** The one HTTP mapping of the marketplace routes' expected failures. */
export function marketplaceRouteResponse(
  error: MarketplaceRouteFailure,
  request: Request
): Response {
  // oxlint-disable-next-line no-underscore-dangle -- Data.TaggedError's own discriminant
  switch (error._tag) {
    case 'MarketplaceRouteRefused':
      return error.response
    case 'MarketplaceRouteUnauthenticated':
      return workspaceUnavailableResponse(request, 401)
    case 'MarketplaceRouteInvalidRequest':
      return marketplaceInvalidRequest(request)
    case 'MarketplaceRouteForbidden':
      return workspaceUnavailableResponse(request, 403)
    case 'MarketplaceRouteProxyFailed':
      return marketplaceProxyErrorResponse(request, error.cause)
  }
}

/** The desktop origin guard, first in every marketplace route. */
export const guardMarketplaceRoute = (request: Request) =>
  Effect.suspend(() => {
    const rejected = guardDesktopWorkspaceRequest(request)
    return rejected ? Effect.fail(new MarketplaceRouteRefused({ response: rejected })) : Effect.void
  })

/** A JSON body the route reads; an unreadable one is the route's invalid request. */
export const readMarketplaceJson = (request: Request) =>
  Effect.tryPromise({
    try: () => readJsonRequest(request),
    catch: () => new MarketplaceRouteInvalidRequest(),
  })
