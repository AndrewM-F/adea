// Who is signed in, as the remote pages ask once per page load.
import { afterEach, expect, spyOn, test } from 'bun:test'

import { remoteUserId } from '../src/lib/remote-client'

const answers: (() => Promise<Response>)[] = []
let asked = 0
const request = spyOn(globalThis, 'fetch').mockImplementation((async (
  input: string | URL | Request
) => {
  const url = input instanceof Request ? input.url : String(input)
  if (url.includes('/api/workspaces/bootstrap'))
    return Response.json({ principal: { temporary: false, userId: 'user-1' }, workspaces: [] })
  asked += 1
  return (answers.shift() ?? (async () => Response.json(null)))()
}) as unknown as typeof fetch)

afterEach(() => request.mockRestore())

test('an account that could not be read is asked for again, and then once', async () => {
  answers.push(async () => {
    throw new TypeError('Failed to fetch')
  })
  expect(await remoteUserId()).toBeUndefined()
  const at = new Date().toISOString()
  answers.push(async () =>
    Response.json({
      user: { id: 'account-1', email: 'person@example.test', emailVerified: true },
      session: {
        id: 'session-1',
        userId: 'account-1',
        createdAt: at,
        updatedAt: at,
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      },
    })
  )
  expect(await remoteUserId()).toBe('user-1')
  expect(await remoteUserId()).toBe('user-1')
  expect(asked).toBe(2)
})
