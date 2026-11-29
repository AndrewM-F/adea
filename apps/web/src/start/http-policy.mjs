/**
 * Framework-free HTTP policy for dynamic worker responses. Static assets are
 * served by the Cloudflare asset layer and never reach the worker, so every
 * response produced here stays private/no-store and unindexed, mirroring the
 * migration-era gateway contract.
 */
const PRIVATE_HEADERS = {
  'Cache-Control': 'private, no-store',
  'X-Robots-Tag': 'noindex, nofollow, noarchive',
}

/** Internal request header carrying the entry decision into the document render. */
export const ENTRY_ACCESS_HEADER = 'x-adea-entry-access'

/** @param {number} status @param {string} message @param {string} [allow] */
export function failure(status, message, allow) {
  const headers = { ...PRIVATE_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' }
  if (allow) headers.Allow = allow
  return new Response(message, { status, headers })
}

/**
 * Unsupported root PHP scripts have no application route and return a small 404 before SSR.
 * The root document keeps its migration-era HTTP contract: GET/HEAD only.
 * @param {Request} request
 * @returns {Response | null} a failure response, or null when the request may proceed
 */
export function rootDocumentPolicy(request) {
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
export const REMOTE_DOCUMENT_PATHS = Object.freeze([
  '/today',
  '/approvals',
  '/chat',
  '/team',
  '/machines',
  '/me',
])

/** Where Octy opens: the root and sign-in send you here. */
export const OCTY_HOME = '/today'

/** One open conversation: `/chat/<workspace id>/<conversation id>`. */
const REMOTE_CONVERSATION_PATH = /^\/chat\/[^/]+\/[^/]+$/

/** @param {string} pathname */
export function isRemoteDocumentPath(pathname) {
  const path = pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname
  return REMOTE_DOCUMENT_PATHS.includes(path) || REMOTE_CONVERSATION_PATH.test(path)
}

/**
 * Paths anyone reaches without a session: sign-in and its callbacks, invitations, the API (which
 * answers for itself), framework endpoints, and files.
 * @param {string} pathname
 */
function isOpenPath(pathname) {
  return (
    pathname === '/api' ||
    pathname.startsWith('/api/') ||
    pathname.startsWith('/auth/') ||
    pathname === '/invite' ||
    pathname.startsWith('/invite/') ||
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
 * @param {string} pathname
 * @param {boolean} workspaceLane true only in local development
 * @returns {'octy' | 'workspace' | null}
 */
export function documentGate(pathname, workspaceLane) {
  if (pathname === '/') return workspaceLane ? 'workspace' : 'octy'
  if (isRemoteDocumentPath(pathname)) return 'octy'
  if (workspaceLane || isOpenPath(pathname)) return null
  return 'octy'
}

/**
 * Octy's pages are documents: GET and HEAD only.
 * @param {Request} request
 * @returns {Response | null} a response, or null when the request may proceed
 */
export function remoteDocumentPolicy(request) {
  const { pathname } = new URL(request.url)
  if (!isRemoteDocumentPath(pathname)) return null
  if (request.method === 'GET' || request.method === 'HEAD') return null
  return failure(405, 'Method not allowed', 'GET, HEAD')
}

/**
 * The entry decision must never be supplied by the caller. Strip any inbound
 * copy before the handler sees the request.
 * @param {Request} request
 * @returns {Request}
 */
export function stripEntryAccessHeader(request) {
  if (!request.headers.has(ENTRY_ACCESS_HEADER)) return request
  const headers = new Headers(request.headers)
  headers.delete(ENTRY_ACCESS_HEADER)
  return new Request(request, { headers })
}

/** @param {Request} request @param {'allowed' | 'denied'} access */
export function withEntryAccess(request, access) {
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
 * @param {Headers} headers
 */
function setPrivateHeaders(headers) {
  try {
    for (const [name, value] of Object.entries(PRIVATE_HEADERS)) headers.set(name, value)
    return true
  } catch {
    return false
  }
}

/** @param {Response} response @param {Request} request */
export async function finalizeDynamicResponse(response, request) {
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
