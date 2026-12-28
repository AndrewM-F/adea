// The `adea` CLI's own files under its data directory: the operator's choices (secret store and
// workspace), what `adea serve` is doing right now, and the relay sessions waiting on this
// machine's approval. None of them holds a secret; secrets live in the secret store.
//
// Every file is owner-only JSON, written atomically.
import { randomBytes } from 'node:crypto'
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, posix, win32 } from 'node:path'

import { writeFileDurably } from '../durable-file'
import { processAlive } from '../process-alive'
import type { PiDeviceRelayAdmission } from '../pi-device'
import type { PiSyncKind } from '../pi-device/sync/surface'
import type { CliSecretStoreKind } from './secret-store'
import type { CliUpdateChannel } from './update'

export { processAlive }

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
  // Paths in the target platform's own form, whichever platform computes them.
  if (platform === 'win32')
    return win32.join(environment.LOCALAPPDATA ?? win32.join(home, 'AppData', 'Local'), 'Adea CLI')
  if (platform === 'darwin') return posix.join(home, 'Library', 'Application Support', 'Adea CLI')
  return posix.join(environment.XDG_DATA_HOME || posix.join(home, '.local', 'share'), 'adea-cli')
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return undefined
  }
}

function writeJson(path: string, value: unknown): void {
  writeFileDurably(path, `${JSON.stringify(value, null, 2)}\n`)
}

/**
 * What a headless machine can sync, of the desktop app's kinds: its Octy chats and its artifacts.
 * It keeps no coding agent history of its own.
 */
export const CLI_SYNC_KINDS = ['chats', 'artifacts'] as const satisfies readonly PiSyncKind[]
export type CliSyncKind = (typeof CLI_SYNC_KINDS)[number]

export type CliConfig = Readonly<{
  /** The secret store the operator chose; absent until a command chose one. */
  secretStore?: CliSecretStoreKind
  /** The Adea workspace this machine serves, once `adea workspace use` verified membership. */
  workspaceId?: string
  /** The release channel `adea update` follows, once the operator chose one with --channel. */
  updateChannel?: CliUpdateChannel
  /** What `adea sync on` turned on for encrypted cloud sync. Absent means nothing. */
  sync?: readonly CliSyncKind[]
  /** `adea roam model use`: the model new Pi Roam chats start with, as `<provider>/<model>`. */
  roamModel?: string
}>

/** Where serve keeps the models that Roam offers here, for `adea roam model list`. */
export const roamModelsPath = (serveDataDir: string): string =>
  join(serveDataDir, 'cli', 'roam-models.json')

function cliConfigPath(dataDir: string): string {
  return join(dataDir, 'cli', 'config.json')
}

/**
 * The choices as stored. Only a missing file holds none: taking a damaged or unreadable one for
 * "none" would open another secret store, make this machine a new identity there, and write over
 * every other choice.
 */
function storedCliConfig(dataDir: string): Record<string, unknown> {
  const path = cliConfigPath(dataDir)
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return {}
    throw new Error(`cannot read ${path} (${code ?? 'error'})`, { cause: error })
  }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    value = undefined
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error(
      `${path} is damaged. Move it away and choose again: adea workspace use, and --secret-store file if this machine keeps its keys in files.`
    )
  return value as Record<string, unknown>
}

/** The operator's choices. Throws when the file is there but cannot be used. */
export function readCliConfig(dataDir: string): CliConfig {
  return parseCliConfig(storedCliConfig(dataDir))
}

function parseCliConfig(value: Record<string, unknown>): CliConfig {
  const config: {
    secretStore?: CliSecretStoreKind
    workspaceId?: string
    updateChannel?: CliUpdateChannel
    sync?: readonly CliSyncKind[]
    roamModel?: string
  } = {}
  if (value.secretStore === 'keychain' || value.secretStore === 'file')
    config.secretStore = value.secretStore
  if (typeof value.workspaceId === 'string' && UUID.test(value.workspaceId))
    config.workspaceId = value.workspaceId
  if (value.updateChannel === 'stable' || value.updateChannel === 'daily')
    config.updateChannel = value.updateChannel
  // The dev channel is retired; a machine that chose it follows daily, the nearest channel that moves.
  else if (value.updateChannel === 'dev') config.updateChannel = 'daily'
  // `syncFolder`, the one folder earlier versions synced, is left as it is and no longer read.
  if (Array.isArray(value.sync)) {
    const sync = CLI_SYNC_KINDS.filter((kind) => (value.sync as unknown[]).includes(kind))
    if (sync.length > 0) config.sync = sync
  }
  if (typeof value.roamModel === 'string' && isRoamModelName(value.roamModel))
    config.roamModel = value.roamModel
  return config
}

/** `<provider>/<model>`; a model's own name may hold more slashes. */
export const isRoamModelName = (name: string): boolean =>
  /^[a-z][a-z0-9.-]{0,127}\/[\x21-\x7e]{1,256}$/.test(name)

/** Stores the choices, keeping any that this version does not know. */
export function writeCliConfig(dataDir: string, config: CliConfig): void {
  const stored = storedCliConfig(dataDir)
  for (const known of Object.keys(parseCliConfig(stored))) delete stored[known]
  writeJson(cliConfigPath(dataDir), { ...stored, ...config })
}

/** What a running `adea serve` last reported, for `adea status`. */
export type CliServeStatus = Readonly<{
  pid: number
  status: string
  relayAdmission?: PiDeviceRelayAdmission
  workspaceId: string | null
  hostPort: number
  /** For `host_not_ready`: the code the Pi host named for not starting, when it named one. */
  reason?: string
  /** The `host:port` routes `adea serve --listen` accepts direct pairing on; absent without it. */
  listening?: readonly string[]
  devRuntime?: 'headless'
  /** How Pi Roam stands (`ready`, or `failed (offline)`); absent while it is off. */
  roam?: string
  /** Identifies this Windows serve when a local service command requests a clean stop. */
  stopRequestId?: string
  /** The release this serve runs, which `adea update` keeps; absent from older releases' serves. */
  version?: string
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
    ...(value.relayAdmission === 'local' ||
    value.relayAdmission === 'paired' ||
    value.relayAdmission === 'update_required' ||
    value.relayAdmission === 'revoked'
      ? { relayAdmission: value.relayAdmission }
      : {}),
    workspaceId: typeof value.workspaceId === 'string' ? value.workspaceId : null,
    hostPort: value.hostPort,
    ...(typeof value.reason === 'string' ? { reason: value.reason } : {}),
    ...(Array.isArray(value.listening) &&
    value.listening.every((route: unknown) => typeof route === 'string')
      ? { listening: value.listening }
      : {}),
    ...(value.devRuntime === 'headless' ? { devRuntime: value.devRuntime } : {}),
    ...(typeof value.roam === 'string' ? { roam: value.roam } : {}),
    ...(typeof value.stopRequestId === 'string' && UUID.test(value.stopRequestId)
      ? { stopRequestId: value.stopRequestId }
      : {}),
    ...(typeof value.version === 'string' ? { version: value.version } : {}),
    startedAt: value.startedAt,
    updatedAt: value.updatedAt,
  }
}

export function writeServeStatus(dataDir: string, status: CliServeStatus): void {
  writeJson(cliStatusPath(dataDir), status)
}

function serveStopPath(dataDir: string): string {
  return join(dataDir, 'cli', 'serve-stop.json')
}

export function requestServeStop(dataDir: string, stopRequestId: string): void {
  writeJson(serveStopPath(dataDir), stopRequestId)
}

export function isServeStopRequested(dataDir: string, stopRequestId: string): boolean {
  return readJson(serveStopPath(dataDir)) === stopRequestId
}

/** How long a serve lock may go untouched before another serve may take it (serve touches it every 30 s). */
export const SERVE_LOCK_STALE_MS = 2 * 60_000

export type ServeLock = Readonly<{
  /** Marks the lock as still held; serve calls it on each round. */
  touch(): void
  release(): void
}>

function serveLockPath(dataDir: string): string {
  return join(dataDir, 'cli', 'serve.lock')
}

function lockHolder(path: string, now: number, staleMs: number): number | undefined {
  try {
    const pid = Number(readFileSync(path, 'utf8').trim())
    // A lock nobody touched for a while is a crashed serve whose pid may since belong to another
    // process; a live pid alone is not proof.
    if (now - statSync(path).mtimeMs > staleMs) return undefined
    return Number.isInteger(pid) && pid > 0 && pid !== process.pid && processAlive(pid)
      ? pid
      : undefined
  } catch {
    return undefined
  }
}

/**
 * Takes this data directory's serve lock, or names the live serve that holds it. Created with
 * O_EXCL, so of two serves starting together only one gets it; a stale lock (a dead pid, or one
 * not touched for SERVE_LOCK_STALE_MS) is replaced, and the replacement is read back so two
 * serves replacing one stale lock cannot both win.
 */
export function acquireServeLock(
  dataDir: string,
  now: () => number = Date.now
): ServeLock | Readonly<{ heldBy: number }> {
  return acquireProcessLock(serveLockPath(dataDir), SERVE_LOCK_STALE_MS, now)
}

/** The lock file behind `acquireServeLock`, for any path: one live process holds it at a time. */
export function acquireProcessLock(
  path: string,
  staleMs: number,
  now: () => number = Date.now
): ServeLock | Readonly<{ heldBy: number }> {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const mine = `${process.pid}\n`
  try {
    const fd = openSync(path, 'wx', 0o600)
    try {
      writeSync(fd, mine)
    } finally {
      closeSync(fd)
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    const holder = lockHolder(path, now(), staleMs)
    if (holder !== undefined) return { heldBy: holder }
    const temporary = `${path}.${randomBytes(6).toString('hex')}.tmp`
    writeFileSync(temporary, mine, { mode: 0o600, flag: 'wx' })
    renameSync(temporary, path)
    let owner: string | undefined
    try {
      owner = readFileSync(path, 'utf8')
    } catch {
      owner = undefined
    }
    if (owner !== mine) {
      const other = Number(owner?.trim())
      return { heldBy: Number.isInteger(other) ? other : 0 }
    }
  }
  let released = false
  return {
    touch() {
      if (released) return
      try {
        const at = new Date(now())
        utimesSync(path, at, at)
      } catch {
        /* removed under us: the next serve may start, as after a crash */
      }
    },
    release() {
      if (released) return
      released = true
      try {
        if (readFileSync(path, 'utf8') === mine) rmSync(path, { force: true })
      } catch {
        /* already gone */
      }
    },
  }
}

/**
 * The `adea serve` running on this data directory right now, by two records only it keeps: the
 * serve lock it holds and touches every 30 seconds (fresh within SERVE_LOCK_STALE_MS) and the status
 * it writes, which must name the same process id and not say it stopped. A pid alone could have
 * been recycled by another process since; a lock nobody touched, or a status naming another pid,
 * is not this serve.
 */
export function liveServeProcess(
  dataDir: string,
  now: () => number = Date.now,
  alive: (pid: number) => boolean = processAlive
): Readonly<Pick<CliServeStatus, 'pid' | 'hostPort' | 'stopRequestId' | 'roam'>> | undefined {
  const path = serveLockPath(dataDir)
  let pid: number
  try {
    if (now() - statSync(path).mtimeMs > SERVE_LOCK_STALE_MS) return undefined
    pid = Number(readFileSync(path, 'utf8').trim())
  } catch {
    return undefined
  }
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid || !alive(pid)) return undefined
  const status = readServeStatus(dataDir)
  if (!status || status.pid !== pid || status.status === 'stopped') return undefined
  return {
    pid,
    hostPort: status.hostPort,
    ...(status.stopRequestId ? { stopRequestId: status.stopRequestId } : {}),
    ...(status.roam ? { roam: status.roam } : {}),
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

// Each file has one writer, so neither side's read-modify-write can drop the other's change: serve
// writes the waiting requests (relay-approvals.json), the operator's `adea sessions approve|deny`
// writes the decisions (relay-decisions.json). A decision names the request it answers by its
// requestedAt, so it never decides a later request from the same session.
function relayApprovalsPath(dataDir: string): string {
  return join(dataDir, 'cli', 'relay-approvals.json')
}

function relayDecisionsPath(dataDir: string): string {
  return join(dataDir, 'cli', 'relay-decisions.json')
}

type RecordedDecision = Readonly<{ decision: 'approve' | 'deny'; requestedAt: string }>

function readRecordedDecisions(dataDir: string): Record<string, RecordedDecision> {
  const value = readJson(relayDecisionsPath(dataDir)) as { decisions?: unknown } | undefined
  const recorded: Record<string, RecordedDecision> = {}
  if (value?.decisions && typeof value.decisions === 'object')
    for (const [code, entry] of Object.entries(value.decisions as Record<string, unknown>)) {
      const candidate = entry as Partial<RecordedDecision> | null
      if (
        (candidate?.decision === 'approve' || candidate?.decision === 'deny') &&
        typeof candidate.requestedAt === 'string'
      )
        recorded[code] = { decision: candidate.decision, requestedAt: candidate.requestedAt }
    }
  return recorded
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
  const recorded = readRecordedDecisions(dataDir)
  for (const entry of pending) {
    const decided = recorded[entry.sessionFingerprint]
    if (decided?.requestedAt === entry.requestedAt)
      decisions[entry.sessionFingerprint] = decided.decision
  }
  return { pending, decisions }
}

/** Serve's write: the waiting requests. The decisions are the operator's file and stay as they are. */
export function writeRelayApprovals(dataDir: string, file: ApprovalsFile): void {
  writeJson(relayApprovalsPath(dataDir), { pending: file.pending })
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
  const { pending } = readRelayApprovals(dataDir)
  const request = pending.find((entry) => entry.sessionFingerprint === sessionFingerprint)
  if (!request) return false
  // Decisions for requests no longer waiting are dropped as the file is written.
  const waiting = new Map(pending.map((entry) => [entry.sessionFingerprint, entry.requestedAt]))
  const decisions = Object.fromEntries(
    Object.entries(readRecordedDecisions(dataDir)).filter(
      ([code, entry]) => waiting.get(code) === entry.requestedAt
    )
  )
  decisions[sessionFingerprint] = { decision, requestedAt: request.requestedAt }
  writeJson(relayDecisionsPath(dataDir), { decisions })
  return true
}

/** One key the primary device's keyring lets send to this workspace, as `adea sessions` lists it. */
export type ApprovedRelaySession = Readonly<{
  /** The code the operator compared when approving it; `adea sessions revoke` takes it. */
  fingerprint: string
  kind: 'device' | 'session'
  access: 'commands' | 'own' | 'content'
  approvedAt: string
  revokedAt?: string
}>

function relaySessionsPath(dataDir: string, route: 'account' | 'direct'): string {
  return join(dataDir, 'cli', route === 'direct' ? 'direct-sessions.json' : 'relay-sessions.json')
}

function relayRevocationsPath(dataDir: string): string {
  return join(dataDir, 'cli', 'relay-revocations.json')
}

/**
 * The approved sessions and machines a running `adea serve` last read from this primary device's
 * signed keyring. Only serve writes it; it is a listing, never what grants or revokes anything.
 */
export function readApprovedRelaySessions(dataDir: string): ApprovedRelaySession[] {
  const sessions = new Map<string, ApprovedRelaySession>()
  for (const route of ['account', 'direct'] as const)
    for (const entry of readSessionListing(dataDir, route)) sessions.set(entry.fingerprint, entry)
  return [...sessions.values()]
}

function readSessionListing(dataDir: string, route: 'account' | 'direct'): ApprovedRelaySession[] {
  const value = readJson(relaySessionsPath(dataDir, route)) as { sessions?: unknown } | undefined
  if (!Array.isArray(value?.sessions)) return []
  return value.sessions.flatMap((entry: Partial<ApprovedRelaySession> | null) =>
    typeof entry?.fingerprint === 'string' &&
    (entry.kind === 'device' || entry.kind === 'session') &&
    (entry.access === 'commands' || entry.access === 'own' || entry.access === 'content') &&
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
  sessions: readonly ApprovedRelaySession[],
  route: 'account' | 'direct' = 'account'
): void {
  writeJson(relaySessionsPath(dataDir, route), { sessions })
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

function directPairRequestPath(dataDir: string): string {
  return join(dataDir, 'cli', 'direct-pair-request.json')
}

function directPairCodePath(dataDir: string): string {
  return join(dataDir, 'cli', 'direct-pair-code.json')
}

/**
 * What the session a code pairs may do here: `full` runs work, `view` only reads history; `both`
 * when this machine's person asked for a two-way link (the desktop app asking for the reverse code
 * of a pairing it made), `it-controls-this` otherwise.
 */
export type DirectPairRequestGrant = Readonly<{
  access: 'full' | 'view'
  direction: 'it-controls-this' | 'both'
}>

/** `adea pair` asks the running serve for a new pairing code under this id. */
export function requestDirectPairCode(
  dataDir: string,
  now: () => number = Date.now,
  grant: DirectPairRequestGrant = { access: 'full', direction: 'it-controls-this' }
): string {
  const requestId = randomBytes(12).toString('base64url')
  rmSync(directPairCodePath(dataDir), { force: true })
  writeJson(directPairRequestPath(dataDir), {
    requestId,
    requestedAt: now(),
    access: grant.access,
    direction: grant.direction,
  })
  return requestId
}

/** The grant the pending request asked for; a request from before grants asks for full access. */
export function readDirectPairRequestGrant(dataDir: string): DirectPairRequestGrant {
  const value = readJson(directPairRequestPath(dataDir)) as
    | { access?: unknown; direction?: unknown }
    | undefined
  return {
    access: value?.access === 'view' ? 'view' : 'full',
    direction: value?.direction === 'both' ? 'both' : 'it-controls-this',
  }
}

/** `adea pair` gave up: its request is withdrawn, and any code issued for it removed. */
export function withdrawDirectPairRequest(dataDir: string, requestId: string): void {
  const value = readJson(directPairRequestPath(dataDir)) as { requestId?: unknown } | undefined
  if (value?.requestId === requestId) rmSync(directPairRequestPath(dataDir), { force: true })
  const code = readJson(directPairCodePath(dataDir)) as { requestId?: unknown } | undefined
  if (code?.requestId === requestId) rmSync(directPairCodePath(dataDir), { force: true })
}

/** The pending request's id, when it was made within `freshMs`. */
export function readDirectPairRequest(
  dataDir: string,
  freshMs = Number.POSITIVE_INFINITY,
  now: () => number = Date.now
): string | undefined {
  const value = readJson(directPairRequestPath(dataDir)) as
    | { requestId?: unknown; requestedAt?: unknown }
    | undefined
  return typeof value?.requestId === 'string' &&
    /^[A-Za-z0-9_-]{16}$/.test(value.requestId) &&
    typeof value.requestedAt === 'number' &&
    now() - value.requestedAt <= freshMs
    ? value.requestId
    : undefined
}

const runRequestPath = (dataDir: string) => join(dataDir, 'cli', 'run-request.json')
const runAnswerPath = (dataDir: string) => join(dataDir, 'cli', 'run-answer.json')

/** What a turn of `adea run` came to: the agent's words, or the code it stopped with. */
export type RunAnswer = Readonly<{ reply: string } | { code: string }>

/** `adea run` asks the running serve for one turn. Each file is owner-only and gone once taken. */
export function requestRun(dataDir: string, prompt: string, now: () => number = Date.now): string {
  const requestId = randomBytes(12).toString('base64url')
  rmSync(runAnswerPath(dataDir), { force: true })
  writeJson(runRequestPath(dataDir), { requestId, prompt, requestedAt: now() })
  return requestId
}

/** The waiting request, once. One older than `freshMs` was given up on, so it runs nothing. */
export function takeRunRequest(
  dataDir: string,
  freshMs: number,
  now: () => number = Date.now
): Readonly<{ requestId: string; prompt: string }> | undefined {
  const value = readJson(runRequestPath(dataDir)) as Record<string, unknown> | undefined
  if (!value) return undefined
  rmSync(runRequestPath(dataDir), { force: true })
  const { requestId, prompt, requestedAt } = value
  return typeof requestId === 'string' &&
    typeof prompt === 'string' &&
    typeof requestedAt === 'number' &&
    now() - requestedAt <= freshMs
    ? { requestId, prompt }
    : undefined
}

export function writeRunAnswer(dataDir: string, requestId: string, answer: RunAnswer): void {
  writeJson(runAnswerPath(dataDir), { requestId, answer })
}

/** Whether serve has taken the request, and its answer once there is one. */
export function readRun(
  dataDir: string,
  requestId: string
): Readonly<{ taken: boolean; answer?: RunAnswer }> {
  const asked = readJson(runRequestPath(dataDir)) as { requestId?: unknown } | undefined
  const told = readJson(runAnswerPath(dataDir)) as
    | { requestId?: unknown; answer?: RunAnswer }
    | undefined
  if (told?.requestId !== requestId || !told.answer)
    return { taken: asked?.requestId !== requestId }
  rmSync(runAnswerPath(dataDir), { force: true })
  return { taken: true, answer: told.answer }
}

/** `adea run` gave up before serve took its request. */
export function withdrawRun(dataDir: string): void {
  rmSync(runRequestPath(dataDir), { force: true })
}

/** A code serve issued, for `adea pair` to show once. Owner-only, and removed once shown. */
export type DirectPairCodeFile = Readonly<{
  requestId: string
  code: string
  expiresAt: string
  routes: readonly string[]
}>

export function writeDirectPairCode(
  dataDir: string,
  file: DirectPairCodeFile,
  now: () => number = Date.now
): void {
  writeJson(directPairCodePath(dataDir), { ...file, issuedAt: now() })
}

/** Removes a code file nobody took within `afterMs`, so a live code does not wait on disk. */
export function removeStaleDirectPairCode(
  dataDir: string,
  afterMs: number,
  now: () => number = Date.now
): void {
  const value = readJson(directPairCodePath(dataDir)) as { issuedAt?: unknown } | undefined
  if (value === undefined) return
  if (typeof value.issuedAt !== 'number' || now() - value.issuedAt > afterMs)
    rmSync(directPairCodePath(dataDir), { force: true })
}

/** Reads the code issued for `requestId` and removes the file, so the code is on disk briefly. */
export function takeDirectPairCode(
  dataDir: string,
  requestId: string
): DirectPairCodeFile | undefined {
  const value = readJson(directPairCodePath(dataDir)) as Partial<DirectPairCodeFile> | undefined
  if (
    value?.requestId !== requestId ||
    typeof value.code !== 'string' ||
    typeof value.expiresAt !== 'string' ||
    !Array.isArray(value.routes) ||
    !value.routes.every((route) => typeof route === 'string')
  )
    return undefined
  rmSync(directPairCodePath(dataDir), { force: true })
  rmSync(directPairRequestPath(dataDir), { force: true })
  return {
    requestId,
    code: value.code,
    expiresAt: value.expiresAt,
    routes: value.routes,
  }
}
