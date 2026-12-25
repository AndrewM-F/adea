// Same-origin cloud proxy for the shell's loopback server. The bundled client
// calls `/api/*` on its own origin; the shell forwards those requests to the
// canonical desktop cloud origin, so the webview never issues a cross-origin
// API call and every forwarded request still presents the trusted shell origin
// the cloud's desktop lane requires. The origin literal stays owned by
// `apps/desktop/scripts/cloud-config.ts` (scripts/checks/check-desktop-origins.ts).
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  DESKTOP_TARGET_FILE,
  parseDesktopTarget,
  resolveShellCloudOrigin,
} from '../../scripts/cloud-config.ts'

/**
 * The origin forwarded requests target. It is the origin the client was built
 * for, read from the target record `apps/desktop/scripts/client.ts` persists
 * next to the client, so one build-time decision drives the client and the
 * shell alike, however the shell is launched. The shell
 * never infers a target from how it was launched:
 *
 * - no record, or a malformed one, stops the shell (fail closed);
 * - `ADEA_CLOUD_ORIGIN` may only restate the recorded origin;
 * - a build for a hosted origin outside a release build also needs
 *   `ADEA_ALLOW_HOSTED_CLOUD=true` at run time.
 */
export function resolveCloudOrigin(
  clientRoot: string,
  env: Record<string, string | undefined> = process.env
): string {
  let text: string
  try {
    text = readFileSync(join(clientRoot, DESKTOP_TARGET_FILE), 'utf8')
  } catch {
    throw new Error(
      `The desktop client has no build target (${DESKTOP_TARGET_FILE}); build it with the desktop client build`
    )
  }
  return resolveShellCloudOrigin(parseDesktopTarget(text), {
    explicit: env.ADEA_CLOUD_ORIGIN || undefined,
    allowHosted: env.ADEA_ALLOW_HOSTED_CLOUD,
  })
}

/** Whether the client was built as a release: the same target record, already validated by
 *  `resolveCloudOrigin` at boot. */
export function isReleaseDesktopBuild(clientRoot: string): boolean {
  return (
    parseDesktopTarget(readFileSync(join(clientRoot, DESKTOP_TARGET_FILE), 'utf8')).mode ===
    'release'
  )
}

/** Headers that never travel between the shell process and the cloud. */
const DROPPED_REQUEST_HEADERS = [
  'accept-encoding',
  'connection',
  'content-length',
  'cookie',
  'expect',
  'host',
  'referer',
  'te',
  'upgrade',
] as const
const DROPPED_RESPONSE_HEADERS = [
  'connection',
  'content-encoding',
  'content-length',
  'keep-alive',
  'set-cookie',
  'transfer-encoding',
] as const

/** Bun closes a request that is silent for 10 seconds by default. A live event stream is silent
 *  between events and a hosted call can take longer than that, so both would be cut mid-response
 *  (the client saw ERR_INCOMPLETE_CHUNKED_ENCODING and reconnected in a loop). The stream stays
 *  open until the client goes away; every other forwarded call gets a generous bound. */
export function proxyIdleTimeoutSeconds(request: Request): number {
  const streaming = (request.headers.get('accept') ?? '')
    .split(',')
    .some((value) => value.trim().split(';')[0]?.toLowerCase() === 'text/event-stream')
  return streaming ? 0 : 120
}

/**
 * The shell's own push-event stream. It carries every shell event the page listens for (git status,
 * the sign-in callback, the native Settings item) and the terminal and file stream frames, so it is
 * silent between events by design. Bun's default 10 second idle timeout cut it, and because the
 * page's events token is single use, the reconnect was refused (401) and the page never heard from
 * the shell again, which left a terminal on "connecting".
 */
const SHELL_EVENT_STREAM_PATH = '/__adea/events'

/** Idle timeout in seconds for a shell route: none for the event stream, Bun's default otherwise. */
export function shellRouteIdleTimeoutSeconds(pathname: string): number | undefined {
  return pathname === SHELL_EVENT_STREAM_PATH ? 0 : undefined
}

export function cloudProxyRequest(
  url: URL,
  incomingHeaders: Headers,
  cloudOrigin: string,
  shellOrigin: string
): { target: string; headers: Headers } {
  const headers = new Headers(incomingHeaders)
  for (const name of DROPPED_REQUEST_HEADERS) headers.delete(name)
  // The cloud's desktop lane only answers requests that present a trusted
  // shell origin; same-origin GETs carry no Origin header, so the proxy
  // states the one it serves.
  headers.set('origin', shellOrigin)
  return { target: `${cloudOrigin}${url.pathname}${url.search}`, headers }
}

const MAX_CLOUD_REDIRECTS = 5
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

function isAccessLogin(url: URL): boolean {
  return (
    url.hostname.endsWith('.cloudflareaccess.com') &&
    url.pathname.startsWith('/cdn-cgi/access/login/')
  )
}

/**
 * Fetches from the cloud origin and follows its redirects only while they stay on that origin: a
 * forwarded request carries session headers and a body meant for the cloud alone. Returns the URL
 * instead of a response when a redirect leaves the origin.
 */
async function fetchFromCloud(
  target: string,
  init: { method: string; headers: Headers; body?: ArrayBuffer; signal: AbortSignal }
): Promise<Response | URL> {
  const { origin } = new URL(target)
  let { method, body } = init
  const headers = new Headers(init.headers)
  let url = target
  for (let followed = 0; followed <= MAX_CLOUD_REDIRECTS; followed += 1) {
    const response = await fetch(url, {
      method,
      headers,
      body,
      redirect: 'manual',
      signal: init.signal,
    })
    const location = response.headers.get('location')
    if (!REDIRECT_STATUSES.has(response.status) || !location) return response
    await response.body?.cancel().catch(() => undefined)
    const next = new URL(location, url)
    if (next.origin !== origin) return next
    if (
      (response.status === 303 && method !== 'HEAD') ||
      ((response.status === 301 || response.status === 302) && method === 'POST')
    ) {
      method = 'GET'
      body = undefined
      headers.delete('content-type')
    }
    url = next.href
  }
  throw new Error('too many cloud redirects')
}

function webPageResponse(accessLogin: boolean): Response {
  return Response.json(
    accessLogin
      ? {
          code: 'cloud_access_required',
          message:
            'A web access sign-in page is blocking the workspace API. Contact your deployment administrator, then retry.',
        }
      : {
          code: 'cloud_response_invalid',
          message:
            'The workspace API returned a web page instead of data. Contact your deployment administrator, then retry.',
        },
    { status: 502 }
  )
}

export async function proxyCloudRequest(
  request: Request,
  cloudOrigin: string,
  shellOrigin: string
): Promise<Response> {
  const { target, headers } = cloudProxyRequest(
    new URL(request.url),
    request.headers,
    cloudOrigin,
    shellOrigin
  )
  // Propagate client aborts so a closed event stream does not leak the
  // upstream connection.
  const upstreamAbort = new AbortController()
  request.signal.addEventListener('abort', () => upstreamAbort.abort(), { once: true })
  try {
    const upstream = await fetchFromCloud(target, {
      method: request.method,
      headers,
      body:
        request.method === 'GET' || request.method === 'HEAD'
          ? undefined
          : await request.arrayBuffer(),
      signal: upstreamAbort.signal,
    })
    // An edge sign-in page answers as a redirect to another origin. Do not
    // expose its URL/query, challenge body, or authentication cookies.
    if (upstream instanceof URL) return webPageResponse(isAccessLogin(upstream))
    // API clients request JSON; never pass an HTML page to JSON bootstrap.
    const expectsJson = (request.headers.get('accept') ?? '')
      .split(',')
      .some((value) => value.trim().split(';')[0]?.toLowerCase() === 'application/json')
    const mediaType = upstream.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
    if (expectsJson && (mediaType === 'text/html' || mediaType === 'application/xhtml+xml')) {
      await upstream.body?.cancel().catch(() => undefined)
      return webPageResponse(false)
    }
    const responseHeaders = new Headers(upstream.headers)
    for (const name of DROPPED_RESPONSE_HEADERS) responseHeaders.delete(name)
    return new Response(upstream.body, { status: upstream.status, headers: responseHeaders })
  } catch {
    return Response.json(
      { code: 'cloud_unreachable', message: 'ADEA cloud is unreachable' },
      { status: 502 }
    )
  }
}
