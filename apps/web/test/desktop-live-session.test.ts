import { expect, test } from 'bun:test'
import {
  createDesktopSessionManager,
  DesktopSessionRefusalError,
  type DesktopSession,
  type DesktopSessionBroker,
} from '@adea-ai/auth/desktop'

import { createLiveDesktopSession } from '../src/lib/desktop-live-session'

const signIn = (n: number, sessionId = '018fc7c8-4a45-7e7c-9b92-3e5eafca4ed1'): DesktopSession => ({
  credential: `opaque-user-session-credential-000000${n}`,
  expiresAt: '2030-01-01T00:00:00.000Z',
  sessionId,
})

const refusedByAdea = () => Response.json({ code: 'workspace_unavailable' }, { status: 401 })

/** An open window signed in with credential 1, over an Adea that accepts only `live`. */
function openWindow(refresh?: DesktopSessionBroker['refresh']) {
  let stored: DesktopSession | null = signIn(1)
  let live = signIn(1).credential
  let clock = 0
  let refusal = refusedByAdea
  const sent: Array<{ authorization: string | null; body: unknown }> = []
  const said: string[] = []
  const refreshes: Array<boolean | undefined> = []
  const manager = createDesktopSessionManager({
    broker: {
      exchange: async () => signIn(9),
      logout: async () => {},
      refresh: async (session, refused) => {
        refreshes.push(refused)
        if (!refresh) throw new TypeError('offline')
        return refresh(session, refused)
      },
      revoke: async () => {},
    },
    vault: {
      clear: async () => void (stored = null),
      load: async () => stored,
      save: async (session) => void (stored = session),
    },
  })
  const session = createLiveDesktopSession({
    now: () => clock,
    recheck: (refused) => manager.recheck(refused),
  })
  session.listen({
    ended: (_session, reason) => said.push(`ended ${reason}`),
    replaced: (next) => said.push(`replaced ${next.sessionId}`),
  })
  const opened = signIn(1)
  const send = session.fetch(() => opened, (async (
    _input: RequestInfo | URL,
    init?: RequestInit
  ) => {
    const authorization = new Headers(init?.headers).get('authorization')
    sent.push({ authorization, body: init?.body })
    return authorization === `Desktop ${live}` ? Response.json({ ok: true }) : refusal()
  }) as typeof fetch)
  return {
    sent,
    said,
    refreshes,
    session,
    opened,
    advance: (ms: number) => void (clock += ms),
    stored: () => stored,
    store: (next: DesktopSession | null) => void (stored = next),
    accept: (credential: string) => void (live = credential),
    refuseWith: (answer: () => Response) => void (refusal = answer),
    request: (init: RequestInit = {}) =>
      send('/api/v1/anything', {
        ...init,
        headers: {
          authorization: `Desktop ${session.current(opened).credential}`,
          'x-adea-desktop-session': opened.sessionId,
        },
      }),
  }
}

test('a credential another window rotated is taken up, and the refused save is sent again', async () => {
  const window = openWindow()
  window.store(signIn(2))
  window.accept(signIn(2).credential)
  const answers = await Promise.all([
    window.request({ method: 'POST', body: '{"text":"hello"}' }),
    window.request(),
  ])
  expect(answers.map(({ status }) => status)).toEqual([200, 200])
  expect(window.sent.at(-1)!.authorization).toBe(`Desktop ${signIn(2).credential}`)
  expect(window.sent.filter(({ body }) => body === '{"text":"hello"}')).toHaveLength(2)
  // What the store already holds needs no refresh, and the next request starts with it.
  expect(window.refreshes).toEqual([])
  expect(window.session.current(window.opened)).toEqual(signIn(2))
  expect(window.said).toEqual([])
})

test('a sign-in ended while the app is open is said once and forgotten', async () => {
  const window = openWindow(async () => {
    throw new DesktopSessionRefusalError('revoked')
  })
  window.accept('nothing')
  const answers = await Promise.all([window.request(), window.request(), window.request()])
  expect(answers.map(({ status }) => status)).toEqual([401, 401, 401])
  window.advance(60_000)
  await window.request()
  expect(window.said).toEqual(['ended revoked'])
  expect(window.refreshes).toEqual([true])
  expect(window.stored()).toBeNull()
})

test('a sign-in that cannot be checked stays, and the refused request is one to try again', async () => {
  const window = openWindow()
  window.accept('nothing')
  expect((await window.request()).status).toBe(503)
  expect((await window.request()).status).toBe(503)
  expect(window.refreshes).toHaveLength(1)
  window.advance(31_000)
  expect((await window.request()).status).toBe(503)
  expect(window.refreshes).toHaveLength(2)
  expect(window.said).toEqual([])
  expect(window.stored()).toEqual(signIn(1))
})

test('a gateway page that answers 401 is not a refusal of the sign-in', async () => {
  const window = openWindow()
  window.accept('nothing')
  window.refuseWith(
    () => new Response('<html>', { status: 401, headers: { 'content-type': 'text/html' } })
  )
  expect((await window.request()).status).toBe(401)
  expect(window.refreshes).toEqual([])
})

test('a sign-in made since in another window is offered, never taken up in place', async () => {
  const window = openWindow()
  const other = signIn(7, '018fc7c8-4a45-7e7c-9b92-3e5eafca4ed2')
  window.store(other)
  window.accept(other.credential)
  expect((await window.request()).status).toBe(401)
  expect(window.said).toEqual([`replaced ${other.sessionId}`])
  expect(window.session.current(window.opened)).toEqual(signIn(1))
})
