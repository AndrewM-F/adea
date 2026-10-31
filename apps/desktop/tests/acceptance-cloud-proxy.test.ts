import { expect, test } from 'bun:test'
import { acceptanceCloudProxyRequest } from '../shell/src/acceptance/cloud-proxy'

test('acceptance proxy requires numeric loopback and refuses redirects', async () => {
  const request = new Request('http://127.0.0.1:4789/api/example')
  let redirect: RequestRedirect | undefined
  const fake = (async (_url: string | URL | Request, init?: RequestInit) => {
    redirect = init?.redirect
    return new Response(null, { status: 302, headers: { location: 'https://example.invalid' } })
  }) as typeof fetch
  expect(
    (
      await acceptanceCloudProxyRequest(
        request,
        'http://127.0.0.1:49123',
        'http://127.0.0.1:4789',
        fake
      )
    ).status
  ).toBe(502)
  expect(redirect).toBe('error')
  await expect(
    acceptanceCloudProxyRequest(request, 'http://localhost:49123', 'http://127.0.0.1:4789', fake)
  ).rejects.toThrow()
})
