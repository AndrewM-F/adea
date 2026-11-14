// The `adea` CLI's own files under its data directory: the operator's choices (secret store and
// workspace), what `adea serve` is doing right now, and the relay sessions waiting on this
// machine's approval. None of them holds a secret; secrets live in the secret store.
//
// Every file is owner-only JSON, written atomically.
import { randomBytes } from 'node:crypto'
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, normalize, resolve, sep } from 'node:path'

import type { CliSecretStoreKind } from './secret-store'
import type { CliUpdateChannel } from './update'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/**
 * Where the CLI keeps its state. `ADEA_DATA_DIR` wins; otherwise the platform's per-user data
 * location, kept apart from the desktop app's so the two never share a Pi host directory.
 */
export function cliDataDir(
  environment: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir()
): string {
  if (environment.ADEA_DATA_DIR) return environment.ADEA_DATA_DIR
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'Adea CLI')
  if (platform === 'win32')
    return join(environment.LOCALAPPDATA ?? join(home, 'AppData', 'Local'), 'Adea CLI')
  return join(environment.XDG_DATA_HOME || join(home, '.local', 'share'), 'adea-cli')
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return undefined
  }
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = `${path}.${randomBytes(6).toString('hex')}.tmp`
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
  renameSync(temporary, path)
}

export type CliConfig = Readonly<{
  /** The secret store the operator chose; absent until a command chose one. */
  secretStore?: CliSecretStoreKind
  /** The Adea workspace this machine serves, once `adea workspace use` verified membership. */
  workspaceId?: string
  /** The release channel `adea update` follows, once the operator chose one with --channel. */
  updateChannel?: CliUpdateChannel
  /**
   * The folder this machine keeps in encrypted sync with the workspace's other machines, once
   * `adea sync use <dir>` chose one. An absolute path; absent means no synced folder.
   */
  syncFolder?: string
}>

function cliConfigPath(dataDir: string): string {
  return join(dataDir, 'cli', 'config.json')
}

export function readCliConfig(dataDir: string): CliConfig {
  const value = readJson(cliConfigPath(dataDir)) as Record<string, unknown> | undefined
  const config: {
    secretStore?: CliSecretStoreKind
    workspaceId?: string
    updateChannel?: CliUpdateChannel
    syncFolder?: string
  } = {}
  if (value?.secretStore === 'keychain' || value?.secretStore === 'file')
    config.secretStore = value.secretStore
  if (typeof value?.workspaceId === 'string' && UUID.test(value.workspaceId))
    config.workspaceId = value.workspaceId
  if (value?.updateChannel === 'stable' || value?.updateChannel === 'daily')
    config.updateChannel = value.updateChannel
  if (typeof value?.syncFolder === 'string' && isCliSyncFolder(value.syncFolder))
    config.syncFolder = value.syncFolder
  return config
}

/** A synced folder is an absolute, normalized path that is not the filesystem root. */
export function isCliSyncFolder(path: string): boolean {
  return isAbsolute(path) && normalize(path) === path && dirname(path) !== path
}

/**
 * Where a path really is: its nearest existing ancestor resolved through every link, with the
 * part that does not exist yet appended. Two paths that alias one folder canonicalize the same.
 */
function canonicalCliPath(path: string): string {
  let existing = resolve(path)
  const missing: string[] = []
  for (;;) {
    try {
      lstatSync(existing)
      break
    } catch {
      const parent = dirname(existing)
      if (parent === existing) break
      missing.unshift(basename(existing))
      existing = parent
    }
  }
  // A dangling link exists for lstat but not for realpath; it is then a path we cannot vouch for.
  return join(realpathSync.native(existing), ...missing)
}

function overlaps(left: string, right: string): boolean {
  return left === right || left.startsWith(`${right}${sep}`) || right.startsWith(`${left}${sep}`)
}

/**
 * Why a folder cannot be synced, or undefined when it can. The data directory holds keys and
 * sessions, so the folder may neither hold it nor sit inside it, compared both as written and
 * through every link (a symlink, or a symlinked ancestor, aliasing the data directory or `/`).
 * Throws when the folder cannot be resolved (for example a dangling link).
 */
export function cliSyncFolderConflict(
  folder: string,
  dataDir: string
): 'root' | 'data_dir' | undefined {
  const real = canonicalCliPath(folder)
  if (dirname(real) === real) return 'root'
  if (overlaps(resolve(folder), resolve(dataDir))) return 'data_dir'
  if (overlaps(real, canonicalCliPath(dataDir))) return 'data_dir'
  return undefined
}

export function writeCliConfig(dataDir: string, config: CliConfig): void {
  writeJson(cliConfigPath(dataDir), config)
}

/** What a running `adea serve` last reported, for `adea status`. */
export type CliServeStatus = Readonly<{
  pid: number
  status: string
  workspaceId: string | null
  hostPort: number
  /**
   * The Control Plane workspace of the Pi host serve runs on `hostPort` (its pairing's
   * `controlPlaneWorkspaceId`), which names its store; null before a host started.
   */
  hostWorkspaceId?: string | null
  startedAt: string
  updatedAt: string
}>

function cliStatusPath(dataDir: string): string {
  return join(dataDir, 'cli', 'serve-status.json')
}

export function readServeStatus(dataDir: string): CliServeStatus | undefined {
  const value = readJson(cliStatusPath(dataDir)) as Partial<CliServeStatus> | undefined
  if (
    !value ||
    typeof value.pid !== 'number' ||
    typeof value.status !== 'string' ||
    typeof value.hostPort !== 'number' ||
    typeof value.startedAt !== 'string' ||
    typeof value.updatedAt !== 'string'
  )
    return undefined
  return {
    pid: value.pid,
    status: value.status,
    workspaceId: typeof value.workspaceId === 'string' ? value.workspaceId : null,
    hostPort: value.hostPort,
    hostWorkspaceId: typeof value.hostWorkspaceId === 'string' ? value.hostWorkspaceId : null,
    startedAt: value.startedAt,
    updatedAt: value.updatedAt,
  }
}

export function writeServeStatus(dataDir: string, status: CliServeStatus): void {
  writeJson(cliStatusPath(dataDir), status)
}

/** Whether a process id is alive on this machine. */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** One relay session waiting for this machine's operator. */
type PendingRelaySession = Readonly<{
  label: string
  sessionFingerprint: string
  deviceFingerprint: string
  requestedAt: string
}>

type ApprovalsFile = {
  pending: PendingRelaySession[]
  decisions: Record<string, 'approve' | 'deny'>
}

function relayApprovalsPath(dataDir: string): string {
  return join(dataDir, 'cli', 'relay-approvals.json')
}

export function readRelayApprovals(dataDir: string): ApprovalsFile {
  const value = readJson(relayApprovalsPath(dataDir)) as Partial<ApprovalsFile> | undefined
  const pending = Array.isArray(value?.pending)
    ? value.pending.filter(
        (entry): entry is PendingRelaySession =>
          typeof entry?.label === 'string' &&
          typeof entry.sessionFingerprint === 'string' &&
          typeof entry.deviceFingerprint === 'string' &&
          typeof entry.requestedAt === 'string'
      )
    : []
  const decisions: Record<string, 'approve' | 'deny'> = {}
  if (value?.decisions && typeof value.decisions === 'object')
    for (const [code, decision] of Object.entries(value.decisions))
      if (
        (decision === 'approve' || decision === 'deny') &&
        pending.some((p) => p.sessionFingerprint === code)
      )
        decisions[code] = decision
  return { pending, decisions }
}

export function writeRelayApprovals(dataDir: string, file: ApprovalsFile): void {
  writeJson(relayApprovalsPath(dataDir), file)
}

/**
 * Records the operator's decision for one waiting session. Only a session that is waiting right
 * now can be decided, by its exact code; a code typed ahead of the request decides nothing.
 */
export function decideRelaySession(
  dataDir: string,
  sessionFingerprint: string,
  decision: 'approve' | 'deny'
): boolean {
  const file = readRelayApprovals(dataDir)
  if (!file.pending.some((entry) => entry.sessionFingerprint === sessionFingerprint)) return false
  file.decisions[sessionFingerprint] = decision
  writeRelayApprovals(dataDir, file)
  return true
}

/** One key the primary device's keyring lets send to this workspace, as `adea sessions` lists it. */
export type ApprovedRelaySession = Readonly<{
  /** The code the operator compared when approving it; `adea sessions revoke` takes it. */
  fingerprint: string
  kind: 'device' | 'session'
  access: 'commands' | 'content'
  approvedAt: string
  revokedAt?: string
}>

function relaySessionsPath(dataDir: string): string {
  return join(dataDir, 'cli', 'relay-sessions.json')
}

function relayRevocationsPath(dataDir: string): string {
  return join(dataDir, 'cli', 'relay-revocations.json')
}

/**
 * The approved sessions and machines a running `adea serve` last read from this primary device's
 * signed keyring. Only serve writes it; it is a listing, never what grants or revokes anything.
 */
export function readApprovedRelaySessions(dataDir: string): ApprovedRelaySession[] {
  const value = readJson(relaySessionsPath(dataDir)) as { sessions?: unknown } | undefined
  if (!Array.isArray(value?.sessions)) return []
  return value.sessions.flatMap((entry: Partial<ApprovedRelaySession> | null) =>
    typeof entry?.fingerprint === 'string' &&
    (entry.kind === 'device' || entry.kind === 'session') &&
    (entry.access === 'commands' || entry.access === 'content') &&
    typeof entry.approvedAt === 'string'
      ? [
          {
            fingerprint: entry.fingerprint,
            kind: entry.kind,
            access: entry.access,
            approvedAt: entry.approvedAt,
            ...(typeof entry.revokedAt === 'string' ? { revokedAt: entry.revokedAt } : {}),
          },
        ]
      : []
  )
}

export function writeApprovedRelaySessions(
  dataDir: string,
  sessions: readonly ApprovedRelaySession[]
): void {
  writeJson(relaySessionsPath(dataDir), { sessions })
}

/**
 * The codes the operator asked to revoke. Only `adea sessions revoke` writes it; serve revokes each
 * one that is still approved in the keyring, so a request is never lost to a concurrent write.
 */
export function readRelayRevocations(dataDir: string): string[] {
  const value = readJson(relayRevocationsPath(dataDir)) as { revoke?: unknown } | undefined
  return Array.isArray(value?.revoke)
    ? value.revoke.filter((code): code is string => typeof code === 'string')
    : []
}

/**
 * Asks serve to revoke one approved session or machine, by the code `adea sessions` lists. A code
 * that is not approved right now asks nothing. Requests already revoked are dropped as it writes.
 */
export function requestRelayRevocation(dataDir: string, fingerprint: string): boolean {
  const sessions = readApprovedRelaySessions(dataDir)
  if (!sessions.some((entry) => entry.fingerprint === fingerprint && !entry.revokedAt)) return false
  const open = new Set(
    sessions.filter((entry) => !entry.revokedAt).map((entry) => entry.fingerprint)
  )
  const revoke = [...new Set([...readRelayRevocations(dataDir), fingerprint])].filter((code) =>
    open.has(code)
  )
  writeJson(relayRevocationsPath(dataDir), { revoke })
  return true
}
