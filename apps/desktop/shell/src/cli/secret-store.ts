// The `adea` CLI's secret store: where this machine keeps its Pi device seed, its relay pins and
// its signed-in session. It is the same `VaultKeyStore` contract the desktop shell's Pi device
// uses, so the CLI runs the desktop's own pi-device code unchanged.
//
// Two stores exist, and the operator picks one; the CLI never moves from one to the other on its
// own (docs/specs/adea-cli.md, "Secret storage"):
//
// - `keychain`: the OS credential store. macOS uses the desktop's `security` adapter. Linux uses
//   the Secret Service through `secret-tool` (libsecret), which a desktop session normally runs
//   and a headless server normally does not.
// - `file`: one owner-only file per secret under `<data dir>/secrets`, for hosts with no
//   credential store. The directory must be 0700 and each file 0600, owned by this user and not a
//   symlink; anything else is refused rather than read or repaired. Windows has no mode bits, so
//   there the directory gets an owner-only access list when it is made, and the directory and each
//   file must grant nobody but this user, SYSTEM and Administrators (windows-owner-acl.ts).
//
// When the chosen store cannot answer, the command stops and names the other choice.
import { createHash, randomBytes } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  type Stats,
} from 'node:fs'
import { join } from 'node:path'

import { withChangeLock } from '../change-lock'
import { createSystemVaultKeyStore, type VaultKeyStore } from '../dev-runtime/vault'
import { writeFileDurably } from '../durable-file'
import { OwnerOnlyAclError, windowsOwnerAcl, type WindowsOwnerAcl } from '../windows-owner-acl'

const CLI_SECRET_STORES = ['keychain', 'file'] as const
export type CliSecretStoreKind = (typeof CLI_SECRET_STORES)[number]

/** A secret store the operator chose that cannot be used. The message is fixed and secret-free. */
export class CliSecretStoreError extends Error {
  constructor(
    readonly code: 'unavailable' | 'unsafe_permissions' | 'corrupt',
    message: string
  ) {
    super(message)
  }
}

export function parseSecretStoreKind(value: string | undefined): CliSecretStoreKind | undefined {
  if (value === undefined || value === '') return undefined
  if ((CLI_SECRET_STORES as readonly string[]).includes(value)) return value as CliSecretStoreKind
  throw new CliSecretStoreError(
    'unavailable',
    `unknown secret store "${value}" (choose ${CLI_SECRET_STORES.join(' or ')})`
  )
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/

function ownerUid(): number | undefined {
  return typeof process.getuid === 'function' ? process.getuid() : undefined
}

/** How the file store checks who else can reach its files: POSIX modes, or Windows access lists. */
export type FileSecretStoreOptions = Readonly<{
  platform?: NodeJS.Platform
  /** The Windows access-list checker; the process-wide one unless a test passes its own. */
  acl?: WindowsOwnerAcl
}>

function unsafe(path: string, kind: 'directory' | 'file', mode: number, windows: boolean): never {
  throw new CliSecretStoreError(
    'unsafe_permissions',
    windows
      ? `${path} must be a ${kind} only this user can open (no grant to other users); fix it or remove it`
      : `${path} must be a ${kind} owned by this user with mode ${mode.toString(8)}; fix it or remove it`
  )
}

/** An access-list refusal, as the store's own error. */
function aclChecked(check: () => void): void {
  try {
    check()
  } catch (error) {
    if (error instanceof OwnerOnlyAclError)
      throw new CliSecretStoreError('unsafe_permissions', error.message)
    throw error
  }
}

/** `O_NOFOLLOW` where the platform has it (not Windows, which checks the path, then the file). */
const NO_FOLLOW: number = constants.O_NOFOLLOW ?? 0
const NON_BLOCK: number = process.platform === 'win32' ? 0 : (constants.O_NONBLOCK ?? 0)

/**
 * The owner-only file store. Each secret is one file named by a digest of its slot, holding the
 * value in base64, written atomically (temp file, fsync, rename) with mode 0600.
 */
export function createFileSecretStore(
  directory: string,
  options: FileSecretStoreOptions = {}
): VaultKeyStore {
  const windows = (options.platform ?? process.platform) === 'win32'
  const acl = () => options.acl ?? windowsOwnerAcl()

  /** Refuses a path that is a symlink, another user's, or open to group or others. */
  const assertOwnerOnly = (
    path: string,
    kind: 'directory' | 'file',
    mode: number,
    stat: Stats = lstatSync(path)
  ): void => {
    const shapeOk = kind === 'directory' ? stat.isDirectory() : stat.isFile()
    const uid = ownerUid()
    if (
      !shapeOk ||
      stat.isSymbolicLink() ||
      (uid !== undefined && stat.uid !== uid) ||
      (!windows && (stat.mode & 0o777) !== mode)
    )
      unsafe(path, kind, mode, windows)
    // Windows reports no POSIX bits worth checking; the access list is the boundary there.
    if (windows) aclChecked(() => acl().assert(path, kind))
  }

  const slotPath = (service: string, account: string) =>
    join(
      directory,
      `${createHash('sha256').update(`${service}\u0000${account}`).digest('hex')}.secret`
    )
  const ensureDirectory = () => {
    const created = mkdirSync(directory, { recursive: true, mode: 0o700 }) !== undefined
    // A folder this store makes is owner-only from the start; one that exists is only checked.
    if (created && windows) aclChecked(() => acl().restrict(directory, 'directory'))
    assertOwnerOnly(directory, 'directory', 0o700)
  }
  const set = (service: string, account: string, key: Buffer) => {
    ensureDirectory()
    const path = slotPath(service, account)
    // A temporary file is flushed and renamed in, and removed if the rename fails.
    writeFileDurably(path, `${Buffer.from(key).toString('base64')}\n`, { mode: 0o600 })
    assertOwnerOnly(path, 'file', 0o600)
  }
  return {
    get(service, account) {
      try {
        lstatSync(directory)
      } catch (error) {
        // Only a missing directory holds no secret. One that cannot be read must not look empty:
        // a new device seed would then replace the one everything here is sealed under.
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
        throw error
      }
      assertOwnerOnly(directory, 'directory', 0o700)
      const path = slotPath(service, account)
      // The file is opened without following a link and checked through the open descriptor,
      // so a link swapped in after a check is never read. Without O_NOFOLLOW (Windows) the path
      // is checked first, and the opened file must be the very file that was checked.
      let fd: number
      let checked: Stats | undefined
      try {
        if (NO_FOLLOW === 0) {
          checked = lstatSync(path)
          assertOwnerOnly(path, 'file', 0o600, checked)
        }
        // Non-blocking, so a FIFO planted in place of the file cannot hang the read.
        fd = openSync(path, constants.O_RDONLY | NO_FOLLOW | NON_BLOCK)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'ENOENT') return undefined
        if (code === 'ELOOP' || code === 'EMLINK') unsafe(path, 'file', 0o600, windows)
        throw error
      }
      let encoded: string
      try {
        const opened = fstatSync(fd)
        if (checked) {
          if (!opened.isFile() || opened.dev !== checked.dev || opened.ino !== checked.ino)
            unsafe(path, 'file', 0o600, windows)
        } else assertOwnerOnly(path, 'file', 0o600, opened)
        encoded = readFileSync(fd, 'utf8').trim()
      } finally {
        closeSync(fd)
      }
      if (!BASE64.test(encoded) || encoded.length % 4 !== 0)
        throw new CliSecretStoreError('corrupt', `${path} is not a secret ADEA Server wrote`)
      return Buffer.from(encoded, 'base64')
    },
    set,
    create(service, account, key) {
      ensureDirectory()
      const path = slotPath(service, account)
      const complete = `${path}.${randomBytes(6).toString('hex')}.new`
      try {
        writeFileDurably(complete, `${Buffer.from(key).toString('base64')}\n`, { mode: 0o600 })
        linkSync(complete, path)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'EEXIST') return
        // A filesystem without hard links cannot tell; it writes as before.
        if (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'ENOSYS') throw error
      } finally {
        rmSync(complete, { force: true })
      }
      // The same value again, so the new name is flushed as every other write is.
      set(service, account, key)
    },
    delete(service, account) {
      ensureDirectory()
      rmSync(slotPath(service, account), { force: true })
    },
  }
}

/** One `secret-tool` run: its exit status and output. */
export type SecretToolRun = Readonly<{
  status: number | null
  stdout: string
  stderr: string
  missing?: boolean
}>
export type SecretToolRunner = (args: string[], input?: string) => SecretToolRun

function runSecretTool(args: string[], input?: string): SecretToolRun {
  try {
    const result = Bun.spawnSync(['secret-tool', ...args], {
      stdin: input === undefined ? 'ignore' : Buffer.from(input),
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 10_000,
    })
    return {
      status: result.exitCode,
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
    }
  } catch {
    return { status: null, stdout: '', stderr: '', missing: true }
  }
}

const SECRET_TOOL_UNAVAILABLE =
  'the Secret Service (secret-tool) is unavailable on this host; choose --secret-store file to keep secrets in an owner-only file'

const SECRET_TOOL_LOCKED =
  'the Secret Service keyring is locked; unlock it and run the command again'

const secretToolAttributes = (service: string, account: string) => [
  'service',
  service,
  'account',
  account,
]

function failSecretTool(): never {
  throw new CliSecretStoreError('unavailable', SECRET_TOOL_UNAVAILABLE)
}

/**
 * The Linux Secret Service through `secret-tool`. A lookup that exits 1 with nothing on stderr, of
 * a secret a search does not list either, is the only "absent" answer; every other failure, including a missing binary or no D-Bus session,
 * fails closed.
 */
export function createSecretToolStore(run: SecretToolRunner = runSecretTool): VaultKeyStore {
  return {
    get(service, account) {
      const result = run(['lookup', ...secretToolAttributes(service, account)])
      if (result.missing) return failSecretTool()
      if (result.status === 1 && result.stdout === '' && result.stderr.trim() === '') {
        // A locked keyring whose prompt was closed answers the same way for a secret it holds;
        // a search still lists it. Read as absent, a new device seed would replace it.
        const listed = run(['search', ...secretToolAttributes(service, account)])
        if (listed.missing || listed.status === null || listed.stdout.trim() !== '')
          throw new CliSecretStoreError('unavailable', SECRET_TOOL_LOCKED)
        return undefined
      }
      if (result.status !== 0) return failSecretTool()
      const encoded = result.stdout.trim()
      if (!BASE64.test(encoded) || encoded.length === 0 || encoded.length % 4 !== 0)
        throw new CliSecretStoreError('corrupt', 'the Secret Service returned a malformed secret')
      return Buffer.from(encoded, 'base64')
    },
    set(service, account, key) {
      const result = run(
        ['store', `--label=Adea ${service}`, ...secretToolAttributes(service, account)],
        Buffer.from(key).toString('base64')
      )
      if (result.missing || result.status !== 0) failSecretTool()
    },
    delete(service, account) {
      const result = run(['clear', ...secretToolAttributes(service, account)])
      if (result.missing || result.status !== 0) failSecretTool()
    },
  }
}

const KEYCHAIN_UNAVAILABLE =
  'the OS credential store is unavailable on this host; choose --secret-store file to keep secrets in an owner-only file'

/** A store that has answered once: probing proves it can be reached before any command relies on it. */
function probed(store: VaultKeyStore, message: string): VaultKeyStore {
  try {
    store.get('com.adea.cli', 'probe')
  } catch (error) {
    if (error instanceof CliSecretStoreError) throw error
    throw new CliSecretStoreError('unavailable', message)
  }
  return store
}

/**
 * How long one secret read is reused. A keychain read spawns `security` or `secret-tool` and
 * blocks for tens of milliseconds (up to the 10 s timeout when the store is slow), and a running
 * serve reads the session several times a round. The store this wraps is the only writer in the
 * process, so a set or delete drops the cached read at once; a write by another `adea` process
 * (a logout while serve runs, say) is seen within this time.
 */
export const CLI_SECRET_READ_CACHE_MS = 30_000

const slotKey = (service: string, account: string) => `${service}\u0000${account}`
// Callers may scrub what they are handed; the kept copy is never handed out.
const copySecret = (value: Buffer | undefined) =>
  value === undefined ? undefined : Buffer.from(value)

/** Reuses each slot's last read for `ttlMs`; a write or delete drops it, and a failure is not kept. */
export function cachedSecretStore(
  store: VaultKeyStore,
  options: Readonly<{ ttlMs?: number; now?: () => number }> = {}
): VaultKeyStore {
  const ttlMs = options.ttlMs ?? CLI_SECRET_READ_CACHE_MS
  const now = options.now ?? Date.now
  const reads = new Map<string, Readonly<{ value: Buffer | undefined; at: number }>>()
  const cached: VaultKeyStore = {
    get(service, account) {
      const key = slotKey(service, account)
      const at = now()
      const kept = reads.get(key)
      if (kept && at - kept.at < ttlMs) return copySecret(kept.value)
      reads.delete(key)
      const value = store.get(service, account)
      reads.set(key, { value: copySecret(value), at })
      return value
    },
    set(service, account, value) {
      reads.delete(slotKey(service, account))
      store.set(service, account, value)
    },
    ...(store.create
      ? {
          create(service: string, account: string, value: Buffer) {
            reads.delete(slotKey(service, account))
            store.create!(service, account, value)
          },
        }
      : {}),
    delete(service, account) {
      reads.delete(slotKey(service, account))
      store.delete(service, account)
    },
  }
  uncachedStores.set(cached, store)
  return cached
}

const uncachedStores = new WeakMap<VaultKeyStore, VaultKeyStore>()

/** The store behind a cached one, for the read that decides whether another process changed it. */
export function uncachedSecretStore(store: VaultKeyStore): VaultKeyStore {
  return uncachedStores.get(store) ?? store
}

/** Opens the store the operator chose, or stops with the reason and the other choice. */
export function openCliSecretStore(
  input: Readonly<{
    kind: CliSecretStoreKind
    dataDir: string
    platform?: NodeJS.Platform
    secretTool?: SecretToolRunner
    macKeychain?: () => VaultKeyStore
  }>
): VaultKeyStore {
  return cachedSecretStore(openUncachedCliSecretStore(input))
}

/** How long a first write waits for another process's, whose keychain may be asking its person. */
const FIRST_WRITE_LOCK = { waitMs: 30_000, staleMs: 60_000 } as const

/** Adds `create` to an OS credential store, which has none of its own: one process at a time. */
function withFirstWrite(store: VaultKeyStore, dataDir: string): VaultKeyStore {
  return {
    ...store,
    create: (service, account, key) =>
      withChangeLock(
        join(dataDir, 'cli', 'secret-store.lock'),
        (alone) => {
          if (!alone)
            throw new CliSecretStoreError(
              'unavailable',
              'another adea command is using the credential store; try again in a moment'
            )
          if (store.get(service, account) === undefined) store.set(service, account, key)
        },
        FIRST_WRITE_LOCK
      ),
  }
}

function openUncachedCliSecretStore(
  input: Parameters<typeof openCliSecretStore>[0]
): VaultKeyStore {
  if (input.kind === 'file') return createFileSecretStore(join(input.dataDir, 'secrets'))
  const platform = input.platform ?? process.platform
  if (platform === 'darwin') {
    let store: VaultKeyStore
    try {
      store = (input.macKeychain ?? createSystemVaultKeyStore)()
    } catch {
      throw new CliSecretStoreError('unavailable', KEYCHAIN_UNAVAILABLE)
    }
    return withFirstWrite(probed(store, KEYCHAIN_UNAVAILABLE), input.dataDir)
  }
  if (platform === 'linux')
    return withFirstWrite(
      probed(createSecretToolStore(input.secretTool), KEYCHAIN_UNAVAILABLE),
      input.dataDir
    )
  throw new CliSecretStoreError('unavailable', KEYCHAIN_UNAVAILABLE)
}
