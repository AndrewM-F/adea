import { isRemoteDocumentPath } from '../lib/remote-navigation.ts'

/**
 * Framework-free HTTP policy for dynamic worker responses. Static assets are
 * served by the Cloudflare asset layer and never reach the worker, so every
 * response produced here stays private/no-store and unindexed, mirroring the
 * migration-era gateway contract.
 */
const PRIVATE_HEADERS: Readonly<Record<string, string>> = {
  'Cache-Control': 'private, no-store',
  'X-Robots-Tag': 'noindex, nofollow, noarchive',
}

/** Internal request header carrying the entry decision into the document render. */
export const ENTRY_ACCESS_HEADER = 'x-adea-entry-access'

export function failure(status: number, message: string, allow?: string): Response {
  const headers: Record<string, string> = {
    ...PRIVATE_HEADERS,
    'Content-Type': 'text/plain; charset=utf-8',
  }
  if (allow) headers.Allow = allow
  return new Response(message, { status, headers })
}

/**
 * The page shown when the session could not be read: a 503 that says so, never the sign-in page,
 * which would tell a signed-in person that they were signed out. Plain and self-contained.
 */
export function sessionUnavailableDocument(
  request: Request,
  cookies: readonly string[] = []
): Response {
  const headers = new Headers({
    ...PRIVATE_HEADERS,
    'Content-Security-Policy':
      "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
    'Content-Type': 'text/html; charset=utf-8',
    'Retry-After': '30',
  })
  for (const cookie of cookies) headers.append('Set-Cookie', cookie)
  const body = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Temporarily unavailable</title><style>:root{color-scheme:light dark}body{font:16px system-ui,sans-serif;display:grid;place-content:center;gap:12px;min-height:100dvh;margin:0;padding:0 24px;box-sizing:border-box;text-align:center}h1{font-size:18px;margin:0}p{margin:0}a{min-height:44px;line-height:44px}</style></head><body><h1>Your sign-in can't be checked right now</h1><p>This doesn't sign you out. Try again in a few minutes.</p><a href="">Try again</a></body></html>`
  return new Response(request.method === 'HEAD' ? null : body, { status: 503, headers })
}

/**
 * Unsupported root PHP scripts have no application route and return a small 404 before SSR.
 * The root document keeps its migration-era HTTP contract: GET/HEAD only.
 * Returns a failure response, or null when the request may proceed.
 */
export function rootDocumentPolicy(request: Request): Response | null {
  const { pathname } = new URL(request.url)
  // These legacy script probes otherwise enter the document renderer for its 404 page.
  // Match only these unsupported root paths; API filenames and auth return targets stay intact.
  if (pathname === '/wp-login.php' || pathname === '/xmlrpc.php') {
    const response = failure(404, 'Not found')
    return request.method === 'HEAD'
      ? new Response(null, { status: response.status, headers: response.headers })
      : response
  }
  if (pathname === '/' && request.method !== 'GET' && request.method !== 'HEAD') {
    return failure(405, 'Method not allowed', 'GET, HEAD')
  }
  return null
}

/**
 * Paths anyone reaches without a session: sign-in and its callbacks, invitations, a guest link to
 * one shared conversation (#409, whose capability rides in the fragment), the API (which answers
 * for itself), framework endpoints, and files.
 */
function isOpenPath(pathname: string): boolean {
  return (
    pathname === '/api' ||
    pathname.startsWith('/api/') ||
    pathname.startsWith('/auth/') ||
    pathname === '/invite' ||
    pathname.startsWith('/invite/') ||
    isGuestDocumentPath(pathname) ||
    pathname.startsWith('/_') ||
    pathname.startsWith('/.') ||
    /\.[A-Za-z0-9]+$/.test(pathname)
  )
}

/**
 * Which gate a document request passes before it renders.
 *
 * - `octy`: a signed-in account (and the allowlist, when one is configured). On octy.ink that is
 *   every page, including the root and paths with no page, so a signed-out visitor always lands
 *   on sign-in rather than a 404.
 * - `workspace`: the root in local development, where it still renders the desktop workspace for
 *   the browser tests; guests keep in when no allowlist is configured.
 * - `null`: no gate (sign-in, callbacks, invitations, the API, files, and in local development
 *   paths with no page).
 *
 * `workspaceLane` is true only in local development.
 */
export function documentGate(
  pathname: string,
  workspaceLane: boolean
): 'octy' | 'workspace' | null {
  if (pathname === '/') return workspaceLane ? 'workspace' : 'octy'
  if (isRemoteDocumentPath(pathname)) return 'octy'
  if (workspaceLane || isOpenPath(pathname)) return null
  return 'octy'
}

/**
 * Octy's pages are documents: GET and HEAD only.
 * Returns a response, or null when the request may proceed.
 */
export function remoteDocumentPolicy(request: Request): Response | null {
  const { pathname } = new URL(request.url)
  if (!isRemoteDocumentPath(pathname)) return null
  if (request.method === 'GET' || request.method === 'HEAD') return null
  return failure(405, 'Method not allowed', 'GET, HEAD')
}

/**
 * The entry decision must never be supplied by the caller. Strip any inbound
 * copy before the handler sees the request.
 */
export function stripEntryAccessHeader(request: Request): Request {
  if (!request.headers.has(ENTRY_ACCESS_HEADER)) return request
  const headers = new Headers(request.headers)
  headers.delete(ENTRY_ACCESS_HEADER)
  return new Request(request, { headers })
}

export function withEntryAccess(request: Request, access: 'allowed' | 'denied'): Request {
  const headers = new Headers(request.headers)
  headers.set(ENTRY_ACCESS_HEADER, access)
  return new Request(request, { headers })
}

/**
 * Sets the private headers on the response itself when its headers can change, as they can on a
 * response this Worker built. It then returns that same response: status, status text and body stay
 * exactly as they are, and the body is not wrapped in a new stream (adea#292: the copy cost a Worker
 * request CPU on every dynamic response). A response whose headers are immutable (one returned by
 * `fetch`) throws on the first `set`, before anything changed, and gets the copy below instead.
 */
function setPrivateHeaders(headers: Headers): boolean {
  try {
    for (const [name, value] of Object.entries(PRIVATE_HEADERS)) headers.set(name, value)
    return true
  } catch {
    return false
  }
}

export async function finalizeDynamicResponse(
  response: Response,
  request: Request
): Promise<Response> {
  if (request.method !== 'HEAD' && setPrivateHeaders(response.headers)) return response
  const headers = new Headers(response.headers)
  for (const [name, value] of Object.entries(PRIVATE_HEADERS)) headers.set(name, value)
  if (request.method === 'HEAD') {
    await response.body?.cancel().catch(() => undefined)
    return new Response(null, { status: response.status, headers })
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

/**
 * The guest link page (#409); see `guestDocumentPolicy`. The router matches paths without regard to
 * case or trailing slashes, so `/GUEST` and `/guest/` render the same page and get the same policy.
 */
export function isGuestDocumentPath(pathname: string): boolean {
  return pathname.replace(/\/+$/u, '').toLowerCase() === '/guest'
}

/**
 * The guest page's Content-Security-Policy. Scripts run only from this origin or with the
 * response's nonce, so nothing a snapshot could carry runs, and every fetch, image and font stays on
 * this origin, so the link's key, which the page holds, has nowhere else to go. No page may frame it,
 * no form posts anywhere, and no `<base>` can move its relative URLs. Inline style attributes stay
 * allowed: the shared toasts and dialogs set them from script.
 */
export function guestContentSecurityPolicy(nonce: string): string {
  return [
    "default-src 'none'",
    `script-src 'self' 'nonce-${nonce}'`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ')
}

function newNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

/**
 * The guest page's document answer: a strict CSP with a fresh nonce, never framed, never a
 * Referer. The page renders client-only (the snapshot is opened and shown in the browser), so the
 * server's HTML carries the app's own scripts and nothing from a share; each of them gets the
 * nonce here. Any other response is returned as it is.
 */
export function guestDocumentPolicy(
  response: Response,
  request: Request,
  nonce: string = newNonce()
): Response {
  if (!isGuestDocumentPath(new URL(request.url).pathname)) return response
  if (request.method !== 'GET' && request.method !== 'HEAD') return response
  if (!response.headers.get('content-type')?.toLowerCase().startsWith('text/html')) return response
  const rewritten = new HTMLRewriter()
    .on('script', {
      element(element) {
        element.setAttribute('nonce', nonce)
      },
    })
    .transform(response)
  const headers = new Headers(response.headers)
  headers.set('Content-Security-Policy', guestContentSecurityPolicy(nonce))
  headers.set('X-Frame-Options', 'DENY')
  headers.set('Referrer-Policy', 'no-referrer')
  headers.set('X-Content-Type-Options', 'nosniff')
  // The rewrite changes the body's length.
  headers.delete('Content-Length')
  return new Response(rewritten.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

/**
 * The dedicated origin guest links open on (#409 F4), from `ADEA_GUEST_ORIGIN`: an `https` origin
 * on a host of its own (`https://guest.example.com`) that routes to this Worker. The app's session
 * cookies are host-only, so that host never receives them, and `guestOriginRequest` lets it serve
 * nothing but the guest page, the two guest routes and files. Unset, or anything but a bare https
 * origin, means links keep opening on the app's own origin.
 */
export function guestLinkOrigin(
  environment: Readonly<Record<string, string | undefined>>
): string | undefined {
  const configured = environment.ADEA_GUEST_ORIGIN?.trim()
  if (!configured) return undefined
  try {
    const url = new URL(configured)
    if (url.protocol !== 'https:') return undefined
    return url.origin === configured.replace(/\/+$/u, '') ? url.origin : undefined
  } catch {
    return undefined
  }
}

/** The guest routes a guest origin answers, besides the page and files. */
const GUEST_ORIGIN_API_PATHS: readonly string[] = [
  '/api/guest-shares/open',
  '/api/guest-shares/feedback',
]

/**
 * A request to the guest origin (#409 F4). Anything but the guest page, the two guest routes,
 * framework endpoints and files answers 404 there, so a script that runs on that origin reaches no
 * authenticated route, and the request goes on without any `Cookie` header. Answers null for a
 * request to any other host.
 */
export function guestOriginRequest(
  request: Request,
  guestOrigin: string | undefined
): Request | Response | null {
  if (!guestOrigin) return null
  const url = new URL(request.url)
  if (url.host !== new URL(guestOrigin).host) return null
  const allowed =
    isGuestDocumentPath(url.pathname) ||
    GUEST_ORIGIN_API_PATHS.includes(url.pathname) ||
    url.pathname.startsWith('/_') ||
    /\.[A-Za-z0-9]+$/u.test(url.pathname)
  if (!allowed) return failure(404, 'Not found')
  if (!request.headers.has('cookie')) return request
  const headers = new Headers(request.headers)
  headers.delete('cookie')
  // A fresh request from the parts: some runtimes keep the original's cookie when copying it.
  return new Request(request.url, {
    method: request.method,
    headers,
    body: request.body,
    redirect: request.redirect,
    signal: request.signal,
    ...(request.body ? { duplex: 'half' } : {}),
  } as RequestInit)
}

/** A guest origin's answer never sets a cookie on that origin. */
export function withoutCookies(response: Response): Response {
  if (!response.headers.has('set-cookie')) return response
  const headers = new Headers(response.headers)
  headers.delete('set-cookie')
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}
