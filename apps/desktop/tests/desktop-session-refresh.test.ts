import { describe, expect, test } from 'bun:test'
import type { DesktopSession } from '@adea-ai/auth/desktop'

import { createDesktopSessionRefresher } from '../shell/src/desktop-session-refresh'

const sessionId = '018fc7c8-4a45-7e7c-9b92-3e5eafca4ed1'
const credential = (n: number) => `credential-${String(n).padStart(4, '0')}-${'x'.repeat(28)}`
const session = (n: number): DesktopSession => ({
  credential: credential(n),
  expiresAt: '2030-01-01T00:00:00.000Z',
  sessionId,
})

/** A store and an Adea that rotates the credential on each refresh and refuses retired ones. */
function fixture(
  options: {
    offline?: () => boolean
    status?: () => number
    body?: () => unknown
    save?: (next: DesktopSession) => void
  } = {}
) {
  let stored: DesktopSession | null = session(1)
  let live = credential(1)
  let rotations = 0
  const requests: Array<{ url: string; headers: Headers }> = []
  const fetchImpl = (async (url: URL, init: RequestInit) => {
    const headers = new Headers(init.headers)
    requests.push({ url: String(url), headers })
    if (options.offline?.()) throw new TypeError('offline')
    const forced = options.status?.()
    if (forced) {
      const body = options.body?.()
      return body === undefined
        ? new Response(null, { status: forced })
        : Response.json(body, { status: forced })
    }
    if (headers.get('authorization') !== `Desktop ${live}`)
      return Response.json(
        { error: 'Desktop session is unavailable', reason: 'superseded' },
        { status: 401 }
      )
    rotations += 1
    const next = session(rotations + 1)
    live = next.credential
    return Response.json(next)
  }) as unknown as typeof fetch
  let clock = 0
  const refresher = createDesktopSessionRefresher({
    cloudOrigin: 'https://octy.ink',
    shellOrigin: 'http://127.0.0.1:4789',
    load: () => stored,
    save: (next) => {
      options.save?.(next)
      stored = next
    },
    fetchImpl,
    now: () => Date.parse('2026-12-19T00:00:00.000Z') + clock,
  })
  return {
    refresher,
    requests,
    stored: () => stored,
    setStored: (next: DesktopSession | null) => (stored = next),
    rotations: () => rotations,
    advance: (ms: number) => (clock += ms),
  }
}

describe('desktop session refresh in the shell', () => {
  test('rotates once and saves the new credential, presenting it from the shell origin', async () => {
    const f = fixture()
    const result = await f.refresher.refresh(session(1))
    expect(result).toEqual({ status: 'authenticated', session: session(2) })
    expect(f.stored()).toEqual(session(2))
    expect(f.requests).toHaveLength(1)
    expect(f.requests[0]!.url).toBe('https://octy.ink/api/auth/desktop/refresh')
    expect(f.requests[0]!.headers.get('origin')).toBe('http://127.0.0.1:4789')
    expect(f.requests[0]!.headers.get('x-adea-desktop-session')).toBe(sessionId)
  })

  test('two windows starting together share one refresh and both stay signed in', async () => {
    const f = fixture()
    const [main, popOut] = await Promise.all([
      f.refresher.refresh(session(1)),
      f.refresher.refresh(session(1)),
    ])
    expect(main).toEqual({ status: 'authenticated', session: session(2) })
    expect(popOut).toEqual(main)
    expect(f.rotations()).toBe(1)
  })

  test('a page that reloaded with the credential it read before the refresh gets the saved one', async () => {
    // The page asked, the shell saved the answer, and the page reloaded before it heard back. The
    // new page may still hold the retired credential: it must not be refused and signed out.
    const f = fixture()
    await f.refresher.refresh(session(1))
    expect(await f.refresher.refresh(session(1))).toEqual({
      status: 'authenticated',
      session: session(2),
    })
    expect(f.rotations()).toBe(1)
  })

  test('a reload soon after a refresh does not rotate again; a later start does', async () => {
    const f = fixture()
    await f.refresher.refresh(session(1))
    expect(await f.refresher.refresh(session(2))).toEqual({
      status: 'authenticated',
      session: session(2),
    })
    expect(f.rotations()).toBe(1)
    f.advance(11 * 60_000)
    expect(await f.refresher.refresh(session(2))).toEqual({
      status: 'authenticated',
      session: session(3),
    })
  })

  test('offline or a failing Adea keeps the session; only a refusal ends it', async () => {
    let offline = true
    const f = fixture({ offline: () => offline })
    expect(await f.refresher.refresh(session(1))).toEqual({ status: 'offline' })
    expect(f.stored()).toEqual(session(1))
    offline = false
    let status = 503
    let body: unknown
    const failing = fixture({ status: () => status, body: () => body })
    // 503 is a Worker over its CPU limit (1102); 400, 403 and 404 come from proxies and gateways.
    for (const code of [503, 500, 400, 403, 404, 401]) {
      status = code
      expect(await failing.refresher.refresh(session(1))).toEqual({ status: 'offline' })
    }
    status = 401
    body = { error: 'Unauthorized' }
    expect(await failing.refresher.refresh(session(1))).toEqual({ status: 'offline' })
    body = { error: 'Desktop session is unavailable', reason: 'revoked' }
    expect(await failing.refresher.refresh(session(1))).toEqual({
      status: 'refused',
      reason: 'revoked',
    })
    body = { error: 'Desktop session is unavailable' }
    expect(await failing.refresher.refresh(session(1))).toEqual({
      status: 'refused',
      reason: 'refused',
    })
    expect(failing.stored()).toEqual(session(1))
  })

  test('a refusal is not final when a newer credential was saved meanwhile', async () => {
    const f = fixture({
      status: () => 401,
      body: () => ({ error: 'Desktop session is unavailable', reason: 'superseded' }),
    })
    const answer = f.refresher.refresh(session(1))
    f.setStored(session(9))
    expect(await answer).toEqual({ status: 'authenticated', session: session(9) })
  })

  test('a rotated credential the store refused is still the answer', async () => {
    const f = fixture({
      save: () => {
        throw new Error('keyring refused the write')
      },
    })
    expect(await f.refresher.refresh(session(1))).toEqual({
      status: 'authenticated',
      session: session(2),
    })
  })

  test('a malformed or an expired session is refused without asking Adea; nothing stored is unchecked', async () => {
    const f = fixture()
    expect(await f.refresher.refresh({ credential: 'short' })).toEqual({
      status: 'refused',
      reason: 'invalid',
    })
    f.setStored({ ...session(1), expiresAt: '2020-01-01T00:00:00.000Z' })
    expect(await f.refresher.refresh(session(1))).toEqual({ status: 'refused', reason: 'expired' })
    f.setStored(null)
    expect(await f.refresher.refresh(session(1))).toEqual({ status: 'offline' })
    expect(f.requests).toHaveLength(0)
  })
})
