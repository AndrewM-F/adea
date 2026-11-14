// The desktop auth store reuses one Keychain read for a short time, since each read spawns
// `security` on the main thread; its own saves and clears are seen at once.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  createDesktopAuthStore,
  createDesktopSessionLoader,
  createMemoryKeychainPort,
  DESKTOP_AUTH_ACCOUNTS,
  DESKTOP_AUTH_READ_CACHE_MS,
  type DesktopAuthKeychainPort,
} from '../shell/src/desktop-auth-store'

const SESSION = {
  credential: 'k'.repeat(43),
  expiresAt: '2099-01-01T00:00:00.000Z',
  sessionId: '11111111-1111-4111-8111-111111111111',
} as const
const ROTATED = { ...SESSION, credential: 'r'.repeat(43) }

const cleanup: string[] = []
afterEach(() => {
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function counted(seed: Record<string, string> = {}) {
  const base = createMemoryKeychainPort(seed)
  let reads = 0
  let fail = false
  const port: DesktopAuthKeychainPort = {
    get(account) {
      reads += 1
      if (fail) throw new Error('keychain locked')
      return base.get(account)
    },
    set: (account, value) => base.set(account, value),
    delete: (account) => base.delete(account),
  }
  return {
    port,
    base,
    reads: () => reads,
    failing: (value: boolean) => {
      fail = value
    },
  }
}

function store(port: DesktopAuthKeychainPort, now: () => number) {
  const dataDir = mkdtempSync(join(tmpdir(), 'adea-auth-cache-'))
  cleanup.push(dataDir)
  return createDesktopAuthStore({ dataDir, port, now })
}

describe('desktop auth read cache', () => {
  test('repeated session loads within the window read the Keychain once', () => {
    let at = 0
    const keychain = counted({ [DESKTOP_AUTH_ACCOUNTS.userSession]: JSON.stringify(SESSION) })
    const load = createDesktopSessionLoader(store(keychain.port, () => at))
    for (let index = 0; index < 6; index += 1) expect(load()).toEqual(SESSION)
    expect(keychain.reads()).toBe(1)
    // A write from outside the store (another process) is seen once the window passes.
    keychain.base.delete(DESKTOP_AUTH_ACCOUNTS.userSession)
    at += DESKTOP_AUTH_READ_CACHE_MS
    expect(load()).toBeNull()
    expect(keychain.reads()).toBe(2)
    expect(DESKTOP_AUTH_READ_CACHE_MS).toBeLessThanOrEqual(30_000)
  })

  test('a save or clear through the store is seen at once', () => {
    const keychain = counted({ [DESKTOP_AUTH_ACCOUNTS.userSession]: JSON.stringify(SESSION) })
    const auth = store(keychain.port, () => 0)
    expect(auth.loadUserSession()).toEqual(SESSION)
    auth.saveUserSession(ROTATED)
    expect(auth.loadUserSession()).toEqual(ROTATED)
    auth.clearUserSession()
    expect(auth.loadUserSession()).toBeNull()
    // A save or a clear drops the cached read, so each load after one reads the store back.
    expect(keychain.reads()).toBe(3)
  })

  test('a failed read is not kept: the next load asks the Keychain again', () => {
    const keychain = counted({ [DESKTOP_AUTH_ACCOUNTS.userSession]: JSON.stringify(SESSION) })
    const auth = store(keychain.port, () => 0)
    keychain.failing(true)
    expect(() => auth.loadUserSession()).toThrow('keychain locked')
    keychain.failing(false)
    expect(auth.loadUserSession()).toEqual(SESSION)
  })
})
