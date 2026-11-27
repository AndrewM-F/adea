import { expect, test } from 'bun:test'
import { createApiClient } from '../../src'

test('Sim uses the existing desktop or temporary transport identity and abort signal', async () => {
  const seen: { url: string; init: RequestInit }[] = []
  const client = createApiClient({
    client: 'desktop',
    getTemporaryCredential: () => 'fixture-only',
    fetchImpl: (async (url, init) => {
      seen.push({ url: String(url), init: init! })
      return Response.json({ frameOrigin: null })
    }) as typeof fetch,
  })
  const signal = new AbortController().signal
  await client.simConfiguration(signal)
  await client.requestSimLaunch({ schemaVersion: 1 }, signal)
  expect(seen.map((request) => request.url)).toEqual(['/api/sim/config', '/api/sim/launch'])
  for (const request of seen) {
    expect(new Headers(request.init.headers).get('authorization')).toBe('Temporary fixture-only')
    expect(new Headers(request.init.headers).get('x-adea-client')).toBe('desktop')
    expect(request.init.credentials).toBe('omit')
    expect(request.init.signal).toBe(signal)
  }
})

function launchAnswering(answer: () => Promise<Response>) {
  return createApiClient({ fetchImpl: answer as typeof fetch })
}

test.each([
  [401, { error: 'unauthorized' }, 'unauthenticated'],
  [403, { status: 'denied', reason: 'unauthenticated' }, 'unauthenticated'],
  [403, { status: 'denied', reason: 'not_entitled' }, 'not_entitled'],
  [403, { error: 'forbidden' }, 'not_entitled'],
])('a %i launch resolves to a denial, not an outage', async (status, body, reason) => {
  const client = launchAnswering(async () => Response.json(body, { status }))
  expect(await client.requestSimLaunch({}, new AbortController().signal)).toEqual({
    status: 'denied',
    reason,
  })
})

test('a server error or a network failure still rejects', async () => {
  const signal = new AbortController().signal
  const failing = launchAnswering(async () => Response.json({ error: 'internal' }, { status: 500 }))
  await expect(failing.requestSimLaunch({}, signal)).rejects.toMatchObject({ status: 500 })
  const offline = launchAnswering(async () => {
    throw new TypeError('Failed to fetch')
  })
  await expect(offline.requestSimLaunch({}, signal)).rejects.toBeInstanceOf(TypeError)
})
