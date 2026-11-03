// Same-origin cloud proxy for the shell's loopback server. The bundled client
// calls `/api/*` on its own origin; the shell forwards those requests to the
// canonical desktop cloud origin, so the webview never issues a cross-origin
// API call and every forwarded request still presents the trusted shell origin
// the cloud's desktop lane requires. The origin literal stays owned by
// `apps/desktop/scripts/cloud-config.mjs` (scripts/check-desktop-origins.mjs).
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  DESKTOP_TARGET_FILE,
  parseDesktopTarget,
  resolveShellCloudOrigin,
} from '../../scripts/cloud-config.mjs'

/**
 * The origin forwarded requests target. It is the origin the client was built
 * for, read from the target record `apps/desktop/scripts/client.mjs` persists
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
export const SHELL_EVENT_STREAM_PATH = '/__adea/events'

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
    const upstream = await fetch(target, {
      method: request.method,
      headers,
      body:
        request.method === 'GET' || request.method === 'HEAD'
          ? undefined
          : await request.arrayBuffer(),
      redirect: 'follow',
      signal: upstreamAbort.signal,
    })
    // API clients request JSON. An edge sign-in page can follow a successful
    // redirect and arrive as HTTP 200; never pass that HTML to JSON bootstrap.
    // Do not expose its URL/query, challenge body, or authentication cookies.
    const expectsJson = (request.headers.get('accept') ?? '')
      .split(',')
      .some((value) => value.trim().split(';')[0]?.toLowerCase() === 'application/json')
    const mediaType = upstream.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
    if (expectsJson && (mediaType === 'text/html' || mediaType === 'application/xhtml+xml')) {
      let accessLogin = false
      if (upstream.redirected && upstream.url) {
        const destination = new URL(upstream.url)
        accessLogin =
          destination.hostname.endsWith('.cloudflareaccess.com') &&
          destination.pathname.startsWith('/cdn-cgi/access/login/')
      }
      await upstream.body?.cancel().catch(() => undefined)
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
    const responseHeaders = new Headers(upstream.headers)
    for (const name of DROPPED_RESPONSE_HEADERS) responseHeaders.delete(name)
    return new Response(upstream.body, { status: upstream.status, headers: responseHeaders })
  } catch {
    return Response.json(
      { code: 'cloud_unreachable', message: 'Adea cloud is unreachable' },
      { status: 502 }
    )
  }
}
