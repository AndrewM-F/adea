// Octy tells "signed out" from "nobody answered": only the first asks for a sign-in.
import { afterEach, beforeEach, expect, test } from 'bun:test'

import { loadSignIns } from '../src/lib/remote-account'
import { remoteUserId } from '../src/lib/remote-client'
import { RemoteSignedOutError } from '../src/lib/remote-machines'

const realFetch = globalThis.fetch
let answer: (path: string) => Response

beforeEach(() => {
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { location: { origin: 'https://octy.test' } },
  })
  globalThis.fetch = (async (input: RequestInfo | URL) =>
    answer(
      new URL(input instanceof Request ? input.url : String(input), 'https://octy.test').pathname
    )) as typeof fetch
})

afterEach(() => {
  globalThis.fetch = realFetch
  Reflect.deleteProperty(globalThis, 'window')
})

const noConnection = () => {
  throw new TypeError('Failed to fetch')
}

test('the signed-in list says a lost connection is one, not a sign-out', async () => {
  answer = noConnection
  const failure = await loadSignIns().catch((error: unknown) => error)
  expect(failure).toBeInstanceOf(Error)
  expect(failure).not.toBeInstanceOf(RemoteSignedOutError)

  answer = () => Response.json(null)
  expect(await loadSignIns().catch((error: unknown) => error)).toBeInstanceOf(RemoteSignedOutError)
})

test('a lost connection does not leave the page without an account until a reload', async () => {
  answer = noConnection
  expect(await remoteUserId()).toBeUndefined()

  const asked: string[] = []
  answer = (path) => {
    asked.push(path)
    return Response.json(null)
  }
  await remoteUserId()
  expect(asked).toContain('/api/auth/get-session')
})
