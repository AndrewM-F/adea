import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, test } from 'bun:test'
import type { DesktopSession } from '@adea-ai/auth/desktop'

import { createDesktopAuthStore, createSecretsKeychainPort } from '../shell/src/desktop-auth-store'
import { createDesktopSessionRefresher } from '../shell/src/desktop-session-refresh'
import { deriveRefreshRetryKey } from '../shell/src/pi-device/identity'
import type { BunSecretsApi } from '../shell/src/dev-runtime/vault'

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

  test('a session Adea has refused since its refresh is checked with Adea again', async () => {
    const f = fixture()
    await f.refresher.refresh(session(1))
    f.advance(60_000)
    expect(await f.refresher.refresh(session(2), true)).toEqual({
      status: 'authenticated',
      session: session(3),
    })
    // The other windows refused with it share that answer.
    expect(await f.refresher.refresh(session(3), true)).toEqual({
      status: 'authenticated',
      session: session(3),
    })
    expect(f.rotations()).toBe(2)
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

  test('a lost answer is asked for again with the same key, also after a restart', async () => {
    const seed = Buffer.alloc(32, 7)
    let stored: DesktopSession = session(1)
    let answered: string | undefined
    const keys: Array<string | null> = []
    // An Adea that stored the refresh, and answers it again only to the key that asked for it.
    const fetchImpl = (async (_url: URL, init: RequestInit) => {
      const key = new Headers(init.headers).get('x-adea-refresh-retry-key')
      keys.push(key)
      if (answered === undefined) {
        answered = key!
        throw new TypeError('connection lost')
      }
      return key === answered
        ? Response.json(session(2))
        : Response.json({ reason: 'superseded' }, { status: 401 })
    }) as unknown as typeof fetch
    const start = () =>
      createDesktopSessionRefresher({
        cloudOrigin: 'https://octy.ink',
        shellOrigin: 'http://127.0.0.1:4789',
        load: () => stored,
        save: (next) => void (stored = next),
        retryKey: (current) => deriveRefreshRetryKey(seed, current),
        fetchImpl,
        now: () => Date.parse('2026-12-19T00:00:00.000Z'),
      })
    expect(await start().refresh(session(1))).toEqual({ status: 'offline' })
    expect(stored).toEqual(session(1))
    expect(await start().refresh(session(1))).toEqual({
      status: 'authenticated',
      session: session(2),
    })
    expect(stored).toEqual(session(2))
    expect(keys[0]).toMatch(/^[A-Za-z0-9_-]{43}$/)
    // Another credential, or another computer, has another key.
    expect(deriveRefreshRetryKey(seed, session(2))).not.toBe(keys[0]!)
    expect(deriveRefreshRetryKey(Buffer.alloc(32, 8), session(1))).not.toBe(keys[0]!)
  })

  test('a credential store that cannot be read sends the refresh without a key', async () => {
    let sent: string | null = 'unset'
    const refresher = createDesktopSessionRefresher({
      cloudOrigin: 'https://octy.ink',
      shellOrigin: 'http://127.0.0.1:4789',
      load: () => session(1),
      save: () => undefined,
      retryKey: () => {
        throw new Error('locked')
      },
      fetchImpl: (async (_url: URL, init: RequestInit) => {
        sent = new Headers(init.headers).get('x-adea-refresh-retry-key')
        return Response.json(session(2))
      }) as unknown as typeof fetch,
      now: () => Date.parse('2026-12-19T00:00:00.000Z'),
    })
    expect(await refresher.refresh(session(1))).toMatchObject({ status: 'authenticated' })
    expect(sent).toBeNull()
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

  test('a sign-out while a refresh waits for its answer is not undone', async () => {
    const f = fixture()
    const answer = f.refresher.refresh(session(1))
    f.setStored(null)
    expect(await answer).toEqual({ status: 'offline' })
    expect(f.rotations()).toBe(1)
    expect(f.stored()).toBeNull()
  })

  test('a sign-in saved while a refresh waits for its answer is kept', async () => {
    const f = fixture()
    const answer = f.refresher.refresh(session(1))
    f.setStored(session(9))
    expect(await answer).toEqual({ status: 'authenticated', session: session(9) })
    expect(f.rotations()).toBe(1)
    expect(f.stored()).toEqual(session(9))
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

describe('desktop session refresh over a keyring that writes later', () => {
  /** The real store and port, over a keyring whose writes wait until `release` once `hold` is set. */
  async function slowKeyring(run: (f: Awaited<ReturnType<typeof open>>) => Promise<void>) {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-session-refresh-'))
    try {
      await run(await open(dataDir))
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  }
  async function open(dataDir: string) {
    const values = new Map<string, string>()
    let gate: Promise<void> = Promise.resolve()
    let release: () => void = () => undefined
    let failing = false
    const write = async (change: () => void) => {
      await gate
      if (failing) throw new Error('keyring write failed')
      change()
    }
    const secrets: BunSecretsApi = {
      get: async ({ name }) => values.get(name) ?? null,
      set: ({ name, value }) => write(() => void values.set(name, value)),
      delete: async ({ name }) => {
        await write(() => void values.delete(name))
        return true
      },
    }
    const port = await createSecretsKeychainPort({ secrets, wait: async () => undefined })
    const store = createDesktopAuthStore({ dataDir, port })
    store.saveUserSession(session(1))
    await store.flushed!()
    let answer: () => void = () => undefined
    const answered = new Promise<void>((resolve) => (answer = resolve))
    const saves: DesktopSession[] = []
    const refresher = createDesktopSessionRefresher({
      cloudOrigin: 'https://octy.ink',
      shellOrigin: 'http://127.0.0.1:4789',
      load: () => store.loadUserSession(),
      save: (next) => {
        saves.push(next)
        store.saveUserSession(next)
      },
      flushed: store.flushed,
      fetchImpl: (async () => {
        await answered
        return Response.json(session(2))
      }) as unknown as typeof fetch,
      now: () => Date.parse('2026-12-19T00:00:00.000Z'),
    })
    return {
      store,
      refresher,
      saves,
      answer: () => answer(),
      hold: () => (gate = new Promise<void>((resolve) => (release = resolve))),
      release: () => release(),
      fail: () => (failing = true),
    }
  }
  const turn = () => new Promise<void>((resolve) => setTimeout(resolve, 5))

  test('a sign-out still being written is waited for, and stands', async () => {
    await slowKeyring(async (f) => {
      const result = f.refresher.refresh(session(1))
      f.hold()
      f.store.clearUserSession()
      f.answer()
      await turn()
      f.release()
      expect(await result).toEqual({ status: 'offline' })
      await f.store.flushed!()
      expect(f.saves).toEqual([])
      expect(f.store.loadUserSession()).toBeNull()
    })
  })

  test('a new sign-in still being written is waited for, and kept', async () => {
    await slowKeyring(async (f) => {
      const result = f.refresher.refresh(session(1))
      f.hold()
      f.store.saveUserSession(session(9))
      f.answer()
      await turn()
      f.release()
      expect(await result).toEqual({ status: 'authenticated', session: session(9) })
      await f.store.flushed!()
      expect(f.saves).toEqual([])
      expect(f.store.loadUserSession()).toEqual(session(9))
    })
  })

  test('a keyring that failed is not a sign-out: the refreshed session is still saved', async () => {
    await slowKeyring(async (f) => {
      const result = f.refresher.refresh(session(1))
      f.fail()
      f.store.clearUserSession()
      f.answer()
      expect(await result).toEqual({ status: 'authenticated', session: session(2) })
      expect(f.saves).toEqual([session(2)])
    })
  })
})
