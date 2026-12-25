import { beforeEach, expect, mock, test } from 'bun:test'

const session = mock(async (): Promise<unknown> => null)
void mock.module('@adea-ai/auth/client', () => ({
  createAuthClientAdapter: () => ({ readSession: session }),
}))
const { remoteClient, remoteUserId } = await import('../src/lib/remote-client')
const bootstrap = mock(async () => ({ principal: { userId: 'usr_1', temporary: false } }))
remoteClient().bootstrapWorkspace = bootstrap as never

beforeEach(() => bootstrap.mockClear())

test('who is signed in is asked again after a read that found nobody', async () => {
  expect(await remoteUserId()).toBeUndefined()
  // A lost network: nobody could say.
  session.mockImplementationOnce(async () => Promise.reject(new Error('offline')))
  expect(await remoteUserId()).toBeUndefined()
  session.mockImplementation(async () => ({ subject: 'acc_1' }))
  expect(await remoteUserId()).toBe('usr_1')
  expect(await remoteUserId()).toBe('usr_1')
  expect(bootstrap).toHaveBeenCalledTimes(1)
})
