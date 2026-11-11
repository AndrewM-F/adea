// What the marketplace proxy routes share: the invalid-request answer, the mapping of a proxy
// failure to an answer, and the plain-object check their input guards use.
import { withDesktopWorkspaceCors } from './desktop-workspace'
import { MarketplaceProxyError } from './marketplace-proxy'

/** A non-array object, for reading untrusted request JSON. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** A 400 answer for a request body the route refuses. */
export function marketplaceInvalidRequest(
  request: Request,
  message = 'Invalid marketplace request'
) {
  return withDesktopWorkspaceCors(
    Response.json({ code: 'invalid_request', message }, { status: 400 }),
    request
  )
}

/** A Control Plane proxy failure as the answer the client shows. */
export function marketplaceProxyErrorResponse(request: Request, error: unknown) {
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
