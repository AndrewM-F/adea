import { expect, mock, test } from 'bun:test'

mock.module('server-only', () => ({}))
const { createBetterAuthContextAdapter } = await import('../../src/better-auth-server')

/** An adapter whose store answers as `api` says, and the cookies the request ended up setting. */
function adapter(api: Record<string, () => Promise<unknown>>) {
  const cookies: string[] = []
  return {
    cookies,
    auth: createBetterAuthContextAdapter(
      { api, handler: async () => new Response() } as never,
      () => ({
        getCookies: () => 'better-auth.session_token=kept',
        getHeader: () => undefined,
        getOrigin: () => 'https://octy.test',
        setCookie: (...cookie: unknown[]) => void cookies.push(String(cookie[0])),
      })
    ),
  }
}
const down = async () => {
  throw new Error('connection refused')
}

test('a sign-out the store did not take is reported, and leaves the cookie alone', async () => {
  const { auth, cookies } = adapter({ signOut: down })
  await expect(auth.signOut()).rejects.toThrow('Authentication provider request failed')
  expect(cookies).toEqual([])
})

test('a session is revoked by its own token, and only one the person holds', async () => {
  const revoked: unknown[] = []
  const { auth } = adapter({
    listSessions: async () => [
      { id: 'here', token: 'token-here', userId: 'u' },
      { id: 'phone', token: 'token-phone', userId: 'u' },
    ],
    // An endpoint that hands back no headers yields its payload alone.
    revokeSession: async (...input: unknown[]) => {
      revoked.push((input[0] as { body: unknown }).body)
      return { status: true }
    },
  })
  await auth.revokeSession('phone')
  expect(revoked).toEqual([{ token: 'token-phone' }])
  await expect(auth.revokeSession('someone-elses')).rejects.toThrow('unavailable')
  expect(revoked).toHaveLength(1)
})

const listed = async () => [{ id: 'phone', token: 'token-phone' }]

test('a revocation that could not be read or written never reads as done', async () => {
  await expect(adapter({ listSessions: down }).auth.revokeSession('phone')).rejects.toThrow(
    'Authentication provider request failed'
  )
  await expect(
    adapter({ listSessions: listed, revokeSession: down }).auth.revokeSession('phone')
  ).rejects.toThrow('Authentication provider request failed')
})
