// Desktop-authentication credential storage.
//
// The three vault entries named in `docs/specs/desktop-auth.md` ("Vault
// entries") live in the operating-system credential store under the service
// `com.adea.desktop`:
//
//   desktop-authorization-attempt   the pending PKCE attempt (JSON)
//   desktop-user-session            the opaque desktop session (JSON)
//   temporary-workspace-session     the guest credential (`adea_tmp_…`)
//
// macOS `/usr/bin/security` is the canonical backend there; Linux and Windows
// use Bun.secrets (`createSecretsKeychainPort`). On macOS there is no
// implicit Bun.secrets/security slot switching: the two own different Keychain
// item classes, so mixing them would double-write a secret. The port is
// synchronous and injectable; only the production adapter shells out. An
// unavailable, locked, denied, malformed, or failed store fails closed — a
// file is never a fallback (see `docs/specs/local-content.md` rationale).
//
// The transitional `desktop-state/*.sealed` files (AES-256-GCM under
// `desktop-state/device.key`) are migrated on first read: the legacy value is
// decrypted, validated, written to the OS store, read back for exact equality,
// and only then retired. Any failure leaves the legacy file untouched.
import { createDecipheriv } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

import {
  decodeDesktopAuthorizationAttempt,
  decodeDesktopSession,
  decodeTemporaryWorkspaceCredential,
  encodeDesktopAuthorizationAttempt,
  encodeDesktopSession,
  encodeTemporaryWorkspaceCredential,
  type DesktopAuthorizationAttempt,
  type DesktopSession,
  type DesktopSessionClearReason,
} from '@adea-ai/auth/desktop'

import { ACTIVE_DESKTOP_PROFILE, credentialServiceName } from './desktop-profile'
import { loadDeviceKey } from './device-key'
import { writeFileDurably } from './durable-file'
import { keyringTextSecrets } from './keyring-text'
import {
  classifyKeyringFailure,
  KeychainAccessError,
  securityCommand,
  type BunSecretsApi,
  type KeyringProblem,
  type SecurityCommandRunner,
  type SecurityRun,
} from './dev-runtime/vault'

/**
 * The OS credential-store service shared by all three entries: `com.adea.desktop`,
 * with `.<profile>` under `ADEA_PROFILE` (desktop-profile.ts).
 */
export const DESKTOP_AUTH_SERVICE = credentialServiceName(
  'com.adea.desktop',
  ACTIVE_DESKTOP_PROFILE
)

/** The Keychain user names from the spec's vault-entry table. */
export const DESKTOP_AUTH_ACCOUNTS = {
  authorizationAttempt: 'desktop-authorization-attempt',
  temporaryWorkspace: 'temporary-workspace-session',
  userSession: 'desktop-user-session',
} as const

/**
 * The synchronous credential-store port. `get` returns `undefined` only when
 * the item is authoritatively absent; every other failure throws (fail closed).
 */
export class CredentialStorePendingError extends Error {
  constructor() {
    super('credential store operation pending')
  }
}

/** How often a read that found a write pending is tried again once that write settled. */
const SETTLED_READ_ATTEMPTS = 5

/**
 * Reads the store once nothing is pending. A read that still meets a new write waits for that one
 * too, a bounded number of times; a store that failed throws at once.
 */
export async function readSettledCredential<T>(
  flushed: (() => Promise<void>) | undefined,
  read: () => T
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    await flushed?.()
    try {
      return read()
    } catch (error) {
      if (!(error instanceof CredentialStorePendingError) || attempt >= SETTLED_READ_ATTEMPTS)
        throw error
    }
  }
}

export interface DesktopAuthKeychainPort {
  get(account: string): string | undefined
  set(account: string, value: string): void
  delete(account: string): void
  flushed?(): Promise<void>
  afterDurable?(account: string, expected: string | undefined, retire: () => void): void
  assertAvailable?(): void
}

/** Deterministic in-memory port for tests: same contract, no durability. */
export function createMemoryKeychainPort(
  seed?: Readonly<Record<string, string>>
): DesktopAuthKeychainPort {
  const values = new Map<string, string>(Object.entries(seed ?? {}))
  return {
    delete: (account) => void values.delete(account),
    get: (account) => values.get(account),
    set: (account, value) => void values.set(account, value),
  }
}

function storeFailure(error: KeychainAccessError): Error {
  // Fail closed with a stable, secret-free message; the reason keeps the
  // distinction actionable for diagnostics.
  return new Error(`credential store unavailable (${error.reason})`, { cause: error })
}

/**
 * The production macOS adapter. The platform check happens per call, not at
 * construction, so building the command surface on a non-darwin host is inert
 * and only an auth-store access fails closed. Tests inject `runSecurity`.
 *
 * `keychain` names one keychain file instead of the person's default and search list. It is for
 * a process that has no login keychain, such as a CI job with a keychain of its own; the app
 * never passes it.
 */
export function createSystemKeychainPort(options?: {
  runSecurity?: SecurityCommandRunner
  service?: string
  keychain?: string
}): DesktopAuthKeychainPort {
  const service = options?.service ?? DESKTOP_AUTH_SERVICE
  const keychain = options?.keychain
  if (keychain !== undefined && !isAbsolute(keychain))
    throw new Error('the named keychain must be an absolute path')
  const injected = options?.runSecurity
  const runSecurity = securityCommand(injected)

  const runClassified = (args: string[]): SecurityRun => {
    if (!injected && process.platform !== 'darwin')
      return {
        ok: false,
        reason: 'unavailable_executable',
        message: 'the OS credential store is unavailable on this platform',
      }
    if (keychain === undefined) return runSecurity(args)
    // `security` writes to the default keychain when the named one is gone, so check first.
    if (!existsSync(keychain))
      return {
        ok: false,
        reason: 'no_writable_keychain',
        message: 'the named keychain does not exist',
      }
    return runSecurity([...args, keychain])
  }

  return {
    delete(account) {
      const run = runClassified(['delete-generic-password', '-s', service, '-a', account])
      // Removal is idempotent only for an already-absent item; every other
      // failure must surface rather than silently retain the secret.
      if (!run.ok && run.reason !== 'item_not_found') {
        throw storeFailure(new KeychainAccessError(run.reason, run.message, run.exitCode))
      }
    },
    get(account) {
      const run = runClassified(['find-generic-password', '-s', service, '-a', account, '-w'])
      if (!run.ok) {
        if (run.reason === 'item_not_found') return undefined
        throw storeFailure(new KeychainAccessError(run.reason, run.message, run.exitCode))
      }
      // `security -w` prints the secret followed by a single newline.
      const printed = run.stdout.toString('utf8')
      const value = printed.endsWith('\n') ? printed.slice(0, -1) : printed
      if (value.length === 0) {
        throw storeFailure(
          new KeychainAccessError('malformed_output', 'keychain item returned an empty secret')
        )
      }
      return value
    },
    set(account, value) {
      if (value.length === 0) throw new Error('credential store refuses an empty value')
      const run = runClassified([
        'add-generic-password',
        '-U',
        '-s',
        service,
        '-a',
        account,
        '-w',
        value,
      ])
      if (!run.ok)
        throw storeFailure(new KeychainAccessError(run.reason, run.message, run.exitCode))
    },
  }
}

/** What the Linux and Windows port found when it loaded the keyring at boot. */
export type SecretsKeychainPort = DesktopAuthKeychainPort &
  Readonly<{
    /** Null when the keyring answered; otherwise which piece of it is missing. */
    problem: KeyringProblem | null
    /** Resolves once every write and delete sent so far has reached the keyring. */
    flushed(): Promise<void>
  }>

/** A port whose every call fails closed, naming the missing piece of the keyring. */
function unavailableSecretsPort(problem: KeyringProblem): SecretsKeychainPort {
  const fail = (): never => {
    throw storeFailure(
      new KeychainAccessError(
        'unavailable_executable',
        `the OS keyring is unavailable (${problem})`
      )
    )
  }
  return { delete: fail, get: fail, set: fail, problem, flushed: async () => undefined }
}

/**
 * The waits before an uncertain keyring read is tried again. Only reads are: a value that never
 * reads back still fails closed, and no write or delete is ever repeated.
 */
const KEYRING_READ_RETRY_DELAYS_MS = [50, 200, 500] as const
/** How often a keyring that refused a write is asked whether it takes one again. */
const KEYRING_RECOVERY_MS = 30_000

/**
 * The Linux and Windows adapter: the Secret Service (Linux) or Credential Manager (Windows),
 * reached through Bun.secrets, under the same service and account names as the macOS Keychain.
 *
 * Bun.secrets is asynchronous and the port is synchronous, so the three entries are read once
 * here, at boot, and kept in memory. Writes and deletes reach the keyring in order; reads fail
 * closed while they are pending, and memory reflects only confirmed operations. A keyring that is
 * busy for a moment is read again (`KEYRING_READ_RETRY_DELAYS_MS`); a failure that lasts is
 * reported and makes this port unavailable, rather than exposing an unconfirmed credential as
 * durable, until the keyring takes a write again and its entries are read back
 * (`KEYRING_RECOVERY_MS`).
 */
export async function createSecretsKeychainPort(options: {
  secrets: BunSecretsApi | undefined
  service?: string
  /** The accounts this port may hold, read at boot; the sign-in entries by default. */
  accounts?: readonly string[]
  onWriteFailure?: (problem: KeyringProblem) => void
  /** Waits before a read is tried again; injected in tests. */
  wait?: (ms: number) => Promise<void>
  recoverEveryMs?: number
}): Promise<SecretsKeychainPort> {
  const service = options.service ?? DESKTOP_AUTH_SERVICE
  const { secrets } = options
  const accounts = options.accounts ?? Object.values(DESKTOP_AUTH_ACCOUNTS)
  if (!secrets) return unavailableSecretsPort('keyring_unknown')

  const wait =
    options.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const read = async (
    account: string,
    settled: (value: string | null) => boolean,
    retries: (error: unknown) => boolean
  ): Promise<string | null> => {
    for (const delay of KEYRING_READ_RETRY_DELAYS_MS) {
      try {
        const value = await secrets.get({ service, name: account })
        if (settled(value)) return value
      } catch (error) {
        if (!retries(error)) throw error
      }
      await wait(delay)
    }
    return secrets.get({ service, name: account })
  }
  /** Confirms what the keyring now holds for an entry; a mismatch that lasts throws. */
  const confirm = async (account: string, expected: string | null): Promise<void> => {
    const matches = (value: string | null) => value === expected
    if (!matches(await read(account, matches, () => true)))
      throw new Error('credential store read-back mismatch')
  }

  const values = new Map<string, string>()
  try {
    for (const account of accounts) {
      // A keyring that is missing or locked says so and is not asked again; it cannot heal here.
      const value = await read(
        account,
        () => true,
        (error) => classifyKeyringFailure(error) === 'keyring_unknown'
      )
      if (value !== null && value.length > 0) values.set(account, value)
    }
  } catch (error) {
    return unavailableSecretsPort(classifyKeyringFailure(error))
  }

  let pending: Promise<void> = Promise.resolve()
  let failure: Error | undefined
  let pendingCount = 0
  const assertAvailable = (): void => {
    if (failure) throw failure
  }
  /** A locked Linux keyring reads as empty and refuses writes: throws while it does. */
  const takesWrites = async (account: string): Promise<void> => {
    if (!secrets.delete) throw new Error('keyring delete is unavailable')
    const check = { service, name: `${account}.unlock-check` }
    await secrets.set({ ...check, value: 'unlocked' })
    await secrets.delete(check)
  }
  /** Opens the port again once the keyring works, from what the keyring holds by then. */
  const recover = async (): Promise<void> => {
    try {
      await takesWrites(accounts[0]!)
      const held = new Map<string, string>()
      for (const account of accounts) {
        const value = await secrets.get({ service, name: account })
        if (value) held.set(account, value)
      }
      values.clear()
      for (const [account, value] of held) values.set(account, value)
      failure = undefined
    } catch {
      recoverLater()
    }
  }
  const recoverLater = () =>
    void setTimeout(
      () => void pending.then(recover),
      options.recoverEveryMs ?? KEYRING_RECOVERY_MS
    ).unref?.()
  const persist = (write: () => Promise<unknown>): void => {
    assertAvailable()
    pendingCount++
    pending = pending.then(async () => {
      try {
        if (failure) return
        try {
          await write()
        } catch (error) {
          failure = storeFailure(
            new KeychainAccessError('unavailable_executable', 'keyring operation failed')
          )
          options.onWriteFailure?.(classifyKeyringFailure(error))
          recoverLater()
        }
      } finally {
        pendingCount--
      }
    })
  }

  return {
    problem: null,
    flushed: async () => {
      // A write queued while this waited is waited for too: a refresh saves the session twice in a
      // row, and a read between the two would find an operation pending.
      let settled: Promise<void>
      do {
        settled = pending
        await settled
      } while (settled !== pending)
      assertAvailable()
    },
    assertAvailable,
    afterDurable(account, expected, retire) {
      persist(async () => {
        await confirm(account, expected ?? null)
        retire()
      })
    },
    get(account) {
      assertAvailable()
      if (pendingCount) throw new CredentialStorePendingError()
      if (!accounts.includes(account)) throw new Error('credential store account is not declared')
      return values.get(account)
    },
    set(account, value) {
      assertAvailable()
      if (!accounts.includes(account)) throw new Error('credential store account is not declared')
      if (value.length === 0) throw new Error('credential store refuses an empty value')
      persist(async () => {
        await secrets.set({ service, name: account, value })
        await confirm(account, value)
        values.set(account, value)
      })
    },
    delete(account) {
      assertAvailable()
      if (!accounts.includes(account)) throw new Error('credential store account is not declared')
      // Bun.secrets without delete (an older runtime) cannot remove; overwrite is refused for an
      // empty value, so the stale item is left and reported.
      persist(async () => {
        if (!secrets.delete) throw new Error('keyring delete is unavailable')
        // An entry stored earlier that is not there any more may only be behind a lock.
        if (values.has(account) && (await secrets.get({ service, name: account })) === null)
          await takesWrites(account)
        await secrets.delete({ service, name: account })
        await confirm(account, null)
        values.delete(account)
      })
    },
  }
}

/**
 * The port for this platform: the macOS Keychain through `security`, or the Secret Service /
 * Credential Manager through Bun.secrets everywhere else.
 */
export async function createPlatformKeychainPort(options?: {
  service?: string
  /** macOS only: see `createSystemKeychainPort`. Elsewhere a port that names one is unavailable. */
  keychain?: string
  accounts?: readonly string[]
  onWriteFailure?: (problem: KeyringProblem) => void
  /**
   * What the vault's start found (Linux and Windows). A locked keyring answers "absent" for what it
   * holds, so nothing is read from it: an entry taken for missing would be written over later.
   */
  keyringProblem?: KeyringProblem | null
}): Promise<DesktopAuthKeychainPort & Readonly<{ problem: KeyringProblem | null }>> {
  if (process.platform === 'darwin') {
    return Object.assign(
      createSystemKeychainPort({
        ...(options?.service ? { service: options.service } : {}),
        ...(options?.keychain === undefined ? {} : { keychain: options.keychain }),
      }),
      { problem: null }
    )
  }
  if (options?.keychain !== undefined) return unavailableSecretsPort('keyring_unknown')
  if (options?.keyringProblem === 'keyring_locked') return unavailableSecretsPort('keyring_locked')
  const runtime = (globalThis as typeof globalThis & { Bun?: { secrets?: BunSecretsApi } }).Bun
  const secrets = runtime?.secrets
  return createSecretsKeychainPort({
    secrets: secrets && process.platform === 'linux' ? keyringTextSecrets(secrets) : secrets,
    ...(options?.service ? { service: options.service } : {}),
    ...(options?.accounts ? { accounts: options.accounts } : {}),
    ...(options?.onWriteFailure ? { onWriteFailure: options.onWriteFailure } : {}),
  })
}

/** Parses a JSON legacy plaintext without throwing. */
function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}

/**
 * Per-entry codec: `decodeStored`/`decodeLegacy` return `null` for a malformed
 * value (treated as absent) and `encode` refuses a malformed value on write.
 */
type EntryCodec<T> = Readonly<{
  decodeStored(stored: string): T | null
  decodeLegacy(plaintext: string): T | null
  encode(value: unknown): string
}>

type Entry<T> = Readonly<{
  account: string
  codec: EntryCodec<T>
  legacyFile: string
}>

const AUTHORIZATION_ATTEMPT_CODEC: EntryCodec<DesktopAuthorizationAttempt> = {
  decodeStored: (stored) => decodeDesktopAuthorizationAttempt(parseJson(stored)),
  decodeLegacy: (plaintext) => decodeDesktopAuthorizationAttempt(parseJson(plaintext)),
  encode: encodeDesktopAuthorizationAttempt,
}

const USER_SESSION_CODEC: EntryCodec<DesktopSession> = {
  decodeStored: (stored) => decodeDesktopSession(parseJson(stored)),
  decodeLegacy: (plaintext) => decodeDesktopSession(parseJson(plaintext)),
  encode: encodeDesktopSession,
}

const TEMPORARY_WORKSPACE_CODEC: EntryCodec<string> = {
  decodeStored: (stored) => decodeTemporaryWorkspaceCredential(stored),
  decodeLegacy: (plaintext) => decodeTemporaryWorkspaceCredential(parseJson(plaintext)),
  encode: encodeTemporaryWorkspaceCredential,
}

export type DesktopAuthStore = Readonly<{
  flushed?(): Promise<void>
  clearAuthorizationAttempt(): void
  clearTemporaryWorkspaceCredential(): void
  /** `reason` is for the log only (desktop-session-writes.ts); the store ignores it. */
  clearUserSession(reason?: DesktopSessionClearReason): void
  loadAuthorizationAttempt(): DesktopAuthorizationAttempt | null
  loadTemporaryWorkspaceCredential(): string | null
  loadUserSession(): DesktopSession | null
  saveAuthorizationAttempt(value: unknown): void
  saveTemporaryWorkspaceCredential(value: unknown): void
  saveUserSession(value: unknown): void
}>

/**
 * How long a read of one entry is reused. Each read is a synchronous `security` spawn on the main
 * thread, and the Pi device reconcile alone reads the session several times a round. This store is
 * the only writer in the process (every save and clear drops the cached read, so the next load
 * reads the store back), so the bound only matters for a write from outside it, which is seen
 * within this time.
 */
export const DESKTOP_AUTH_READ_CACHE_MS = 30_000

export function createDesktopAuthStore(options: {
  dataDir: string
  port: DesktopAuthKeychainPort
  /** How long a read is reused; 0 reads the store every time. */
  cacheMs?: number
  now?: () => number
}): DesktopAuthStore {
  const stateDir = join(options.dataDir, 'desktop-state')
  const { port } = options
  const cacheMs = port.afterDurable ? 0 : (options.cacheMs ?? DESKTOP_AUTH_READ_CACHE_MS)
  const now = options.now ?? Date.now

  function legacyPath(entry: Entry<unknown>): string {
    return join(stateDir, entry.legacyFile)
  }

  /** Decrypts one legacy sealed file (AES-256-GCM, 12-byte iv + 16-byte tag + body). */
  function openLegacy(path: string): string {
    // The legacy file stores base64 text, exactly as `commands.ts` wrote it.
    const raw = Buffer.from(readFileSync(path, 'utf8'), 'base64')
    const decipher = createDecipheriv(
      'aes-256-gcm',
      loadDeviceKey(join(stateDir, 'device.key')),
      raw.subarray(0, 12),
      { authTagLength: 16 }
    )
    decipher.setAuthTag(raw.subarray(12, 28))
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8')
  }

  /**
   * Migrates one legacy entry when the OS item is authoritatively absent. The
   * legacy file is retired only after a verified, exact read-back. An
   * unreadable or invalid legacy value is treated as absent and left intact;
   * a store failure propagates (fail closed).
   */
  function retireAfterWrite(
    account: string,
    expected: string | undefined,
    path: string,
    verify: boolean
  ): void {
    const retire = () => rmSync(path, { force: true })
    if (port.afterDurable) port.afterDurable(account, expected, retire)
    else {
      // Only a migration reads its write back: a save or clear on a synchronous port has already
      // reached the store, and an extra read per save would defeat the read cache.
      if (verify && expected !== undefined && port.get(account) !== expected)
        throw new Error('credential store read-back mismatch')
      retire()
    }
  }

  function migrate<T>(entry: Entry<T>): T | null {
    const path = legacyPath(entry as Entry<unknown>)
    if (!existsSync(path)) return null
    let plaintext: string
    try {
      plaintext = openLegacy(path)
    } catch {
      return null
    }
    const decoded = entry.codec.decodeLegacy(plaintext)
    if (decoded === null) return null
    const serialized = entry.codec.encode(decoded)
    port.set(entry.account, serialized)
    retireAfterWrite(entry.account, serialized, path, true)
    if (port.afterDurable) throw new CredentialStorePendingError()
    return decoded
  }

  // A sign-out the credential store refused (a locked keyring, say) is kept here, so the entry it
  // still holds never signs the person back in. It names nothing and holds no credential.
  const signedOutPath = join(stateDir, 'signed-out')
  let clearedAgain = false
  /** The session saved since, until the store has it and the mark goes. */
  let savedSince: string | undefined
  /** Whether the person signed out and the store could not forget it; asks it once more per run. */
  function signedOut(account: string): boolean {
    if (!existsSync(signedOutPath)) return false
    if (savedSince !== undefined) return port.get(account) !== savedSince
    if (!clearedAgain) {
      clearedAgain = true
      try {
        port.delete(account)
        retireAfterWrite(account, undefined, signedOutPath, false)
      } catch {
        // Still refused: the mark stays, and the next start asks again.
      }
    }
    return true
  }
  const signOut = () => {
    try {
      mkdirSync(stateDir, { recursive: true, mode: 0o700 })
      writeFileDurably(signedOutPath, '', { mode: 0o600 })
    } catch {
      // Without room for the mark the store alone decides, as before.
    }
    clearedAgain = true
    savedSince = undefined
    userSession.clear()
    retireAfterWrite(DESKTOP_AUTH_ACCOUNTS.userSession, undefined, signedOutPath, false)
  }

  function createEntry<T>(entry: Entry<T>) {
    // The raw stored value from the last read or write, and when; a failed read is never kept.
    let cached: Readonly<{ stored: string | undefined; at: number }> | undefined
    const read = (): string | undefined => {
      port.assertAvailable?.()
      const at = now()
      if (cached && at - cached.at < cacheMs) return cached.stored
      cached = undefined
      const stored = port.get(entry.account)
      if (cacheMs > 0) cached = { stored, at }
      return stored
    }
    return {
      clear(): void {
        cached = undefined
        port.delete(entry.account)
        // Clear the legacy file too, so an unmigrated value cannot resurrect.
        retireAfterWrite(entry.account, undefined, legacyPath(entry as Entry<unknown>), false)
      },
      load(): T | null {
        const stored = read()
        if (stored !== undefined) return entry.codec.decodeStored(stored)
        const migrated = migrate(entry)
        if (migrated !== null) cached = undefined
        return migrated
      },
      save(value: unknown): void {
        // Validation on write: a malformed value is refused, never stored.
        const serialized = entry.codec.encode(value)
        cached = undefined
        port.set(entry.account, serialized)
        // A migrated/legacy value must not resurrect after a fresh save.
        retireAfterWrite(entry.account, serialized, legacyPath(entry as Entry<unknown>), false)
      },
    }
  }

  const authorizationAttempt = createEntry<DesktopAuthorizationAttempt>({
    account: DESKTOP_AUTH_ACCOUNTS.authorizationAttempt,
    codec: AUTHORIZATION_ATTEMPT_CODEC,
    legacyFile: 'auth-attempt.sealed',
  })
  const userSession = createEntry<DesktopSession>({
    account: DESKTOP_AUTH_ACCOUNTS.userSession,
    codec: USER_SESSION_CODEC,
    legacyFile: 'session.sealed',
  })
  const temporaryWorkspace = createEntry<string>({
    account: DESKTOP_AUTH_ACCOUNTS.temporaryWorkspace,
    codec: TEMPORARY_WORKSPACE_CODEC,
    legacyFile: 'temporary-workspace.sealed',
  })

  return Object.freeze({
    ...(port.flushed ? { flushed: () => port.flushed!() } : {}),
    clearAuthorizationAttempt: () => authorizationAttempt.clear(),
    clearTemporaryWorkspaceCredential: () => temporaryWorkspace.clear(),
    clearUserSession: signOut,
    loadAuthorizationAttempt: () => authorizationAttempt.load(),
    loadTemporaryWorkspaceCredential: () => temporaryWorkspace.load(),
    loadUserSession: () =>
      signedOut(DESKTOP_AUTH_ACCOUNTS.userSession) ? null : userSession.load(),
    saveAuthorizationAttempt: (value) => authorizationAttempt.save(value),
    saveTemporaryWorkspaceCredential: (value) => temporaryWorkspace.save(value),
    saveUserSession: (value) => {
      userSession.save(value)
      if (!existsSync(signedOutPath)) return
      savedSince = USER_SESSION_CODEC.encode(value)
      retireAfterWrite(DESKTOP_AUTH_ACCOUNTS.userSession, savedSince, signedOutPath, false)
    },
  })
}

/**
 * One shell-log line about the saved sign-in at boot, without any credential: whether a session
 * was found, none was, or the store could not be read. A Windows sign-in that came back as a
 * guest workspace after a relaunch left nothing in the log to tell these apart.
 */
export function describeSavedSignIn(load: () => unknown): string {
  try {
    return load() ? 'found a saved sign-in' : 'no saved sign-in'
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'unknown error'
    return `the saved sign-in could not be read (${reason.slice(0, 120)})`
  }
}

/** Finish pending legacy-session migration before starting synchronous identity consumers. */
export async function prepareDesktopAuthStore(store: DesktopAuthStore): Promise<void> {
  if (!store.flushed) return
  try {
    store.loadUserSession()
  } catch (error) {
    if (error instanceof CredentialStorePendingError) {
      try {
        await store.flushed()
      } catch {
        /* The port remains fail-closed. */
      }
    }
  }
}

/**
 * The one session loader every desktop identity consumer shares (the Pi
 * device manager, the loopback provider-key and decision routes, and the
 * identity authority's eligibility re-check). It reads the canonical
 * Keychain entry through `store`, so it sees exactly the session the client
 * saved. An absent session is `null` (local mode); a Keychain failure throws
 * and the caller fails closed.
 */
export function createDesktopSessionLoader(store: Pick<DesktopAuthStore, 'loadUserSession'>) {
  return (): DesktopSession | null => store.loadUserSession()
}
