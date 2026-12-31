import { expect, mock, test } from 'bun:test'

import type { BetterAuthConfig } from '../../src/config'

mock.module('server-only', () => ({}))
const { handleBetterAuthRequest } = await import('../../src/better-auth-server')

const ORIGIN = 'https://octy.test'
const config = { trustedOrigins: [ORIGIN] } as unknown as BetterAuthConfig

/** Better Auth stands in for the store: it records what reached it. */
function auth() {
  const reached: string[] = []
  return {
    reached,
    service: {
      api: {},
      handler: async (request: Request) => {
        reached.push(await request.text())
        return Response.json({ success: true })
      },
    } as never,
  }
}
const deletion = (body: string, headers: Record<string, string> = { origin: ORIGIN }) =>
  new Request(`${ORIGIN}/api/auth/delete-user`, { method: 'POST', body, headers })

test('deleting an account without its password never reaches Better Auth', async () => {
  for (const body of [
    '{}',
    'null',
    '"password"',
    'not json',
    JSON.stringify({ password: '' }),
    JSON.stringify({ password: 7 }),
    // An emailed link Adea never sends must not delete either, with a password beside it or not.
    JSON.stringify({ token: 'link' }),
    JSON.stringify({ password: 'right', token: 'link' }),
  ]) {
    const { reached, service } = auth()
    const response = await handleBetterAuthRequest(service, 'POST', deletion(body), config)
    expect({ body, status: response.status }).toEqual({ body, status: 400 })
    expect(await response.json()).toMatchObject({ code: 'PASSWORD_REQUIRED' })
    expect(response.headers.get('cache-control')).toContain('no-store')
    expect(reached).toEqual([])
  }
})

test('a deletion with the password reaches Better Auth with its body unread', async () => {
  const { reached, service } = auth()
  const body = JSON.stringify({ password: 'right' })
  const response = await handleBetterAuthRequest(service, 'POST', deletion(body), config)
  expect(response.status).toBe(200)
  expect(response.headers.get('cache-control')).toContain('no-store')
  expect(reached).toEqual([body])
})

test('another site cannot ask for the deletion, whatever password it sends', async () => {
  for (const headers of [{ origin: 'https://evil.test' }, {}] as Record<string, string>[]) {
    const { reached, service } = auth()
    const request = deletion(JSON.stringify({ password: 'right' }), headers)
    expect((await handleBetterAuthRequest(service, 'POST', request, config)).status).toBe(403)
    expect(reached).toEqual([])
  }
})
