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
 * Octy's pages: your personal agent, reached from a phone or another computer. Each one needs a
 * signed-in account. Add a page here when its route lands.
 */
export const REMOTE_DOCUMENT_PATHS: readonly string[] = Object.freeze([
  '/today',
  '/approvals',
  '/chat',
  '/team',
  '/machines',
  '/dev',
  '/me',
])

/** Where Octy opens: the root and sign-in send you here. */
export const OCTY_HOME = '/today'

/** One open conversation: `/chat/<workspace id>/<conversation id>`. */
const REMOTE_CONVERSATION_PATH = /^\/chat\/[^/]+\/[^/]+$/

export function isRemoteDocumentPath(pathname: string): boolean {
  const path = pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname
  return REMOTE_DOCUMENT_PATHS.includes(path) || REMOTE_CONVERSATION_PATH.test(path)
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
    pathname === '/guest' ||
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
