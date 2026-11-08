// The desktop's Delete account route: it opens the hosted page in the system browser and only learns
// the outcome. Every dependency is a disposable double; no account or cloud is involved.
import { describe, expect, test } from 'bun:test'
import { ApiClientError } from '@adea-ai/api-client'

import { createDesktopAccountDeletion } from '../src/lib/desktop-account-deletion'

const PAGE = 'https://octy.test/auth/delete-account'

function fixture(probe: () => Promise<unknown>) {
  const opened: string[] = []
  let signOuts = 0
  const deletion = createDesktopAccountDeletion({
    url: PAGE,
    openExternal: async (url) => {
      opened.push(url)
    },
    probe,
    signOutLocally: async () => {
      signOuts += 1
    },
  })
  return { deletion, opened, signOuts: () => signOuts }
}

describe('desktop account deletion', () => {
  test('opens the hosted page in the system browser and nothing else', async () => {
    const { deletion, opened, signOuts } = fixture(async () => [])
    await deletion.open()
    expect(opened).toEqual([PAGE])
    expect(signOuts()).toBe(0)
  })

  test('a session that still resolves keeps this app signed in', async () => {
    const { deletion, signOuts } = fixture(async () => [])
    expect(await deletion.check()).toBe('exists')
    expect(signOuts()).toBe(0)
  })

  test('a session that no longer resolves signs this app out locally', async () => {
    const { deletion, signOuts } = fixture(async () => {
      throw new ApiClientError('Unauthorized', 401, 'unauthorized')
    })
    expect(await deletion.check()).toBe('deleted')
    expect(signOuts()).toBe(1)
  })

  test('no connection, or any other failure, changes nothing here', async () => {
    for (const failure of [
      new TypeError('Failed to fetch'),
      new ApiClientError('Unavailable', 503),
      new ApiClientError('Forbidden', 403, 'forbidden'),
    ]) {
      const { deletion, signOuts } = fixture(async () => {
        throw failure
      })
      expect(await deletion.check()).toBe('offline')
      expect(signOuts()).toBe(0)
    }
  })
})
