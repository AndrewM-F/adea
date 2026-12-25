import { describe, expect, test } from 'bun:test'
import { createCipheriv, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  createDesktopAuthorizationAttempt,
  createDesktopAuthorizationManager,
} from '../../../packages/auth/src/desktop'

import {
  createDesktopAuthStore,
  createDesktopSessionLoader,
  createMemoryKeychainPort,
  describeSavedSignIn,
  prepareDesktopAuthStore,
  createSecretsKeychainPort,
  createPlatformKeychainPort,
  createSystemKeychainPort,
  DESKTOP_AUTH_ACCOUNTS,
  DESKTOP_AUTH_SERVICE,
  readSettledCredential,
  type DesktopAuthKeychainPort,
} from '../shell/src/desktop-auth-store'
import { createCommandSurface } from '../shell/src/commands'
import { KeychainAccessError, type BunSecretsApi } from '../shell/src/dev-runtime/vault'

const SESSION_ID = '11111111-1111-4111-8111-111111111111'
const TEMPORARY = `adea_tmp_${'b'.repeat(43)}`

const SESSION = {
  credential: 'a'.repeat(43),
  expiresAt: '2030-01-01T00:00:00.000Z',
  sessionId: SESSION_ID,
} as const

const ATTEMPT = {
  codeChallenge: 'a'.repeat(43),
  codeVerifier: 'b'.repeat(64),
  expiresAt: 1234567890,
  nonce: 'c'.repeat(43),
  redirectUri: 'adea://auth/callback',
  state: 'd'.repeat(43),
  used: false,
} as const

/** Creates a temp data dir with an owner-only device key, runs the body, cleans up. */
function withDataDir(run: (dataDir: string, key: Buffer) => void): void {
  const dataDir = mkdtempSync(join(tmpdir(), 'adea-desktop-auth-store-'))
  try {
    mkdirSync(join(dataDir, 'desktop-state'), { recursive: true, mode: 0o700 })
    const key = randomBytes(32)
    writeFileSync(join(dataDir, 'desktop-state', 'device.key'), key, { mode: 0o600 })
    run(dataDir, key)
  } finally {
    rmSync(dataDir, { force: true, recursive: true })
  }
}

/** Seals a legacy `*.sealed` fixture exactly as the transitional store did. */
function writeLegacy(dataDir: string, name: string, key: Buffer, value: unknown): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const sealed = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()])
  const path = join(dataDir, 'desktop-state', name)
  writeFileSync(path, Buffer.concat([iv, cipher.getAuthTag(), sealed]).toString('base64'), {
    mode: 0o600,
  })
  return path
}

describe('desktop auth store: read and write through the port', () => {
  test('saves and loads each entry through the OS port (no sealed file)', () => {
    withDataDir((dataDir) => {
      const port = createMemoryKeychainPort()
      const store = createDesktopAuthStore({ dataDir, port })

      store.saveUserSession(SESSION)
      store.saveAuthorizationAttempt(ATTEMPT)
      store.saveTemporaryWorkspaceCredential(TEMPORARY)

      expect(store.loadUserSession()).toEqual(SESSION)
      expect(store.loadAuthorizationAttempt()).toEqual(ATTEMPT)
      expect(store.loadTemporaryWorkspaceCredential()).toBe(TEMPORARY)

      expect(port.get(DESKTOP_AUTH_ACCOUNTS.userSession)).toBe(JSON.stringify(SESSION))
      expect(port.get(DESKTOP_AUTH_ACCOUNTS.temporaryWorkspace)).toBe(TEMPORARY)
      expect(existsSync(join(dataDir, 'desktop-state', 'session.sealed'))).toBe(false)
    })
  })

  test('validation on write refuses malformed values and stores nothing', () => {
    withDataDir((dataDir) => {
      const port = createMemoryKeychainPort()
      const store = createDesktopAuthStore({ dataDir, port })

      expect(() => store.saveUserSession({ ...SESSION, sessionId: 'not-a-uuid' })).toThrow()
      expect(() => store.saveAuthorizationAttempt({ ...ATTEMPT, used: true })).toThrow()
      expect(() => store.saveTemporaryWorkspaceCredential('adea_tmp_short')).toThrow()

      expect(port.get(DESKTOP_AUTH_ACCOUNTS.userSession)).toBeUndefined()
      expect(port.get(DESKTOP_AUTH_ACCOUNTS.authorizationAttempt)).toBeUndefined()
      expect(port.get(DESKTOP_AUTH_ACCOUNTS.temporaryWorkspace)).toBeUndefined()
    })
  })

  test('a malformed stored value reads as absent', () => {
    withDataDir((dataDir) => {
      const port = createMemoryKeychainPort({
        [DESKTOP_AUTH_ACCOUNTS.userSession]: '{not json',
        [DESKTOP_AUTH_ACCOUNTS.authorizationAttempt]: JSON.stringify({ ...ATTEMPT, used: true }),
        [DESKTOP_AUTH_ACCOUNTS.temporaryWorkspace]: 'adea_tmp_short',
      })
      const store = createDesktopAuthStore({ dataDir, port })

      expect(store.loadUserSession()).toBeNull()
      expect(store.loadAuthorizationAttempt()).toBeNull()
      expect(store.loadTemporaryWorkspaceCredential()).toBeNull()
    })
  })

  test('authorization manager consumes a decoded keychain attempt once after reload', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-desktop-auth-manager-'))
    try {
      const port = createMemoryKeychainPort()
      const store = createDesktopAuthStore({ dataDir, port })
      const vault = {
        clear: async () => store.clearAuthorizationAttempt(),
        load: async () => store.loadAuthorizationAttempt(),
        save: async (attempt: Parameters<typeof store.saveAuthorizationAttempt>[0]) =>
          store.saveAuthorizationAttempt(attempt),
      }
      const attempt = await createDesktopAuthorizationAttempt({ now: 1_000 })
      const starter = createDesktopAuthorizationManager({
        createAttempt: async () => attempt,
        vault,
      })
      await starter.begin()

      const callback = new URL('adea://auth/callback')
      callback.searchParams.set('code', 'one-time-code')
      callback.searchParams.set('nonce', attempt.nonce)
      callback.searchParams.set('state', attempt.state)
      const resumed = createDesktopAuthorizationManager({ vault })
      await expect(resumed.consume(callback.toString(), 1_001)).resolves.toEqual({
        code: 'one-time-code',
        codeVerifier: attempt.codeVerifier,
        nonce: attempt.nonce,
        redirectUri: 'adea://auth/callback',
      })
      await expect(resumed.consume(callback.toString(), 1_002)).rejects.toThrow(
        'attempt is unavailable'
      )
      expect(port.get(DESKTOP_AUTH_ACCOUNTS.authorizationAttempt)).toBeUndefined()
    } finally {
      rmSync(dataDir, { force: true, recursive: true })
    }
  })
})

describe('desktop auth store: fail-closed store errors', () => {
  test('an unavailable store throws and never falls back to a legacy file', () => {
    withDataDir((dataDir, key) => {
      writeLegacy(dataDir, 'session.sealed', key, SESSION)
      const failing: DesktopAuthKeychainPort = {
        delete: () => {},
        get: () => {
          throw new Error('credential store unavailable (keychain_locked)')
        },
        set: () => {},
      }
      const store = createDesktopAuthStore({ dataDir, port: failing })

      expect(() => store.loadUserSession()).toThrow('credential store unavailable')
      // The legacy file is untouched: no silent fallback answered the read.
      expect(existsSync(join(dataDir, 'desktop-state', 'session.sealed'))).toBe(true)
    })
  })

  test('write failure leaves the legacy file intact', () => {
    withDataDir((dataDir, key) => {
      const path = writeLegacy(dataDir, 'session.sealed', key, SESSION)
      const failing: DesktopAuthKeychainPort = {
        delete: () => {},
        get: () => undefined,
        set: () => {
          throw new Error('credential store unavailable (access_denied)')
        },
      }
      const store = createDesktopAuthStore({ dataDir, port: failing })

      expect(() => store.loadUserSession()).toThrow('credential store unavailable')
      expect(existsSync(path)).toBe(true)
    })
  })
})

describe('desktop auth store: legacy migration', () => {
  test('migrates a valid sealed fixture, verifies read-back, and retires it', () => {
    withDataDir((dataDir, key) => {
      const path = writeLegacy(dataDir, 'session.sealed', key, SESSION)
      const port = createMemoryKeychainPort()
      const store = createDesktopAuthStore({ dataDir, port })

      expect(store.loadUserSession()).toEqual(SESSION)
      expect(port.get(DESKTOP_AUTH_ACCOUNTS.userSession)).toBe(JSON.stringify(SESSION))
      expect(existsSync(path)).toBe(false)
    })
  })

  test('is idempotent across restarts and prefers an existing OS item', () => {
    withDataDir((dataDir, key) => {
      const path = writeLegacy(dataDir, 'auth-attempt.sealed', key, ATTEMPT)
      const port = createMemoryKeychainPort()
      const first = createDesktopAuthStore({ dataDir, port })
      expect(first.loadAuthorizationAttempt()).toEqual(ATTEMPT)
      expect(existsSync(path)).toBe(false)

      // A fresh store over the same port (a restart) reads the OS item.
      const second = createDesktopAuthStore({ dataDir, port })
      expect(second.loadAuthorizationAttempt()).toEqual(ATTEMPT)
      expect(second.loadAuthorizationAttempt()).toEqual(ATTEMPT)

      // An existing OS item wins; the legacy fixture is not consulted.
      writeLegacy(dataDir, 'auth-attempt.sealed', key, { ...ATTEMPT, state: 'e'.repeat(43) })
      expect(second.loadAuthorizationAttempt()).toEqual(ATTEMPT)
    })
  })

  test('an invalid legacy value is treated as absent and left intact', () => {
    withDataDir((dataDir, key) => {
      const path = writeLegacy(dataDir, 'session.sealed', key, { ...SESSION, sessionId: 'bad' })
      const port = createMemoryKeychainPort()
      const store = createDesktopAuthStore({ dataDir, port })

      expect(store.loadUserSession()).toBeNull()
      expect(port.get(DESKTOP_AUTH_ACCOUNTS.userSession)).toBeUndefined()
      expect(existsSync(path)).toBe(true)
    })
  })

  test('an unreadable legacy file is treated as absent and left intact', () => {
    withDataDir((dataDir) => {
      const path = join(dataDir, 'desktop-state', 'session.sealed')
      writeFileSync(path, 'not-a-sealed-payload', { mode: 0o600 })
      const store = createDesktopAuthStore({ dataDir, port: createMemoryKeychainPort() })

      expect(store.loadUserSession()).toBeNull()
      expect(existsSync(path)).toBe(true)
    })
  })

  test('a read-back mismatch fails closed and leaves the legacy file intact', () => {
    withDataDir((dataDir, key) => {
      const path = writeLegacy(dataDir, 'session.sealed', key, SESSION)
      let stored: string | undefined
      const tampering: DesktopAuthKeychainPort = {
        delete: () => {
          stored = undefined
        },
        get: () => stored,
        set: (_account, value) => {
          stored = `${value}-tampered`
        },
      }
      const store = createDesktopAuthStore({ dataDir, port: tampering })

      expect(() => store.loadUserSession()).toThrow('read-back mismatch')
      expect(existsSync(path)).toBe(true)
    })
  })
})

describe('desktop auth store: clear prevents resurrection', () => {
  test('clear removes both the OS item and a legacy file', () => {
    withDataDir((dataDir, key) => {
      const path = writeLegacy(dataDir, 'temporary-workspace.sealed', key, TEMPORARY)
      const port = createMemoryKeychainPort()
      const store = createDesktopAuthStore({ dataDir, port })

      store.clearTemporaryWorkspaceCredential()
      expect(port.get(DESKTOP_AUTH_ACCOUNTS.temporaryWorkspace)).toBeUndefined()
      expect(existsSync(path)).toBe(false)

      // A later read cannot resurrect the cleared value.
      expect(store.loadTemporaryWorkspaceCredential()).toBeNull()
    })
  })

  test('clearing the OS item also retires an unmigrated legacy file', () => {
    withDataDir((dataDir, key) => {
      const osFirst = createMemoryKeychainPort({
        [DESKTOP_AUTH_ACCOUNTS.userSession]: JSON.stringify(SESSION),
      })
      const path = writeLegacy(dataDir, 'session.sealed', key, SESSION)
      const store = createDesktopAuthStore({ dataDir, port: osFirst })

      store.clearUserSession()
      expect(existsSync(path)).toBe(false)
      expect(store.loadUserSession()).toBeNull()
    })
  })
})

describe('desktop auth store: system keychain port (injected runner)', () => {
  test('maps an authoritative item-not-found to absent and reads a stored value', () => {
    const port = createSystemKeychainPort({
      runSecurity: (args) => {
        if (args[0] === 'find-generic-password') {
          if (args.includes('missing'))
            throw new KeychainAccessError('item_not_found', 'absent', 44)
          return Buffer.from('stored-value\n', 'utf8')
        }
        return Buffer.alloc(0)
      },
    })

    expect(port.get('present')).toBe('stored-value')
    expect(port.get('missing')).toBeUndefined()
  })

  test('fails closed for locked, denied, and malformed stores', () => {
    const locked = createSystemKeychainPort({
      runSecurity: () => {
        throw new KeychainAccessError('keychain_locked', 'locked')
      },
    })
    expect(() => locked.get('any')).toThrow('credential store unavailable (keychain_locked)')
    expect(() => locked.set('any', 'value')).toThrow('credential store unavailable')

    const empty = createSystemKeychainPort({ runSecurity: () => Buffer.alloc(0) })
    expect(() => empty.get('any')).toThrow('credential store unavailable (malformed_output)')

    const denied = createSystemKeychainPort({
      runSecurity: () => {
        throw new KeychainAccessError('access_denied', 'denied')
      },
    })
    expect(() => denied.delete('any')).toThrow('credential store unavailable (access_denied)')
  })

  test('targets the canonical service and is idempotent on delete', () => {
    const seen: string[][] = []
    const port = createSystemKeychainPort({
      runSecurity: (args) => {
        seen.push(args)
        if (args[0] === 'delete-generic-password') {
          throw new KeychainAccessError('item_not_found', 'absent', 44)
        }
        return Buffer.alloc(0)
      },
    })

    port.delete('desktop-user-session')
    expect(seen.at(-1)).toEqual([
      'delete-generic-password',
      '-s',
      DESKTOP_AUTH_SERVICE,
      '-a',
      'desktop-user-session',
    ])
  })

  test('a named keychain is the only one used, and never falls back once it is gone', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adea-named-keychain-'))
    try {
      const keychain = join(dir, 'job.keychain-db')
      writeFileSync(keychain, '')
      const seen: string[][] = []
      const port = createSystemKeychainPort({
        keychain,
        runSecurity: (args) => {
          seen.push(args)
          return Buffer.from('value\n', 'utf8')
        },
      })
      port.set('any', 'value')
      port.get('any')
      port.delete('any')
      expect(seen.map((args) => [args[0], args.at(-1)])).toEqual([
        ['add-generic-password', keychain],
        ['find-generic-password', keychain],
        ['delete-generic-password', keychain],
      ])

      // `security` itself would write to the default keychain here.
      rmSync(keychain)
      for (const run of [
        () => port.set('any', 'value'),
        () => port.get('any'),
        () => port.delete('any'),
      ])
        expect(run).toThrow('credential store unavailable (no_writable_keychain)')
      expect(seen).toHaveLength(3)

      expect(() => createSystemKeychainPort({ keychain: 'job.keychain-db' })).toThrow('absolute')
      if (process.platform !== 'darwin')
        expect((await createPlatformKeychainPort({ keychain })).problem).not.toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

/** An in-memory Bun.secrets stand-in that records every call. */
function fakeSecrets(seed: Record<string, string> = {}, fail?: { get?: Error; set?: Error }) {
  const items = new Map<string, string>(Object.entries(seed))
  const calls: string[] = []
  const api: BunSecretsApi = {
    get: async ({ service, name }) => {
      calls.push(`get ${service}/${name}`)
      if (fail?.get) throw fail.get
      return items.get(`${service}/${name}`) ?? null
    },
    set: async ({ service, name, value }) => {
      calls.push(`set ${service}/${name}`)
      if (fail?.set) throw fail.set
      items.set(`${service}/${name}`, value)
    },
    delete: async ({ service, name }) => {
      calls.push(`delete ${service}/${name}`)
      return items.delete(`${service}/${name}`)
    },
  }
  return { api, items, calls }
}

describe('desktop auth store on Linux and Windows: the keyring through Bun.secrets', () => {
  const key = (account: string) => `${DESKTOP_AUTH_SERVICE}/${account}`

  test('reads the saved sign-in at boot and keeps it under the same service and accounts', async () => {
    const { api } = fakeSecrets({
      [key(DESKTOP_AUTH_ACCOUNTS.userSession)]: JSON.stringify(SESSION),
    })
    const port = await createSecretsKeychainPort({ secrets: api })
    expect(port.problem).toBeNull()
    withDataDir((dataDir) => {
      const store = createDesktopAuthStore({ dataDir, port })
      expect(store.loadUserSession()).toEqual(SESSION)
      expect(store.loadAuthorizationAttempt()).toBeNull()
    })
  })

  test('a sign-in attempt and session are written through to the keyring, and sign-out removes them', async () => {
    const { api, items } = fakeSecrets()
    const port = await createSecretsKeychainPort({ secrets: api })
    withDataDir((dataDir) => {
      const store = createDesktopAuthStore({ dataDir, port })
      store.saveAuthorizationAttempt(ATTEMPT)
      store.saveUserSession(SESSION)
      expect(() => store.loadAuthorizationAttempt()).toThrow(/operation pending/)
    })
    await port.flushed()
    expect(items.get(key(DESKTOP_AUTH_ACCOUNTS.userSession))).toBe(JSON.stringify(SESSION))
    expect(items.get(key(DESKTOP_AUTH_ACCOUNTS.authorizationAttempt))).toBe(JSON.stringify(ATTEMPT))

    port.delete(DESKTOP_AUTH_ACCOUNTS.userSession)
    expect(() => port.get(DESKTOP_AUTH_ACCOUNTS.userSession)).toThrow(/operation pending/)
    await port.flushed()
    expect(items.has(key(DESKTOP_AUTH_ACCOUNTS.userSession))).toBe(false)

    // A fresh boot reads back exactly what the keyring kept.
    const next = await createSecretsKeychainPort({ secrets: api })
    expect(next.get(DESKTOP_AUTH_ACCOUNTS.authorizationAttempt)).toBe(JSON.stringify(ATTEMPT))
    expect(next.get(DESKTOP_AUTH_ACCOUNTS.userSession)).toBeUndefined()
  })

  test('a keyring that cannot be read at boot fails closed and names what is missing', async () => {
    const { api } = fakeSecrets(
      {},
      { get: new Error('Could not connect: No such file or directory') }
    )
    const port = await createSecretsKeychainPort({ secrets: api })
    expect(port.problem).toBe('no_session_bus')
    expect(() => port.get(DESKTOP_AUTH_ACCOUNTS.userSession)).toThrow(
      /credential store unavailable/
    )
    expect(() => port.set(DESKTOP_AUTH_ACCOUNTS.userSession, 'x')).toThrow(
      /credential store unavailable/
    )
  })

  test('no Bun.secrets at all fails closed', async () => {
    const port = await createSecretsKeychainPort({ secrets: undefined })
    expect(port.problem).toBe('keyring_unknown')
    expect(() => port.get(DESKTOP_AUTH_ACCOUNTS.userSession)).toThrow(
      /credential store unavailable/
    )
  })

  test('a refused write is reported and cannot be read as durable', async () => {
    const { api } = fakeSecrets(
      {},
      { set: new Error('Cannot create an item in a locked collection') }
    )
    const problems: string[] = []
    const port = await createSecretsKeychainPort({
      secrets: api,
      onWriteFailure: (problem) => problems.push(problem),
    })
    port.set(DESKTOP_AUTH_ACCOUNTS.userSession, 'value')
    await expect(port.flushed()).rejects.toThrow(/credential store unavailable/)
    expect(problems).toEqual(['keyring_locked'])
    expect(() => port.get(DESKTOP_AUTH_ACCOUNTS.userSession)).toThrow(
      /credential store unavailable/
    )
  })

  test('only the declared accounts are read, under the given service', async () => {
    const { api, calls } = fakeSecrets()
    const port = await createSecretsKeychainPort({
      secrets: api,
      service: 'com.adea.usage-limits',
      accounts: ['cursor', 'opencode'],
    })
    expect(calls).toEqual([
      'get com.adea.usage-limits/cursor',
      'get com.adea.usage-limits/opencode',
    ])
    expect(() => port.get('claude')).toThrow(/not declared/)
  })
})

describe('async keyring durability', () => {
  test('failed migration keeps the only legacy session', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-durable-'))
    try {
      mkdirSync(join(dataDir, 'desktop-state'))
      const deviceKey = randomBytes(32)
      writeFileSync(join(dataDir, 'desktop-state', 'device.key'), deviceKey)
      const path = writeLegacy(dataDir, 'session.sealed', deviceKey, SESSION)
      const { api } = fakeSecrets({}, { set: new Error('locked') })
      const port = await createSecretsKeychainPort({ secrets: api })
      const store = createDesktopAuthStore({ dataDir, port })
      expect(() => store.loadUserSession()).toThrow(/operation pending/)
      await expect(port.flushed()).rejects.toThrow(/credential store unavailable/)
      expect(existsSync(path)).toBe(true)
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })
  test('failed deletion is reported and the next boot sees the retained credential', async () => {
    const { api, items } = fakeSecrets({
      [`${DESKTOP_AUTH_SERVICE}/${DESKTOP_AUTH_ACCOUNTS.userSession}`]: JSON.stringify(SESSION),
    })
    const failing = {
      ...api,
      delete: async () => {
        throw new Error('locked')
      },
    }
    const port = await createSecretsKeychainPort({ secrets: failing })
    port.delete(DESKTOP_AUTH_ACCOUNTS.userSession)
    await expect(port.flushed()).rejects.toThrow(/credential store unavailable/)
    expect(items.size).toBe(1)
    const next = await createSecretsKeychainPort({ secrets: api })
    expect(next.get(DESKTOP_AUTH_ACCOUNTS.userSession)).toBe(JSON.stringify(SESSION))
  })

  test('a sign-in behind a locked keyring is never reported cleared', async () => {
    const account = DESKTOP_AUTH_ACCOUNTS.userSession
    const slot = `${DESKTOP_AUTH_SERVICE}/${account}`
    const { api, items } = fakeSecrets({ [slot]: JSON.stringify(SESSION) })
    // As gnome-keyring does it: locked, it reads as empty, deletes nothing and refuses a write.
    let locked = false
    const port = await createSecretsKeychainPort({
      secrets: {
        get: async (item) => (locked ? null : api.get(item)),
        set: async (item) => {
          if (locked) throw new Error('Cannot create an item in a locked collection')
          await api.set(item)
        },
        delete: async (item) => (locked ? false : api.delete!(item)),
      },
    })
    locked = true
    port.delete(account)
    await expect(port.flushed()).rejects.toThrow(/credential store unavailable/)
    expect(items.has(slot)).toBe(true)

    // Removed by another program meanwhile: nothing is left to clear, and nothing extra stays.
    locked = false
    const next = await createSecretsKeychainPort({ secrets: api })
    items.clear()
    next.delete(account)
    await next.flushed()
    expect(next.get(account)).toBeUndefined()
    expect(items.size).toBe(0)
  })
})

test('sign out reports keyring refusal to the renderer', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'adea-delete-command-'))
  try {
    const { api } = fakeSecrets({
      [`${DESKTOP_AUTH_SERVICE}/${DESKTOP_AUTH_ACCOUNTS.userSession}`]: JSON.stringify(SESSION),
    })
    const failing = {
      ...api,
      delete: async () => {
        throw new Error('locked')
      },
    }
    const port = await createSecretsKeychainPort({ secrets: failing })
    const store = createDesktopAuthStore({ dataDir, port })
    const invoke = createCommandSurface(dataDir, { authStore: store })
    const result = await invoke('desktop_user_session_clear')
    expect(result.ok).toBe(false)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('a sign-out the keyring refused still holds at the next start, until the next sign-in', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'adea-signed-out-'))
  try {
    const { api, items } = fakeSecrets({
      [`${DESKTOP_AUTH_SERVICE}/${DESKTOP_AUTH_ACCOUNTS.userSession}`]: JSON.stringify(SESSION),
    })
    const locked = {
      ...api,
      delete: async () => {
        throw new Error('locked')
      },
    }
    const start = async (secrets: BunSecretsApi) => {
      const port = await createSecretsKeychainPort({ secrets })
      return { port, store: createDesktopAuthStore({ dataDir, port }) }
    }
    const first = await start(locked)
    first.store.clearUserSession()
    await expect(first.port.flushed()).rejects.toThrow('credential store unavailable')
    // Locked at the next start too: the session is still in the keyring, and signs nobody in.
    const second = await start(locked)
    expect(second.store.loadUserSession()).toBeNull()
    expect(items.size).toBe(1)
    // Unlocked: the start after removes it.
    const third = await start(api)
    expect(third.store.loadUserSession()).toBeNull()
    await third.port.flushed()
    expect(items.size).toBe(0)
    third.store.saveUserSession(SESSION)
    await third.port.flushed()
    expect(third.store.loadUserSession()).toEqual(SESSION)
    expect((await start(api)).store.loadUserSession()).toEqual(SESSION)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('after a refused write the keyring is used again once it takes one', async () => {
  const { api, items } = fakeSecrets()
  let locked = true
  const port = await createSecretsKeychainPort({
    recoverEveryMs: 5,
    secrets: {
      ...api,
      set: async (entry) => {
        if (locked) throw new Error('locked')
        await api.set(entry)
      },
    },
  })
  const account = DESKTOP_AUTH_ACCOUNTS.userSession
  port.set(account, 'first')
  await expect(port.flushed()).rejects.toThrow('credential store unavailable')
  await Bun.sleep(20)
  expect(() => port.set(account, 'second')).toThrow('credential store unavailable')
  locked = false
  const usable = () => {
    try {
      return port.get(account) === undefined
    } catch {
      return false
    }
  }
  for (let tries = 0; tries < 200 && !usable(); tries += 1) await Bun.sleep(5)
  port.set(account, 'second')
  await port.flushed()
  expect(port.get(account)).toBe('second')
  // The write asked with leaves nothing behind.
  expect([...items.keys()]).toEqual([`${DESKTOP_AUTH_SERVICE}/${account}`])
})

test('migration retains the sealed value when durable read-back disagrees', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'adea-readback-'))
  try {
    mkdirSync(join(dataDir, 'desktop-state'))
    const deviceKey = randomBytes(32)
    writeFileSync(join(dataDir, 'desktop-state', 'device.key'), deviceKey)
    const path = writeLegacy(dataDir, 'session.sealed', deviceKey, SESSION)
    const { api } = fakeSecrets()
    const port = await createSecretsKeychainPort({ secrets: { ...api, set: async () => {} } })
    const store = createDesktopAuthStore({ dataDir, port })
    expect(() => store.loadUserSession()).toThrow(/operation pending/)
    await expect(port.flushed()).rejects.toThrow(/credential store unavailable/)
    expect(existsSync(path)).toBe(true)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('concurrent migration and sign-out cannot resurrect the session', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'adea-race-'))
  try {
    mkdirSync(join(dataDir, 'desktop-state'))
    const deviceKey = randomBytes(32)
    writeFileSync(join(dataDir, 'desktop-state', 'device.key'), deviceKey)
    const path = writeLegacy(dataDir, 'session.sealed', deviceKey, SESSION)
    const { api, items } = fakeSecrets()
    const port = await createSecretsKeychainPort({ secrets: api })
    const store = createDesktopAuthStore({ dataDir, port })
    expect(() => store.loadUserSession()).toThrow(/operation pending/)
    store.clearUserSession()
    await port.flushed()
    expect(existsSync(path)).toBe(false)
    expect(items.size).toBe(0)
    const restarted = await createSecretsKeychainPort({ secrets: api })
    expect(restarted.get(DESKTOP_AUTH_ACCOUNTS.userSession)).toBeUndefined()
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('the real session loader fails closed until legacy migration is verified', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'adea-loader-'))
  try {
    mkdirSync(join(dataDir, 'desktop-state'))
    const deviceKey = randomBytes(32)
    writeFileSync(join(dataDir, 'desktop-state', 'device.key'), deviceKey)
    writeLegacy(dataDir, 'session.sealed', deviceKey, SESSION)
    const { api } = fakeSecrets()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const port = await createSecretsKeychainPort({
      secrets: {
        ...api,
        set: async (args) => {
          await gate
          await api.set(args)
        },
      },
    })
    const load = createDesktopSessionLoader(createDesktopAuthStore({ dataDir, port }))
    expect(() => load()).toThrow(/operation pending/)
    expect(() => load()).toThrow(/operation pending/)
    release()
    await port.flushed()
    expect(load()).toEqual(SESSION)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('failed startup migration leaves legacy session recoverable on restart', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'adea-restart-'))
  try {
    mkdirSync(join(dataDir, 'desktop-state'))
    const deviceKey = randomBytes(32)
    writeFileSync(join(dataDir, 'desktop-state', 'device.key'), deviceKey)
    const path = writeLegacy(dataDir, 'session.sealed', deviceKey, SESSION)
    const { api } = fakeSecrets()
    const failed = await createSecretsKeychainPort({
      secrets: {
        ...api,
        set: async () => {
          throw new Error('locked')
        },
      },
    })
    const first = createDesktopAuthStore({ dataDir, port: failed })
    await prepareDesktopAuthStore(first)
    expect(() => createDesktopSessionLoader(first)()).toThrow(/credential store unavailable/)
    expect(existsSync(path)).toBe(true)
    const next = await createSecretsKeychainPort({ secrets: api })
    const restarted = createDesktopAuthStore({ dataDir, port: next })
    await prepareDesktopAuthStore(restarted)
    expect(createDesktopSessionLoader(restarted)()).toEqual(SESSION)
    expect(existsSync(path)).toBe(false)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('session load waits for durable legacy migration before replying', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'adea-load-command-'))
  try {
    mkdirSync(join(dataDir, 'desktop-state'))
    const deviceKey = randomBytes(32)
    writeFileSync(join(dataDir, 'desktop-state', 'device.key'), deviceKey)
    writeLegacy(dataDir, 'session.sealed', deviceKey, SESSION)
    const { api } = fakeSecrets()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const port = await createSecretsKeychainPort({
      secrets: {
        ...api,
        set: async (args) => {
          await gate
          await api.set(args)
        },
      },
    })
    const invoke = createCommandSurface(dataDir, {
      authStore: createDesktopAuthStore({ dataDir, port }),
    })
    const reply = Promise.resolve(invoke('desktop_user_session_load'))
    release()
    expect(await reply).toEqual({ ok: true, value: SESSION })
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('a failed read-back keeps the legacy session available to the next launch', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'adea-mismatch-restart-'))
  try {
    mkdirSync(join(dataDir, 'desktop-state'))
    const deviceKey = randomBytes(32)
    writeFileSync(join(dataDir, 'desktop-state', 'device.key'), deviceKey)
    const path = writeLegacy(dataDir, 'session.sealed', deviceKey, SESSION)
    const { api } = fakeSecrets()
    const mismatch = await createSecretsKeychainPort({ secrets: { ...api, set: async () => {} } })
    const first = createDesktopAuthStore({ dataDir, port: mismatch })
    await prepareDesktopAuthStore(first)
    expect(() => createDesktopSessionLoader(first)()).toThrow(/credential store unavailable/)
    expect(existsSync(path)).toBe(true)
    const next = await createSecretsKeychainPort({ secrets: api })
    const restarted = createDesktopAuthStore({ dataDir, port: next })
    await prepareDesktopAuthStore(restarted)
    expect(createDesktopSessionLoader(restarted)()).toEqual(SESSION)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

describe('describeSavedSignIn', () => {
  test('says whether a sign-in was found, without the credential', () => {
    expect(describeSavedSignIn(() => ({ credential: 'secret-value' }))).toBe(
      'found a saved sign-in'
    )
    expect(describeSavedSignIn(() => null)).toBe('no saved sign-in')
  })

  test('names a store that could not be read instead of reporting a guest', () => {
    const line = describeSavedSignIn(() => {
      throw new Error('the OS keyring is unavailable (keyring_unknown)')
    })
    expect(line).toBe(
      'the saved sign-in could not be read (the OS keyring is unavailable (keyring_unknown))'
    )
  })
})

test('a queued clear followed by a write persists the newer session', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'adea-clear-write-'))
  try {
    const { api } = fakeSecrets({
      [`${DESKTOP_AUTH_SERVICE}/${DESKTOP_AUTH_ACCOUNTS.userSession}`]: JSON.stringify(SESSION),
    })
    const port = await createSecretsKeychainPort({ secrets: api })
    const store = createDesktopAuthStore({ dataDir, port })
    const newer = { ...SESSION, credential: 'z'.repeat(43) }
    store.clearUserSession()
    store.saveUserSession(newer)
    await port.flushed()
    const next = await createSecretsKeychainPort({ secrets: api })
    expect(createDesktopSessionLoader(createDesktopAuthStore({ dataDir, port: next }))()).toEqual(
      newer
    )
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

describe('a keyring that is busy for a moment', () => {
  const account = DESKTOP_AUTH_ACCOUNTS.userSession
  const saved = { [`${DESKTOP_AUTH_SERVICE}/${account}`]: 'kept' }
  const wait = async () => undefined

  test('a flush also waits for a write queued meanwhile, so the read after it never meets one', async () => {
    const { api } = fakeSecrets()
    const port = await createSecretsKeychainPort({ secrets: api, wait })
    // A refresh saves the session twice in a row: the shell first, then the window.
    port.set(account, 'first')
    const announced = port.flushed().then(() => port.get(account))
    port.set(account, 'second')
    expect(await announced).toBe('second')
  })

  test('a read that still meets a write waits for it, and a failed store is not tried again', async () => {
    const { api } = fakeSecrets()
    const port = await createSecretsKeychainPort({ secrets: api, wait })
    let reads = 0
    const value = await readSettledCredential(port.flushed, () => {
      if (++reads === 1) port.set(account, 'late')
      return port.get(account)
    })
    expect(value).toBe('late')
    expect(reads).toBe(2)

    let failed = 0
    await expect(
      readSettledCredential(port.flushed, () => {
        failed++
        throw new Error('credential store unavailable (locked)')
      })
    ).rejects.toThrow(/unavailable/)
    expect(failed).toBe(1)
  })

  for (const transient of ['throws', 'answers nothing'] as const)
    test(`a read-back that ${transient} once is read again and the write is not repeated`, async () => {
      const { api, calls } = fakeSecrets()
      let busy = false
      const port = await createSecretsKeychainPort({
        wait,
        secrets: {
          ...api,
          set: async (args) => {
            await api.set(args)
            busy = true
          },
          get: async (args) => {
            if (!busy) return api.get(args)
            busy = false
            if (transient === 'throws') throw new Error('timed out')
            return null
          },
        },
      })
      port.set(account, 'value')
      await port.flushed()
      expect(port.get(account)).toBe('value')
      expect(calls.filter((call) => call.startsWith('set'))).toHaveLength(1)
    })

  test('a boot read that fails once finds the saved sign-in', async () => {
    const { api } = fakeSecrets(saved)
    let first = true
    const port = await createSecretsKeychainPort({
      wait,
      secrets: {
        ...api,
        get: async (args) => {
          if (first) {
            first = false
            throw new Error('timed out')
          }
          return api.get(args)
        },
      },
    })
    expect(port.problem).toBeNull()
    expect(port.get(account)).toBe('kept')
  })

  test('a read that never settles fails closed after a bounded number of tries and clears nothing', async () => {
    const { api, items, calls } = fakeSecrets(saved)
    let reads = 0
    const port = await createSecretsKeychainPort({
      wait,
      secrets: {
        ...api,
        get: async () => {
          reads++
          throw new Error('timed out')
        },
      },
    })
    expect(port.problem).toBe('keyring_unknown')
    expect(reads).toBe(4)
    expect(() => port.get(account)).toThrow(/credential store unavailable/)
    expect(calls.filter((call) => call.startsWith('delete'))).toEqual([])
    expect(items.size).toBe(1)
  })
})
