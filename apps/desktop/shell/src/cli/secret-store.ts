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
//   symlink; anything else is refused rather than read or repaired.
//
// When the chosen store cannot answer, the command stops and names the other choice.
import { createHash, randomBytes } from 'node:crypto'
import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs'
import { join } from 'node:path'

import { createSystemVaultKeyStore, type VaultKeyStore } from '../dev-runtime/vault'

export const CLI_SECRET_STORES = ['keychain', 'file'] as const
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

/** Refuses a path that is a symlink, another user's, or open to group or others. */
function assertOwnerOnly(path: string, kind: 'directory' | 'file', mode: number): void {
  const stat = lstatSync(path)
  const shapeOk = kind === 'directory' ? stat.isDirectory() : stat.isFile()
  const uid = ownerUid()
  if (
    !shapeOk ||
    stat.isSymbolicLink() ||
    (uid !== undefined && stat.uid !== uid) ||
    // Windows reports no POSIX bits worth checking; its per-user profile ACL is the boundary.
    (process.platform !== 'win32' && (stat.mode & 0o777) !== mode)
  ) {
    throw new CliSecretStoreError(
      'unsafe_permissions',
      `${path} must be a ${kind} owned by this user with mode ${mode.toString(8)}; fix it or remove it`
    )
  }
}

/**
 * The owner-only file store. Each secret is one file named by a digest of its slot, holding the
 * value in base64, written atomically (temp file, fsync, rename) with mode 0600.
 */
export function createFileSecretStore(directory: string): VaultKeyStore {
  const slotPath = (service: string, account: string) =>
    join(
      directory,
      `${createHash('sha256').update(`${service}\u0000${account}`).digest('hex')}.secret`
    )
  const ensureDirectory = () => {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    assertOwnerOnly(directory, 'directory', 0o700)
  }
  return {
    get(service, account) {
      try {
        lstatSync(directory)
      } catch {
        return undefined
      }
      assertOwnerOnly(directory, 'directory', 0o700)
      const path = slotPath(service, account)
      try {
        lstatSync(path)
      } catch {
        return undefined
      }
      assertOwnerOnly(path, 'file', 0o600)
      const encoded = readFileSync(path, 'utf8').trim()
      if (!BASE64.test(encoded) || encoded.length % 4 !== 0)
        throw new CliSecretStoreError('corrupt', `${path} is not a secret this CLI wrote`)
      return Buffer.from(encoded, 'base64')
    },
    set(service, account, key) {
      ensureDirectory()
      const path = slotPath(service, account)
      const temporary = `${path}.${randomBytes(6).toString('hex')}.tmp`
      const fd = openSync(temporary, 'wx', 0o600)
      try {
        writeSync(fd, `${Buffer.from(key).toString('base64')}\n`)
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      renameSync(temporary, path)
      assertOwnerOnly(path, 'file', 0o600)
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
 * The Linux Secret Service through `secret-tool`. A lookup that exits 1 with nothing on stderr is
 * the only "absent" answer; every other failure, including a missing binary or no D-Bus session,
 * fails closed.
 */
export function createSecretToolStore(run: SecretToolRunner = runSecretTool): VaultKeyStore {
  return {
    get(service, account) {
      const result = run(['lookup', ...secretToolAttributes(service, account)])
      if (result.missing) return failSecretTool()
      if (result.status === 1 && result.stdout === '' && result.stderr.trim() === '')
        return undefined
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
  if (input.kind === 'file') return createFileSecretStore(join(input.dataDir, 'secrets'))
  const platform = input.platform ?? process.platform
  if (platform === 'darwin') {
    let store: VaultKeyStore
    try {
      store = (input.macKeychain ?? createSystemVaultKeyStore)()
    } catch {
      throw new CliSecretStoreError('unavailable', KEYCHAIN_UNAVAILABLE)
    }
    return probed(store, KEYCHAIN_UNAVAILABLE)
  }
  if (platform === 'linux')
    return probed(createSecretToolStore(input.secretTool), KEYCHAIN_UNAVAILABLE)
  throw new CliSecretStoreError('unavailable', KEYCHAIN_UNAVAILABLE)
}
