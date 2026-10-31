import { cloudProxyRequest } from '../cloud-proxy'

/** The acceptance caller must already own the exact listener for this origin. */
export async function acceptanceCloudProxyRequest(
  request: Request,
  cloudOrigin: string,
  shellOrigin: string,
  fetchImpl: typeof fetch = fetch
): Promise<Response> {
  if (!/^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/.test(cloudOrigin)) {
    throw new Error('acceptance cloud origin must be numeric loopback')
  }
  const port = Number(new URL(cloudOrigin).port)
  if (port > 65535) throw new Error('invalid acceptance cloud port')
  const { target, headers } = cloudProxyRequest(
    new URL(request.url),
    request.headers,
    cloudOrigin,
    shellOrigin
  )
  try {
    const upstream = await fetchImpl(target, {
      method: request.method,
      headers,
      body:
        request.method === 'GET' || request.method === 'HEAD'
          ? undefined
          : await request.arrayBuffer(),
      redirect: 'error',
      signal: request.signal,
    })
    // Even injected implementations cannot relay a redirect to the browser.
    if (upstream.status >= 300 && upstream.status < 400) return new Response(null, { status: 502 })
    return new Response(upstream.body, {
      status: upstream.status,
      headers: { 'cache-control': 'no-store' },
    })
  } catch {
    return new Response(null, { status: 502 })
  }
}
