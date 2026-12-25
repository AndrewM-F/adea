import { describe, expect, test } from 'bun:test'
import {
  proxyCloudRequest,
  proxyIdleTimeoutSeconds,
  shellRouteIdleTimeoutSeconds,
} from '../shell/src/cloud-proxy'

describe('cloud API interception', () => {
  type Sent = { url: string; method?: string; body?: unknown; headers: Headers }
  /** Answers each upstream request with the next response; a `follow` request is refused. */
  async function proxy(
    upstream: Response | Response[],
    accept = 'application/json',
    sent: Sent[] = []
  ) {
    const original = globalThis.fetch
    const responses = [upstream].flat()
    try {
      globalThis.fetch = (async (url: string, init: RequestInit) => {
        if (init.redirect !== 'manual') throw new Error('the proxy must check each redirect')
        sent.push({
          url,
          method: init.method,
          body: init.body,
          headers: new Headers(init.headers),
        })
        return responses.length > 1 ? responses.shift() : responses[0]
      }) as typeof fetch
      return await proxyCloudRequest(
        new Request('http://127.0.0.1:4789/api/workspaces/bootstrap', {
          method: 'POST',
          headers: { accept, 'content-type': 'application/json' },
          body: '{}',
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
      status: 302,
      headers: {
        'content-type': 'text/html; charset=UTF-8',
        'set-cookie': 'private-cookie',
        location:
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
    const sent: Sent[] = []
    const response = await proxy(
      [
        new Response(null, { status: 307, headers: { location: '/api/new-path' } }),
        new Response(null, {
          status: 303,
          headers: { location: 'https://cloud.example/api/result' },
        }),
        Response.json({ ok: true }),
      ],
      undefined,
      sent
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true })
    expect(sent.map(({ url, method }) => [method, url])).toEqual([
      ['POST', 'https://cloud.example/api/workspaces/bootstrap'],
      ['POST', 'https://cloud.example/api/new-path'],
      ['GET', 'https://cloud.example/api/result'],
    ])
    expect(sent[1]?.body).toBeDefined()
    expect(sent[2]?.body).toBeUndefined()
    expect(sent[2]?.headers.has('content-type')).toBe(false)
  })

  test.each([
    'https://other.example/api/workspaces/bootstrap',
    'http://cloud.example/api/workspaces/bootstrap',
    'https://cloud.example:8443/api/workspaces/bootstrap',
    '//other.example/api',
  ])('does not send a request on to another origin (%s)', async (location) => {
    for (const accept of ['application/json', 'text/html', 'text/event-stream']) {
      const sent: Sent[] = []
      const response = await proxy(
        [new Response(null, { status: 307, headers: { location } }), Response.json({ ok: true })],
        accept,
        sent
      )
      expect(sent).toHaveLength(1)
      expect(response.status).toBe(502)
      expect((await response.json()).code).toBe('cloud_response_invalid')
      expect(response.headers.has('location')).toBe(false)
    }
  })

  test('stops a redirect loop', async () => {
    const sent: Sent[] = []
    const response = await proxy(
      new Response(null, { status: 307, headers: { location: '/api/loop' } }),
      undefined,
      sent
    )
    expect(sent).toHaveLength(6)
    expect(response.status).toBe(502)
    expect((await response.json()).code).toBe('cloud_unreachable')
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
    const lookalike = new Response(null, {
      status: 302,
      headers: {
        location:
          'https://team.cloudflareaccess.com.example/cdn-cgi/access/login/cloud.example?secret=redacted',
      },
    })
    for (const answer of [upstream, lookalike]) {
      const response = await proxy(answer)
      expect(response.status).toBe(502)
      expect((await response.json()).code).toBe('cloud_response_invalid')
    }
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
