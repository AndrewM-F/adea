// Octy's pages name the signed-in person as the app does: by the name in Settings › Account, and by
// the sign-in's own while the account does not answer.
import { afterEach, expect, mock, test } from 'bun:test'

const session = { displayName: 'Sam Carter', email: 'sam@example.com' }
let signedIn = true
let account: () => Promise<unknown>

mock.module('@adea-ai/auth/client', () => ({
  createAuthClientAdapter: () => ({
    getSession: async () => (signedIn ? { profile: session } : null),
  }),
}))
mock.module('../src/lib/remote-client', () => ({
  remoteClient: () => ({ getAccountProfile: () => account() }),
}))
const { readRemoteProfile } = await import('../src/lib/remote-profile')

const answers = (profile: { displayName?: string | null; name: string | null }) => async () => ({
  profile: { photo: null, updatedAt: null, ...profile },
})

afterEach(() => {
  signedIn = true
})

test('the name from Settings wins over the one the sign-in has', async () => {
  account = answers({ displayName: 'Sam', name: 'Sam' })
  expect(await readRemoteProfile()).toEqual({ displayName: 'Sam', email: 'sam@example.com' })
})

test('the sign-in names the person when the account does not answer or has only an email', async () => {
  account = async () => {
    throw new Error('offline')
  }
  expect(await readRemoteProfile()).toEqual(session)
  account = answers({ displayName: 'sam@example.com', name: null })
  expect(await readRemoteProfile()).toEqual(session)
})

test('signed out, nobody is read', async () => {
  signedIn = false
  account = async () => {
    throw new Error('must not be asked')
  }
  expect(await readRemoteProfile()).toBeNull()
})
