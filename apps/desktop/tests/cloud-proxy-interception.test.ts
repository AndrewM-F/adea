import { describe, expect, test } from 'bun:test'
import {
  proxyCloudRequest,
  proxyIdleTimeoutSeconds,
  shellRouteIdleTimeoutSeconds,
} from '../shell/src/cloud-proxy'

describe('cloud API interception', () => {
  async function proxy(upstream: Response, accept = 'application/json') {
    const original = globalThis.fetch
    try {
      globalThis.fetch = (async () => upstream) as typeof fetch
      return await proxyCloudRequest(
        new Request('http://127.0.0.1:4789/api/workspaces/bootstrap', {
          method: 'POST',
          headers: { accept },
        }),
        'https://cloud.example',
        'http://127.0.0.1:4789'
      )
    } finally {
      globalThis.fetch = original
    }
  }

  test('reports an Access login page without copying its URL, body or cookies', async () => {
    const upstream = new Response('<html>private-challenge</html>', {
      headers: { 'content-type': 'text/html; charset=UTF-8', 'set-cookie': 'private-cookie' },
    })
    Object.defineProperties(upstream, {
      redirected: { value: true },
      url: {
        value:
          'https://team.cloudflareaccess.com/cdn-cgi/access/login/cloud.example?token=private-token',
      },
    })
    const response = await proxy(upstream)
    expect(response.status).toBe(502)
    expect(await response.json()).toEqual({
      code: 'cloud_access_required',
      message:
        'A web access sign-in page is blocking the workspace API. Contact your deployment administrator, then retry.',
    })
    expect(response.headers.has('set-cookie')).toBe(false)
    expect(response.headers.has('location')).toBe(false)
  })

  test('rejects HTML disguised as successful JSON API delivery', async () => {
    const response = await proxy(
      new Response('<html>edge failure</html>', {
        headers: { 'content-type': 'TEXT/HTML; charset=utf-8' },
      })
    )
    expect(response.status).toBe(502)
    expect((await response.json()).code).toBe('cloud_response_invalid')
  })

  test('preserves legitimate redirected JSON API responses', async () => {
    const upstream = Response.json({ ok: true })
    Object.defineProperties(upstream, {
      redirected: { value: true },
      url: { value: 'https://cloud.example/api/new-path' },
    })
    const response = await proxy(upstream)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true })
  })

  test('preserves HTML requested as HTML and non-HTML streams', async () => {
    const html = await proxy(
      new Response('<html>authorize</html>', {
        headers: { 'content-type': 'text/html' },
      }),
      'text/html'
    )
    expect(html.status).toBe(200)
    expect(await html.text()).toBe('<html>authorize</html>')
    const stream = await proxy(
      new Response('data: ready\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      }),
      'text/event-stream'
    )
    expect(stream.status).toBe(200)
    expect(await stream.text()).toBe('data: ready\n\n')
  })
  test('classifies XHTML errors without trusting provider-looking hostnames', async () => {
    const upstream = new Response('<html>private</html>', {
      status: 403,
      headers: { 'content-type': 'application/xhtml+xml' },
    })
    Object.defineProperties(upstream, {
      redirected: { value: true },
      url: {
        value:
          'https://team.cloudflareaccess.com.example/cdn-cgi/access/login/cloud.example?secret=redacted',
      },
    })
    const response = await proxy(upstream)
    expect(response.status).toBe(502)
    expect((await response.json()).code).toBe('cloud_response_invalid')
  })

  test('a failed upstream body cancellation does not hide the diagnostic', async () => {
    const upstream = new Response(
      new ReadableStream({
        cancel() {
          throw new Error('private cancellation detail')
        },
      }),
      { headers: { 'content-type': 'text/html' } }
    )
    const response = await proxy(upstream)
    expect(response.status).toBe(502)
    expect((await response.json()).code).toBe('cloud_response_invalid')
  })
})

test('a live event stream is never idle-closed and other forwarded calls get a generous bound', () => {
  const request = (accept?: string) =>
    new Request('http://127.0.0.1:4789/api/v1/workspaces/w/events', {
      headers: accept ? { accept } : {},
    })
  expect(proxyIdleTimeoutSeconds(request('text/event-stream'))).toBe(0)
  expect(proxyIdleTimeoutSeconds(request('text/event-stream, */*;q=0.1'))).toBe(0)
  expect(proxyIdleTimeoutSeconds(request('application/json'))).toBe(120)
  expect(proxyIdleTimeoutSeconds(request())).toBe(120)
})

test('the shell event stream is never idle-closed, and no other shell route changes', () => {
  expect(shellRouteIdleTimeoutSeconds('/__adea/events')).toBe(0)
  expect(shellRouteIdleTimeoutSeconds('/__adea/invoke')).toBeUndefined()
  expect(shellRouteIdleTimeoutSeconds('/__adea/events-token')).toBeUndefined()
  expect(shellRouteIdleTimeoutSeconds('/api/workspaces')).toBeUndefined()
})
