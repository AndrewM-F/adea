/**
 * How the Worker reaches the Control Plane: over the public internet, or over Railway's private
 * network through the `CONTROL_PLANE_API` Workers VPC service binding.
 *
 * A VPC service binding always connects to the host and port its service names; the URL's host
 * only fills the `Host` header. So the binding carries only requests for a `.railway.internal`
 * host, and every other origin (public HTTPS, a local stub) keeps the ordinary `fetch`. The global
 * `fetch` cannot reach a private host on its own (`global_fetch_strictly_public`).
 *
 * The service is plain HTTP inside Railway's network: the tunnel is the encrypted leg, and an
 * `https:` URL would make the binding attempt TLS the service does not offer. The binding is
 * therefore always called with an `http:` URL. The published SDK accepts only HTTPS (or loopback
 * HTTP) base URLs, so the SDK hop is given the same origin as `https:` (`controlPlaneSdkBaseUrl`)
 * and the scheme is put back here, on the one path that leaves through the binding.
 *
 * No `server-only` marker: Bun-run unit tests import this module directly, and the compiled
 * client-boundary guard keeps `src/server` out of browsers.
 */
import { workerBindings } from './worker-bindings'

const PRIVATE_HOST_SUFFIX = '.railway.internal'

type Environment = Readonly<Record<string, string | undefined>>

function privateBinding(): { fetch: typeof fetch } | undefined {
  const binding = workerBindings()?.CONTROL_PLANE_API
  return typeof binding?.fetch === 'function' ? binding : undefined
}

function isPrivateHost(url: URL): boolean {
  return url.hostname.endsWith(PRIVATE_HOST_SUFFIX)
}

function requestUrl(input: RequestInfo | URL): URL | undefined {
  try {
    return new URL(input instanceof Request ? input.url : String(input))
  } catch {
    return undefined
  }
}

/**
 * Whether a Control Plane URL may be used. Outside production anything goes. In production the
 * URL is HTTPS, or plain HTTP to a `.railway.internal` host when the private binding is there to
 * carry it; without the binding that request could never arrive, so it is refused here.
 */
export function controlPlaneOriginAllowed(url: URL, environment: Environment): boolean {
  if (environment.NODE_ENV !== 'production' || url.protocol === 'https:') return true
  return url.protocol === 'http:' && isPrivateHost(url) && privateBinding() !== undefined
}

/**
 * The base URL to give the SDK for a Control Plane origin. A private origin the binding carries is
 * presented as `https:`, which the SDK accepts; `controlPlaneFetch` sends it as `http:`. Every
 * other origin is returned unchanged, so the SDK's own HTTPS rule still applies to it.
 */
export function controlPlaneSdkBaseUrl(url: URL): URL {
  if (url.protocol !== 'http:' || !isPrivateHost(url) || !privateBinding()) return url
  const presented = new URL(url)
  presented.protocol = 'https:'
  return presented
}

/**
 * The `fetch` for Control Plane requests: the private binding's for a `.railway.internal` host
 * when the Worker has one, otherwise `fallback` (the global `fetch` by default). The choice is
 * made per request and the binding is called as a method, so it never loses its receiver.
 */
export function controlPlaneFetch(fallback?: typeof fetch): typeof fetch {
  return ((input: RequestInfo | URL, init?: RequestInit) => {
    const binding = privateBinding()
    const url = binding ? requestUrl(input) : undefined
    if (!binding || !url || !isPrivateHost(url)) return (fallback ?? fetch)(input, init)
    url.protocol = 'http:'
    return binding.fetch(input instanceof Request ? new Request(url, input) : url, init)
  }) as typeof fetch
}
