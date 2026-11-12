/**
 * Live development: the shell serves the single UI from a Vite dev server
 * instead of the built client, so edits in the checkout reach the open window
 * through Vite's hot module replacement. `apps/desktop/scripts/live.mjs` is the
 * only launcher that sets it.
 *
 * The window still loads the trusted shell origin: the shell forwards every
 * client request to Vite and injects the bridge into the HTML exactly as it does
 * for the built client. Vite's HMR socket connects to Vite's own port directly.
 */

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])

/** Headers that never travel between the shell and the dev server. */
const DROPPED_REQUEST_HEADERS = ['accept-encoding', 'connection', 'host', 'keep-alive', 'upgrade']
const DROPPED_RESPONSE_HEADERS = [
  'connection',
  'content-encoding',
  'content-length',
  'keep-alive',
  'transfer-encoding',
]

/**
 * The dev server origin to proxy the client to, or undefined when live mode is
 * off. Only a loopback HTTP origin is accepted, and never for a release build.
 */
export function resolveClientDevOrigin(
  value: string | undefined,
  releaseBuild: boolean
): string | undefined {
  if (!value) return undefined
  if (releaseBuild) throw new Error('ADEA_CLIENT_DEV_URL is refused for a release build')
  const url = new URL(value)
  if (url.protocol !== 'http:' || !LOOPBACK_HOSTS.has(url.hostname)) {
    throw new Error('ADEA_CLIENT_DEV_URL must be a loopback http origin')
  }
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('ADEA_CLIENT_DEV_URL must be a bare origin')
  }
  return url.origin
}

/** Forward one client request to the dev server, injecting the bridge into HTML. */
export async function proxyClientDevRequest(
  request: Request,
  devOrigin: string,
  transformHtml: (html: string, request: Request) => string,
  fetchImpl: typeof fetch = fetch
): Promise<Response> {
  const source = new URL(request.url)
  const target = new URL(source.pathname + source.search, devOrigin)
  const headers = new Headers(request.headers)
  for (const name of DROPPED_REQUEST_HEADERS) headers.delete(name)
  const hasBody = request.method !== 'GET' && request.method !== 'HEAD'
  let upstream: Response
  try {
    upstream = await fetchImpl(target, {
      method: request.method,
      headers,
      body: hasBody ? await request.arrayBuffer() : undefined,
      redirect: 'manual',
    })
  } catch {
    // The page retries on its own while the dev server (re)starts.
    return new Response(
      '<!doctype html><meta http-equiv="refresh" content="2"><p>Waiting for the live UI dev server…</p>',
      { status: 502, headers: { 'content-type': 'text/html; charset=utf-8' } }
    )
  }
  const responseHeaders = new Headers(upstream.headers)
  for (const name of DROPPED_RESPONSE_HEADERS) responseHeaders.delete(name)
  const type = responseHeaders.get('content-type') ?? ''
  if (type.startsWith('text/html') && request.method !== 'HEAD') {
    const html = transformHtml(await upstream.text(), request)
    return new Response(html, { status: upstream.status, headers: responseHeaders })
  }
  return new Response(request.method === 'HEAD' ? null : upstream.body, {
    status: upstream.status,
    headers: responseHeaders,
  })
}
