import { expect, mock, test } from 'bun:test'

mock.module('server-only', () => ({}))
const { createBetterAuthContextAdapter } = await import('../../src/better-auth-server')

const context = {
  getCookies: () => 'better-auth.session_token=kept',
  getHeader: () => undefined,
  getOrigin: () => 'https://octy.test',
  setCookie: () => {},
}
const adapter = (error: unknown) =>
  createBetterAuthContextAdapter(
    {
      api: {
        getSession: async () => {
          throw error
        },
      },
      handler: async () => new Response(),
    },
    () => context
  )
const answered = (statusCode: number) => Object.assign(new Error('API error'), { statusCode })

test('a session that could not be read is not reported as signed out', async () => {
  for (const error of [answered(500), new Error('connection refused')]) {
    await expect(adapter(error).getSession()).rejects.toThrow('could not be read')
    await expect(adapter(error).refreshSession()).rejects.toThrow('could not be read')
  }
})

test('a refused session is signed out', async () => {
  expect(await adapter(answered(401)).getSession()).toBeNull()
  expect(await adapter(answered(401)).refreshSession()).toBeNull()
})
