// The desktop host side of the Cortana App Library add-on (ADR 0019, cortana#2336). Installing is
// the opt-in: a verified, signed release lands under <data>/addons/cortana and nothing else.
// Activating provisions the loopback lane (state/lane.json, one agent and one Agent HQ approver
// principal per workspace, tokens held in memory and handed to Cortana through its environment)
// and supervises `cortana serve --addon-root` through the M10 supervision engine as an optional
// component. The co-located control plane reads context at /v1/provider/local/context on
// loopback; nothing here routes through a gateway or the cloud. Uninstalling offers a memory
// export first, then removes the add-on root and reports any residue. Agents work without it.
// Updating swaps in a newer verified release in place: the store, the lane, the config and the
// logs stay, and a release that fails to start is rolled back to the one it replaced.
import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'

import {
  decodeComponentManifest,
  type ComponentManifest,
  type ComponentSpec,
} from '../supervision/component-manifest'
import {
  buildComponentEnv,
  createProcessAdapter,
  type ComponentCommand,
} from '../supervision/process-adapter'
import { writeFileDurably } from '../durable-file'
import { createRecordStore } from '../supervision/records'
import {
  createSupervisor,
  type SupervisionAdapter,
  type Supervisor,
} from '../supervision/supervisor'
import {
  CORTANA_ADD_ON_CONTRACT_VERSION,
  CORTANA_ADD_ON_DATA_LOCATION,
  CORTANA_ADD_ON_ENTRY_ID,
  CORTANA_ADD_ON_PERMISSIONS,
  CORTANA_RELEASE_KEYS,
  sha256File,
  verifyCortanaArtifact,
  verifyCortanaManifest,
  type CortanaAddOnPermission,
  type CortanaArtifactRefusal,
  type CortanaReleaseKey,
  type VerifiedCortanaArtifact,
} from './artifact'

const CORTANA_COMPONENT_ID = 'cortana'
/** Cortana's loopback port as an add-on, beside the Pi host's 3210. */
export const CORTANA_ADD_ON_DEFAULT_PORT = 3211
const CORTANA_LOCAL_CONTEXT_PATH = '/v1/provider/local/context'
const PROPOSALS_PATH = '/v1/provider/local/memory-proposals'
const INTEGRATION_CONTRACT_VERSION = 'cortana.integration.v1'
const LOCAL_LANE_CONTRACT_VERSION = 'cortana.local-lane.v1'
/** The consumer every Adea mapping names. */
const CONSUMER_ID = 'adea-agent-hq'
const OPAQUE_ID = /^[A-Za-z0-9._:-]{1,200}$/
const SCOPE_DIGEST = /^sha256:[0-9a-f]{64}$/
const PROPOSAL_DIGEST = /^[0-9a-f]{64}$/
const PROPOSAL_REQUEST_TIMEOUT_MS = 10_000

export type CortanaAddOnPaths = Readonly<{
  root: string
  executable: string
  signedManifest: string
  install: string
  config: string
  state: string
  lane: string
  store: string
  supervision: string
  /** Cortana's own stdout and stderr, kept for the owner and testers (rotated at 5 MiB). */
  log: string
  /** Where an in-place update stages the new binary and keeps the release it replaces. */
  update: string
  /**
   * The newest release this machine has accepted (version and manifest digest). It lives outside
   * the add-on root, so an uninstall does not reset it: a release older than it, or the same
   * version with other bytes, is never installed or started again.
   */
  floor: string
}>

function cortanaAddOnPaths(
  dataDir: string,
  platform: ComponentSpec['platform']
): CortanaAddOnPaths {
  const root = join(dataDir, CORTANA_ADD_ON_DATA_LOCATION)
  const state = join(root, 'state')
  return {
    root,
    executable: join(root, 'bin', platform === 'win32' ? 'cortana.exe' : 'cortana'),
    signedManifest: join(root, 'manifest.json'),
    install: join(root, 'install.json'),
    config: join(root, 'config.toml'),
    state,
    lane: join(state, 'lane.json'),
    store: join(root, 'store'),
    supervision: join(state, 'supervision'),
    log: join(root, 'logs', 'cortana.log'),
    update: join(root, 'update'),
    floor: join(dataDir, 'desktop-state', 'cortana-add-on-floor.json'),
  }
}

/** A release version as Cortana tags it: `X.Y.Z`, optionally `-dev.N`. */
const RELEASE_VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-dev\.(\d+))?$/

/**
 * Orders two Cortana release versions; null when either is not one. A dev build comes before the
 * release of the same number.
 */
export function compareCortanaVersions(left: string, right: string): number | null {
  const a = RELEASE_VERSION.exec(left)
  const b = RELEASE_VERSION.exec(right)
  if (!a || !b) return null
  for (let index = 1; index <= 3; index += 1) {
    const delta = Number(a[index]) - Number(b[index])
    if (delta !== 0) return Math.sign(delta)
  }
  if (a[4] === undefined || b[4] === undefined)
    return a[4] === b[4] ? 0 : a[4] === undefined ? 1 : -1
  return Math.sign(Number(a[4]) - Number(b[4]))
}

type Activation = 'installed' | 'active' | 'disabled'

/** Cortana's `AddonInstallRecord`, field for field. */
type CortanaInstallRecord = Readonly<{
  contract_version: string
  entry_id: string
  version: string
  manifest_digest: string
  approved_permissions: readonly CortanaAddOnPermission[]
  activation: Activation
  installed_at: string
  updated_at: string
}>

export type CortanaAddOnAvailability =
  | 'not_installed'
  | 'installed'
  | 'active'
  | 'disabled'
  | 'corrupt'

/** One workspace the owner mapped to a Cortana project. */
export type CortanaWorkspaceLane = Readonly<{
  workspaceId: string
  projectId: string
  /** The scope digest the control plane sends for this workspace. */
  scopeDigest: string
  /** Who approved the mapping (the workspace owner's principal). */
  approvedBy: string
}>

/** What the co-located control plane and Agent HQ need for one workspace. Tokens stay in memory. */
export type CortanaWorkspaceAccess = Readonly<{
  workspaceId: string
  projectId: string
  scopeDigest: string
  contextEndpoint: string
  /** Cortana's mapping id for this workspace: agents name it when they propose a memory. */
  mappingRef: string
  principalRef: string
  agentToken: string
  approverRef: string
  approverToken: string
}>

/** The newest release this machine has accepted; see CortanaAddOnPaths.floor. */
type ReleaseFloor = Readonly<{ version: string; manifest_digest: string }>

type CortanaAddOnFailure =
  | CortanaArtifactRefusal
  | 'permissions_not_approved'
  | 'already_installed_different_version'
  | 'update_not_newer'
  | 'update_in_progress'
  | 'update_failed'
  | 'update_rolled_back'
  | 'not_installed'
  | 'corrupt'
  | 'integrity_failure'
  | 'lane_invalid'
  | 'start_failed'
  | 'stop_failed'
  | 'export_failed'
  | 'export_destination_invalid'
  | 'not_damaged'
  | 'set_aside_failed'
  | 'reinstall_failed'

type Result<T> = { ok: true; value: T } | { ok: false; code: CortanaAddOnFailure }

export type CortanaProposalDecisionInput = Readonly<{
  proposal_id: string
  proposal_digest: string
  decision: 'approved' | 'rejected'
  approver_ref: string
  approval_ref: string
}>

export type CortanaRemovalReport = Readonly<{
  removed: boolean
  exportedTo: string | null
  residue: readonly string[]
}>

export type CortanaExportRunner = (
  argv: readonly string[],
  env: Record<string, string>
) => Promise<string>

function timestamp(at: Date): string {
  return at.toISOString().replace(/\.\d{3}Z$/, 'Z')
}

function writePrivateFile(path: string, contents: string) {
  const temporary = `${path}.${process.pid}.tmp`
  writeFileSync(temporary, contents, { mode: 0o600 })
  renameSync(temporary, path)
}

function ownerOnlyDir(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 })
  chmodSync(path, 0o700)
}

function tomlString(value: string): string {
  return JSON.stringify(value)
}

function isInside(root: string, candidate: string): boolean {
  const offset = relative(resolve(root), resolve(candidate))
  return offset === '' || (!offset.startsWith('..') && !offset.startsWith(sep))
}

function residueUnder(root: string): string[] {
  if (!existsSync(root)) return []
  const found: string[] = [root]
  try {
    for (const entry of readdirSync(root, { recursive: true }))
      found.push(join(root, String(entry)))
  } catch {}
  return found
}

function defaultExportRunner(argv: readonly string[], env: Record<string, string>) {
  const child = Bun.spawn([...argv], { env, stdout: 'pipe', stderr: 'ignore' })
  return Promise.all([new Response(child.stdout).text(), child.exited]).then(([text, code]) => {
    if (code !== 0) throw new Error(`cortana memory export exited ${code}`)
    return text
  })
}

/** Cortana's mapping id: `map_` and the first 24 hex of the sorted-key JSON digest. */
function mappingId(lane: CortanaWorkspaceLane): string {
  const digest = createHash('sha256')
    .update(
      JSON.stringify({
        consumer_id: CONSUMER_ID,
        cortana_project_id: lane.projectId,
        external_workspace_id: lane.workspaceId,
      })
    )
    .digest('hex')
  return `map_${digest.slice(0, 24)}`
}

/**
 * The consumer scope digest for one workspace mapping: `sha256:` over the sorted-key JSON of the
 * consumer, the workspace, the Cortana project and the mapping's ACL. The shell computes it and
 * hands the same value to Cortana (state/lane.json) and to the Pi host, so the renderer can never
 * name a scope of its own.
 */
export function cortanaScopeDigest(workspaceId: string, projectId: string): string {
  const digest = createHash('sha256')
    .update(
      JSON.stringify({
        acl: [projectId],
        consumer_id: CONSUMER_ID,
        cortana_project_id: projectId,
        external_workspace_id: workspaceId,
      })
    )
    .digest('hex')
  return `sha256:${digest}`
}

/** True when `value` is an id Cortana accepts for a project (`validate_opaque_id`). */
export function isCortanaProjectId(value: unknown): value is string {
  return typeof value === 'string' && OPAQUE_ID.test(value)
}

/**
 * The lane the owner approves when they map a workspace to a Cortana project on this machine. The
 * approving principal is the local account at this machine; the scope digest is derived, never
 * supplied.
 */
export function cortanaWorkspaceLane(
  input: Readonly<{ workspaceId: string; projectId: string; accountId: string }>
): CortanaWorkspaceLane {
  return {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    scopeDigest: cortanaScopeDigest(input.workspaceId, input.projectId),
    approvedBy: `adea-owner-${input.accountId}`,
  }
}

function agentPrincipal(workspaceId: string) {
  return `adea-agent-${workspaceId}`
}

function approverPrincipal(workspaceId: string) {
  return `adea-agent-hq-${workspaceId}`
}

function validLanes(lanes: readonly CortanaWorkspaceLane[]): boolean {
  const workspaces = new Set<string>()
  for (const lane of lanes) {
    if (
      !OPAQUE_ID.test(lane.workspaceId) ||
      !OPAQUE_ID.test(lane.projectId) ||
      !OPAQUE_ID.test(lane.approvedBy) ||
      !SCOPE_DIGEST.test(lane.scopeDigest) ||
      workspaces.has(lane.workspaceId)
    )
      return false
    workspaces.add(lane.workspaceId)
  }
  return true
}

function proposalPath(proposalId: string, action?: 'decision' | 'apply' | 'reconcile') {
  if (!OPAQUE_ID.test(proposalId)) throw new Error('cortana_proposal_invalid')
  return `${PROPOSALS_PATH}/${proposalId}${action ? `/${action}` : ''}`
}

/** The supervision manifest for the one optional component this add-on runs. */
function cortanaComponentManifest(
  verified: VerifiedCortanaArtifact,
  input: Readonly<{
    appVersion: string
    platform: ComponentSpec['platform']
    arch: ComponentSpec['arch']
  }>
): ComponentManifest {
  const decoded = decodeComponentManifest({
    schemaVersion: 1,
    components: [
      {
        id: CORTANA_COMPONENT_ID,
        product: verified.signed.manifest.product,
        version: verified.signed.manifest.version,
        platform: input.platform,
        arch: input.arch,
        digestSha256: verified.signed.manifest.artifact_digest,
        signature: verified.signed.signature,
        compatibility: { minAppVersion: input.appVersion, maxAppVersion: input.appVersion },
        installLocation: `${CORTANA_ADD_ON_DATA_LOCATION}/bin/${input.platform === 'win32' ? 'cortana.exe' : 'cortana'}`,
        installKind: 'managed-data-dir',
        dataLocation: `${CORTANA_ADD_ON_DATA_LOCATION}/store`,
        startupPhase: 2,
        dependsOn: [],
        healthProbe: { kind: 'process', intervalMs: 15_000, unhealthyAfterMs: 45_000 },
        protocol: null,
        rollbackTargetVersion: null,
        required: false,
      },
    ],
  })
  if (!decoded.ok) throw new Error(`cortana component manifest ${decoded.reason}`)
  return decoded.manifest
}

export type CortanaAddOnHost = ReturnType<typeof createCortanaAddOnHost>

export function createCortanaAddOnHost(
  input: Readonly<{
    dataDir: string
    appVersion: string
    /** The loopback port Cortana serves on. */
    port: number
    trustedKeys?: readonly CortanaReleaseKey[]
    platform?: ComponentSpec['platform']
    arch?: ComponentSpec['arch']
    /** Supervision adapter seam; production runs the real process adapter. */
    adapter?: (
      commands: Record<string, ComponentCommand>,
      paths: CortanaAddOnPaths
    ) => SupervisionAdapter
    runExport?: CortanaExportRunner
    fetchImpl?: typeof fetch
    now?: () => Date
    token?: () => string
    /** How often a running Cortana's process identity is re-observed. */
    watchIntervalMs?: number
    /** The process Cortana watches for (this shell); production passes nothing. */
    parentPid?: number
    /**
     * Runs after every lifecycle step (activate, deactivate, update, uninstall, resume, stop), so
     * whoever is pointed at the lane (the Pi host) picks the change up without an app restart.
     */
    onLaneChange?: () => void
  }>
) {
  const platform =
    input.platform ??
    (process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux')
  const paths = cortanaAddOnPaths(input.dataDir, platform)
  const trustedKeys = input.trustedKeys ?? CORTANA_RELEASE_KEYS
  const now = input.now ?? (() => new Date())
  const token = input.token ?? (() => randomBytes(32).toString('base64url'))
  const doFetch = input.fetchImpl ?? fetch
  const runExport = input.runExport ?? defaultExportRunner
  const endpointBase = `http://127.0.0.1:${input.port}`
  let supervisor: Supervisor | undefined
  let adapter: SupervisionAdapter | undefined
  let watch: ReturnType<typeof setInterval> | undefined
  let observationEpoch = 0
  let observationRestart: Promise<unknown> | undefined
  let stopping: Promise<Result<null>> | undefined
  let access = new Map<string, CortanaWorkspaceAccess>()
  let launches = 0
  /** True while an in-place update owns the add-on root; every other lifecycle step waits. */
  let updating = false
  let lifecycleTail: Promise<unknown> = Promise.resolve()
  let lifecyclePending = 0
  /** Set once the shell's exit path has signalled the process; a later call sends nothing. */
  let terminated = false

  /** Own the whole lifecycle step, including spawn and its install-record/access updates. */
  function serializeLifecycle<T>(operation: () => Promise<T>): Promise<T> {
    lifecyclePending += 1
    const pending = lifecycleTail.then(operation)
    const settled = () => {
      lifecyclePending -= 1
      try {
        input.onLaneChange?.()
      } catch {}
    }
    lifecycleTail = pending.then(settled, settled)
    return pending
  }

  function lifecycleAction<T>(operation: () => Promise<Result<T>>): Promise<Result<T>> {
    if (updating) return Promise.resolve({ ok: false, code: 'update_in_progress' })
    return serializeLifecycle(operation)
  }
  const executableName = platform === 'win32' ? 'cortana.exe' : 'cortana'
  const staged = {
    journal: join(paths.update, 'journal.json'),
    next: join(paths.update, 'next', executableName),
    previous: join(paths.update, 'previous'),
    previousExecutable: join(paths.update, 'previous', executableName),
    previousManifest: join(paths.update, 'previous', 'manifest.json'),
    previousRecord: join(paths.update, 'previous', 'install.json'),
    previousStore: join(paths.update, 'previous', 'store'),
  }

  // The window polls the add-on state, and one state answer reads the record
  // three times. The parsed record is reused while the file is the same one:
  // every write replaces it by rename, which changes the identity below.
  let cachedRecord:
    | { identity: string; record: CortanaInstallRecord | null | 'corrupt' }
    | undefined

  function readRecord(): CortanaInstallRecord | null | 'corrupt' {
    let identity: string
    try {
      const stats = statSync(paths.install, { bigint: true, throwIfNoEntry: false })
      if (!stats) {
        cachedRecord = undefined
        return null
      }
      identity = `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`
    } catch {
      cachedRecord = undefined
      return parseRecord()
    }
    if (cachedRecord?.identity === identity) return cachedRecord.record
    const record = parseRecord()
    cachedRecord = { identity, record }
    return record
  }

  function parseRecord(): CortanaInstallRecord | null | 'corrupt' {
    if (!existsSync(paths.install)) return null
    try {
      const record = JSON.parse(readFileSync(paths.install, 'utf8')) as CortanaInstallRecord
      if (
        record.contract_version !== CORTANA_ADD_ON_CONTRACT_VERSION ||
        record.entry_id !== CORTANA_ADD_ON_ENTRY_ID ||
        !['installed', 'active', 'disabled'].includes(record.activation)
      )
        return 'corrupt'
      return record
    } catch {
      return 'corrupt'
    }
  }

  function writeRecord(record: CortanaInstallRecord) {
    cachedRecord = undefined
    writePrivateFile(paths.install, `${JSON.stringify(record, null, 2)}\n`)
  }

  function setActivation(record: CortanaInstallRecord, activation: Activation) {
    writeRecord({ ...record, activation, updated_at: timestamp(now()) })
  }

  function availability(): CortanaAddOnAvailability {
    const record = readRecord()
    if (record === null) return existsSync(paths.root) ? 'corrupt' : 'not_installed'
    if (record === 'corrupt') return 'corrupt'
    return record.activation
  }

  /** The installed release, re-verified from disk: the copy must still be the signed artifact. */
  function installedRelease(record: CortanaInstallRecord): VerifiedCortanaArtifact | null {
    let signedManifest: unknown
    try {
      signedManifest = JSON.parse(readFileSync(paths.signedManifest, 'utf8'))
    } catch {
      return null
    }
    const verified = verifyCortanaArtifact({
      signedManifest,
      artifactPath: paths.executable,
      trustedKeys,
    })
    if (!verified.ok || verified.verified.digest !== record.manifest_digest) return null
    // install.json is not signed: its version must be the one the signed manifest names.
    if (verified.verified.signed.manifest.version !== record.version) return null
    return verified.verified
  }

  /** The release floor; 'corrupt' when the file exists but is not one. */
  function readFloor(): ReleaseFloor | null | 'corrupt' {
    let text: string
    try {
      text = readFileSync(paths.floor, 'utf8')
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : 'corrupt'
    }
    try {
      const floor = JSON.parse(text) as ReleaseFloor
      return typeof floor?.version === 'string' && typeof floor.manifest_digest === 'string'
        ? { version: floor.version, manifest_digest: floor.manifest_digest }
        : 'corrupt'
    } catch {
      return 'corrupt'
    }
  }

  /**
   * Whether a release may be installed or started under the floor: it must be newer than the
   * newest release accepted here, or be that very release (same version and digest). A release
   * whose version cannot be ordered against the floor, or an unreadable floor, is refused.
   */
  function meetsFloor(version: string, digest: string): boolean {
    const floor = readFloor()
    if (floor === null) return true
    if (floor === 'corrupt') return false
    if (version === floor.version) return digest === floor.manifest_digest
    const order = compareCortanaVersions(version, floor.version)
    return order !== null && order > 0
  }

  /**
   * Every spawn, the first and each supervisor restart after an unexpected exit, re-verifies the
   * installed release from disk (signature, artifact digest, record, floor) and refuses unless it
   * is still the release this activation verified.
   */
  function verifiedSpawn(base: SupervisionAdapter, digest: string): SupervisionAdapter {
    return {
      spawn: async (spec, generation) => {
        const record = readRecord()
        const verifies =
          record !== null &&
          record !== 'corrupt' &&
          installedRelease(record)?.digest === digest &&
          meetsFloor(record.version, digest)
        if (!verifies)
          throw new Error('integrity_failure: the installed Cortana release no longer verifies')
        return base.spawn(spec, generation)
      },
      currentIdentity: (pid) => base.currentIdentity(pid),
      probe: (spec, identity) => base.probe(spec, identity),
      signalIdentity: (identity, signal) => base.signalIdentity(identity, signal),
    }
  }

  /** Records an accepted release as the floor when it is newer than the current one. */
  function raiseFloor(version: string, digest: string) {
    const floor = readFloor()
    if (floor !== null && floor !== 'corrupt') {
      if (floor.version === version && floor.manifest_digest === digest) return
      const order = compareCortanaVersions(version, floor.version)
      if (order === null || order <= 0) return
    }
    writeFileDurably(
      paths.floor,
      `${JSON.stringify({ version, manifest_digest: digest } satisfies ReleaseFloor)}\n`
    )
  }

  /**
   * What the owner is asked to approve before installing: the release's version and the
   * permissions its signed manifest requests. A manifest that would not install is refused here.
   */
  function review(signedManifest: unknown):
    | {
        ok: true
        value: { version: string; requestedPermissions: readonly CortanaAddOnPermission[] }
      }
    | { ok: false; code: CortanaArtifactRefusal } {
    const verified = verifyCortanaManifest(signedManifest, trustedKeys)
    if (!verified.ok) return verified
    const manifest = verified.verified.signed.manifest
    return {
      ok: true,
      value: { version: manifest.version, requestedPermissions: manifest.requested_permissions },
    }
  }

  function install(
    request: Readonly<{
      signedManifest: unknown
      artifactPath: string
      approvedPermissions: readonly string[]
    }>
  ): Result<CortanaInstallRecord> {
    if (updating || lifecyclePending > 0) return { ok: false, code: 'update_in_progress' }
    return installNow(request)
  }

  function installNow(
    request: Readonly<{
      signedManifest: unknown
      artifactPath: string
      approvedPermissions: readonly string[]
    }>
  ): Result<CortanaInstallRecord> {
    const verified = verifyCortanaArtifact({
      signedManifest: request.signedManifest,
      artifactPath: request.artifactPath,
      trustedKeys,
    })
    if (!verified.ok) return verified
    const manifest = verified.verified.signed.manifest
    if (!manifest.requested_permissions.every((p) => request.approvedPermissions.includes(p)))
      return { ok: false, code: 'permissions_not_approved' }
    const existing = readRecord()
    if (existing === 'corrupt') return { ok: false, code: 'corrupt' }
    if (existing) {
      return existing.manifest_digest === verified.verified.digest
        ? { ok: true, value: existing }
        : { ok: false, code: 'already_installed_different_version' }
    }
    // A release older than one this machine already accepted (a replayed or rolled-back feed)
    // never installs, not even after an uninstall.
    if (!meetsFloor(manifest.version, verified.verified.digest))
      return { ok: false, code: 'update_not_newer' }
    ownerOnlyDir(paths.root)
    ownerOnlyDir(dirname(paths.executable))
    ownerOnlyDir(paths.state)
    ownerOnlyDir(paths.store)
    copyFileSync(request.artifactPath, paths.executable)
    chmodSync(paths.executable, 0o700)
    // The copy is what runs, so the copy is what must match the signed digest.
    if (sha256File(paths.executable) !== manifest.artifact_digest) {
      rmSync(paths.root, { recursive: true, force: true })
      return { ok: false, code: 'artifact_mismatch' }
    }
    writePrivateFile(paths.signedManifest, `${JSON.stringify(verified.verified.signed, null, 2)}\n`)
    const at = timestamp(now())
    const record: CortanaInstallRecord = {
      contract_version: CORTANA_ADD_ON_CONTRACT_VERSION,
      entry_id: CORTANA_ADD_ON_ENTRY_ID,
      version: manifest.version,
      manifest_digest: verified.verified.digest,
      approved_permissions: CORTANA_ADD_ON_PERMISSIONS.filter((permission) =>
        manifest.requested_permissions.includes(permission)
      ),
      activation: 'installed',
      installed_at: at,
      updated_at: at,
    }
    writeRecord(record)
    raiseFloor(record.version, record.manifest_digest)
    return { ok: true, value: record }
  }

  /**
   * Puts the release an interrupted update replaced back in place. The journal is written only
   * once the previous release is fully kept under update/previous, and removed only once the new
   * release is in place and running (or the add-on was not running), so a journal at start means
   * the update never finished. Each step moves one kept file back, so a second interruption
   * resumes where the first stopped. Without a journal, update/ is only staging and goes.
   */
  function restorePrevious() {
    if (existsSync(staged.journal)) {
      const moves: Array<[string, string]> = [
        [staged.previousExecutable, paths.executable],
        [staged.previousManifest, paths.signedManifest],
        [staged.previousRecord, paths.install],
      ]
      for (const [from, to] of moves) if (existsSync(from)) renameSync(from, to)
      if (existsSync(staged.previousStore)) {
        rmSync(paths.store, { recursive: true, force: true })
        renameSync(staged.previousStore, paths.store)
      }
      rmSync(staged.journal, { force: true })
    }
    rmSync(paths.update, { recursive: true, force: true })
  }

  function recoverInterruptedUpdate(): Result<null> {
    if (!updating && existsSync(paths.update)) {
      // A failed update can retain a live launch. Require a confirmed stop before recovery.
      if (
        existsSync(staged.journal) &&
        supervisor?.snapshot().components.some((component) => component.launch)
      )
        return { ok: false, code: 'stop_failed' }
      restorePrevious()
    }
    return { ok: true, value: null }
  }

  /**
   * Replaces the installed release with a newer one, in place. The new release passes the same
   * gate as an install (signed manifest under a trusted key, the downloaded and the copied bytes
   * both matching the signed digest, every requested permission approved by the owner), and must
   * be newer than the installed one. The store, state/ (lane, supervision records), config and
   * logs are never touched. The installed binary, manifest, record and a copy of the store are
   * kept until the new release is in place and, if the add-on was running, has started on the same
   * lanes; otherwise all of it is put back and the previous release runs again.
   */
  async function update(
    request: Readonly<{
      signedManifest: unknown
      artifactPath: string
      approvedPermissions: readonly string[]
    }>
  ): Promise<Result<CortanaInstallRecord>> {
    if (updating) return { ok: false, code: 'update_in_progress' }
    const recovered = recoverInterruptedUpdate()
    if (!recovered.ok) return recovered
    const verified = verifyCortanaArtifact({
      signedManifest: request.signedManifest,
      artifactPath: request.artifactPath,
      trustedKeys,
    })
    if (!verified.ok) return verified
    const manifest = verified.verified.signed.manifest
    if (!manifest.requested_permissions.every((p) => request.approvedPermissions.includes(p)))
      return { ok: false, code: 'permissions_not_approved' }
    const existing = readRecord()
    if (existing === null) return { ok: false, code: 'not_installed' }
    if (existing === 'corrupt') return { ok: false, code: 'corrupt' }
    if (existing.manifest_digest === verified.verified.digest) return { ok: true, value: existing }
    // The installed release must still be the signed one: an update never adopts tampered files.
    if (!installedRelease(existing)) return { ok: false, code: 'integrity_failure' }
    const order = compareCortanaVersions(manifest.version, existing.version)
    if (order === null || order <= 0) return { ok: false, code: 'update_not_newer' }
    if (!meetsFloor(manifest.version, verified.verified.digest))
      return { ok: false, code: 'update_not_newer' }

    updating = true
    const wasRunning = existing.activation === 'active'
    const lanes = wasRunning ? provisionedLanes() : null
    try {
      if (wasRunning && !lanes) return { ok: false, code: 'corrupt' }
      const stopped = await stopProcess()
      if (!stopped.ok) return stopped
      access = new Map()
      // Stage everything first; nothing installed changes until both copies are complete.
      try {
        ownerOnlyDir(paths.update)
        ownerOnlyDir(dirname(staged.next))
        ownerOnlyDir(staged.previous)
        copyFileSync(request.artifactPath, staged.next)
        chmodSync(staged.next, 0o700)
        if (sha256File(staged.next) !== manifest.artifact_digest) {
          restorePrevious()
          return await resumeAfterRefusal(wasRunning, lanes, 'artifact_mismatch')
        }
        copyFileSync(paths.executable, staged.previousExecutable)
        copyFileSync(paths.signedManifest, staged.previousManifest)
        copyFileSync(paths.install, staged.previousRecord)
        if (existsSync(paths.store)) cpSync(paths.store, staged.previousStore, { recursive: true })
        writePrivateFile(
          staged.journal,
          `${JSON.stringify({ from: existing.manifest_digest, to: verified.verified.digest })}\n`
        )
      } catch {
        restorePrevious()
        return await resumeAfterRefusal(wasRunning, lanes, 'update_failed')
      }
      const record: CortanaInstallRecord = {
        ...existing,
        version: manifest.version,
        manifest_digest: verified.verified.digest,
        approved_permissions: CORTANA_ADD_ON_PERMISSIONS.filter((permission) =>
          manifest.requested_permissions.includes(permission)
        ),
        updated_at: timestamp(now()),
      }
      try {
        renameSync(staged.next, paths.executable)
        writePrivateFile(
          paths.signedManifest,
          `${JSON.stringify(verified.verified.signed, null, 2)}\n`
        )
        writeRecord(record)
      } catch {
        restorePrevious()
        return await resumeAfterRefusal(wasRunning, lanes, 'update_failed')
      }
      if (wasRunning && lanes) {
        const started = await activateInstalled(lanes)
        if (!started.ok) {
          const rollbackStopped = await stopProcess()
          if (!rollbackStopped.ok) return rollbackStopped
          access = new Map()
          restorePrevious()
          return await resumeAfterRefusal(wasRunning, lanes, 'update_rolled_back')
        }
      }
      rmSync(staged.journal, { force: true })
      rmSync(paths.update, { recursive: true, force: true })
      // Only a committed update raises the floor: a rollback restores the release it replaced.
      raiseFloor(record.version, record.manifest_digest)
      return { ok: true, value: readRecord() as CortanaInstallRecord }
    } finally {
      updating = false
    }
  }

  /** After a refused or rolled-back update, the release that was running runs again. */
  async function resumeAfterRefusal(
    wasRunning: boolean,
    lanes: readonly CortanaWorkspaceLane[] | null,
    code: CortanaAddOnFailure
  ): Promise<Result<CortanaInstallRecord>> {
    if (wasRunning && lanes) await activateInstalled(lanes)
    return { ok: false, code }
  }

  /** Writes state/lane.json and config.toml for these workspaces and mints their tokens. */
  function provision(lanes: readonly CortanaWorkspaceLane[]) {
    const at = timestamp(now())
    const bindings: unknown[] = []
    const principals: unknown[] = []
    const tokens: Array<{ principal: string; env: string; value: string; acl: string }> = []
    const next = new Map<string, CortanaWorkspaceAccess>()
    const ordered = lanes.toSorted((a, b) => (a.workspaceId < b.workspaceId ? -1 : 1))
    for (const [index, lane] of ordered.entries()) {
      const mapping = mappingId(lane)
      bindings.push({
        mapping: {
          contract_version: INTEGRATION_CONTRACT_VERSION,
          mapping_id: mapping,
          consumer_id: CONSUMER_ID,
          external_workspace_id: lane.workspaceId,
          cortana_project_id: lane.projectId,
          capability_ref: `capability-${lane.workspaceId}`,
          permitted_acl: [lane.projectId],
          status: 'active',
          revision: 2,
          created_at: at,
          updated_at: at,
          approved_by: lane.approvedBy,
        },
        consumer_scope_digest: lane.scopeDigest,
      })
      const agent = agentPrincipal(lane.workspaceId)
      const approver = approverPrincipal(lane.workspaceId)
      for (const [principal, role, scopes] of [
        [agent, 'query_and_memory', ['query', 'status', 'memory']],
        [approver, 'integration_admin', ['query', 'status', 'memory', 'admin']],
      ] as const) {
        principals.push({
          contract_version: INTEGRATION_CONTRACT_VERSION,
          principal_id: principal,
          role,
          mapping_ref: mapping,
          credential_ref: `credential_ref_${principal}`,
          scopes,
          acl: [lane.projectId],
          status: 'active',
          revision: 1,
          created_at: at,
        })
      }
      const agentToken = token()
      const approverToken = token()
      tokens.push(
        {
          principal: agent,
          env: `CORTANA_ADDON_AGENT_TOKEN_${index}`,
          value: agentToken,
          acl: lane.projectId,
        },
        {
          principal: approver,
          env: `CORTANA_ADDON_APPROVER_TOKEN_${index}`,
          value: approverToken,
          acl: lane.projectId,
        }
      )
      next.set(lane.workspaceId, {
        workspaceId: lane.workspaceId,
        projectId: lane.projectId,
        scopeDigest: lane.scopeDigest,
        contextEndpoint: `${endpointBase}${CORTANA_LOCAL_CONTEXT_PATH}`,
        mappingRef: mapping,
        principalRef: agent,
        agentToken,
        approverRef: approver,
        approverToken,
      })
    }
    writePrivateFile(
      paths.lane,
      `${JSON.stringify({ contract_version: LOCAL_LANE_CONTRACT_VERSION, bindings, principals }, null, 2)}\n`
    )
    // Only environment variable names reach the disk; the values live in this process and in
    // Cortana's environment.
    const config = [
      `data_dir = ${tomlString(paths.store)}`,
      '',
      ...tokens.flatMap((entry) => [
        '[[auth.tokens]]',
        `principal = ${tomlString(entry.principal)}`,
        `token_env = ${tomlString(entry.env)}`,
        'scopes = ["query", "status", "memory"]',
        `acl = [${tomlString(entry.acl)}]`,
        '',
      ]),
    ].join('\n')
    writePrivateFile(paths.config, config)
    return {
      access: next,
      env: Object.fromEntries(tokens.map((entry) => [entry.env, entry.value])),
    }
  }

  function stopWatch() {
    observationEpoch += 1
    if (watch !== undefined) clearInterval(watch)
    watch = undefined
  }

  async function stopProcess(): Promise<Result<null>> {
    if (stopping) return stopping
    const pending = stopOwnedProcess()
    stopping = pending
    try {
      return await pending
    } finally {
      if (stopping === pending) stopping = undefined
    }
  }

  async function stopOwnedProcess(): Promise<Result<null>> {
    if (!supervisor) return { ok: true, value: null }
    const wasWatching = watch !== undefined
    stopWatch()
    const stoppingSupervisor = supervisor
    // Adapter failures (for example EPERM) are refusals too: retain ownership and observation.
    try {
      // An observation may already be spawning a restart. Keep its owner until it settles,
      // then stop that launch too, rather than mistaking the temporary exited state for done.
      await observationRestart
      const stopped = await stoppingSupervisor.stop(CORTANA_COMPONENT_ID, { escalate: true })
      if (
        !stopped.ok &&
        !(
          stopped.code === 'already_completed' &&
          !stoppingSupervisor.snapshot().components.some((c) => c.launch)
        )
      ) {
        if (wasWatching && supervisor === stoppingSupervisor)
          watch = setInterval(() => void observe(), input.watchIntervalMs ?? 15_000)
        return { ok: false, code: 'stop_failed' }
      }
    } catch {
      if (wasWatching && supervisor === stoppingSupervisor)
        watch = setInterval(() => void observe(), input.watchIntervalMs ?? 15_000)
      return { ok: false, code: 'stop_failed' }
    }
    if (supervisor !== stoppingSupervisor) return { ok: false, code: 'stop_failed' }
    supervisor = undefined
    adapter = undefined
    return { ok: true, value: null }
  }

  /** Re-observes the running process; a vanished one is an unexpected exit (restart or crash loop). */
  async function observe() {
    if (stopping) return
    const observedSupervisor = supervisor
    const observedAdapter = adapter
    const epoch = observationEpoch
    if (!observedSupervisor || !observedAdapter) return
    const component = observedSupervisor
      .snapshot()
      .components.find((c) => c.id === CORTANA_COMPONENT_ID)
    if (!component?.launch || component.state !== 'running') return
    const current = await observedAdapter.currentIdentity(component.launch.identity.pid)
    // Clearing an interval cannot cancel an identity read already in flight. Fence both host
    // lifecycle changes and supervisor-internal restarts before acting on its stale result.
    if (
      epoch !== observationEpoch ||
      supervisor !== observedSupervisor ||
      adapter !== observedAdapter
    )
      return
    const latest = observedSupervisor
      .snapshot()
      .components.find((c) => c.id === CORTANA_COMPONENT_ID)
    if (latest?.state !== 'running' || !latest.launch || latest.generation !== component.generation)
      return
    if (
      !current ||
      current.pidStartIdentity !== component.launch.identity.pidStartIdentity ||
      current.executableIdentity !== component.launch.identity.executableIdentity
    ) {
      // Only one observation may report this launch's exit, even while its restart awaits I/O.
      observationEpoch += 1
      const restarting = observedSupervisor.reportUnexpectedExit(CORTANA_COMPONENT_ID)
      observationRestart = restarting
      try {
        await restarting
      } finally {
        if (observationRestart === restarting) observationRestart = undefined
      }
    }
  }

  async function activate(
    request: Readonly<{ lanes: readonly CortanaWorkspaceLane[] }>
  ): Promise<Result<readonly CortanaWorkspaceAccess[]>> {
    if (updating) return { ok: false, code: 'update_in_progress' }
    const recovered = recoverInterruptedUpdate()
    if (!recovered.ok) return recovered
    return activateInstalled(request.lanes)
  }

  async function activateInstalled(
    lanes: readonly CortanaWorkspaceLane[]
  ): Promise<Result<readonly CortanaWorkspaceAccess[]>> {
    const record = readRecord()
    if (record === null) return { ok: false, code: 'not_installed' }
    if (record === 'corrupt') return { ok: false, code: 'corrupt' }
    const verified = installedRelease(record)
    if (!verified) return { ok: false, code: 'integrity_failure' }
    // A validly signed but older release put back under the add-on root is a replay.
    if (!meetsFloor(record.version, verified.digest))
      return { ok: false, code: 'integrity_failure' }
    if (
      !verified.signed.manifest.requested_permissions.every((permission) =>
        record.approved_permissions.includes(permission)
      )
    )
      return { ok: false, code: 'permissions_not_approved' }
    if (!validLanes(lanes)) return { ok: false, code: 'lane_invalid' }
    const stopped = await stopProcess()
    if (!stopped.ok) return stopped
    // Unreadable mappings are replaced below; a copy keeps the other workspaces' projects.
    if (existsSync(paths.lane) && !provisionedLanes())
      renameSync(paths.lane, `${paths.lane}.corrupt-${Date.now()}`)
    const provisioned = provision(lanes)
    const commands: Record<string, ComponentCommand> = {
      [CORTANA_COMPONENT_ID]: {
        argv: [
          paths.executable,
          '--config',
          paths.config,
          'serve',
          '--addon-root',
          input.dataDir,
          '--address',
          `127.0.0.1:${input.port}`,
          '--no-web',
        ],
        // Cortana builds that know it stop themselves once this shell is gone, even when the shell
        // dies without running its own exit path (SIGKILL, a crash). Older builds ignore it.
        env: {
          ...provisioned.env,
          CORTANA_ADDON_PARENT_PID: String(input.parentPid ?? process.pid),
        },
        cwd: paths.root,
        logFile: paths.log,
      },
    }
    adapter = verifiedSpawn(
      input.adapter ? input.adapter(commands, paths) : createProcessAdapter(commands),
      verified.digest
    )
    supervisor = createSupervisor({
      manifest: cortanaComponentManifest(verified, {
        appVersion: input.appVersion,
        platform,
        arch: input.arch ?? (process.arch === 'arm64' ? 'arm64' : 'x64'),
      }),
      adapter,
      records: createRecordStore(paths.supervision),
    })
    launches += 1
    const started = await supervisor.start({
      componentId: CORTANA_COMPONENT_ID,
      idempotencyKey: `${record.manifest_digest}:${launches}`,
    })
    if (!started.ok) {
      // A failed start can still own a process whose termination was not confirmed.
      // Keep the supervisor until stopProcess proves it has exited.
      return { ok: false, code: 'start_failed' }
    }
    setActivation(record, 'active')
    // An install from before the floor existed sets it from the release that runs. An update
    // raises it only once it commits, so an interrupted one can still restore the release it
    // replaced.
    if (!updating) raiseFloor(record.version, record.manifest_digest)
    access = provisioned.access
    watch = setInterval(() => void observe(), input.watchIntervalMs ?? 15_000)
    return { ok: true, value: [...access.values()] }
  }

  /** The lanes the last activation provisioned, read back from state/lane.json. */
  function provisionedLanes(): CortanaWorkspaceLane[] | null {
    try {
      const lane = JSON.parse(readFileSync(paths.lane, 'utf8')) as {
        bindings: Array<{
          mapping: {
            external_workspace_id: string
            cortana_project_id: string
            approved_by: string
          }
          consumer_scope_digest: string
        }>
      }
      return lane.bindings.map((binding) => ({
        workspaceId: binding.mapping.external_workspace_id,
        projectId: binding.mapping.cortana_project_id,
        scopeDigest: binding.consumer_scope_digest,
        approvedBy: binding.mapping.approved_by,
      }))
    } catch {
      return null
    }
  }

  /** At shell start: an add-on the owner left active runs again on its provisioned lanes. */
  async function resume(): Promise<Result<readonly CortanaWorkspaceAccess[]> | null> {
    const recovered = recoverInterruptedUpdate()
    if (!recovered.ok) return recovered
    if (availability() !== 'active') return null
    const lanes = provisionedLanes()
    if (!lanes) return { ok: false, code: 'corrupt' }
    return activate({ lanes })
  }

  async function deactivate(): Promise<Result<null>> {
    if (updating) return { ok: false, code: 'update_in_progress' }
    const stopped = await stopProcess()
    if (!stopped.ok) return stopped
    access = new Map()
    const record = readRecord()
    if (record === null) return { ok: false, code: 'not_installed' }
    if (record === 'corrupt') return { ok: false, code: 'corrupt' }
    setActivation(record, 'disabled')
    return { ok: true, value: null }
  }

  /**
   * Removes the add-on. When `offerMemoryExport` resolves a destination outside the add-on root,
   * Cortana's memories are exported there first; a failed export stops the removal so nothing the
   * owner asked to keep is lost. Then the whole root goes, and an emptied `addons/` with it.
   */
  async function uninstall(
    request: Readonly<{ offerMemoryExport?: () => Promise<string | null> }> = {}
  ): Promise<Result<CortanaRemovalReport>> {
    if (updating) return { ok: false, code: 'update_in_progress' }
    const stopped = await stopProcess()
    if (!stopped.ok) return stopped
    access = new Map()
    if (!existsSync(paths.root))
      return { ok: true, value: { removed: false, exportedTo: null, residue: [] } }
    let exportedTo: string | null = null
    const record = readRecord()
    if (request.offerMemoryExport) {
      const destination = await request.offerMemoryExport()
      if (destination !== null) {
        if (isInside(paths.root, destination))
          return { ok: false, code: 'export_destination_invalid' }
        // Only the signed release may run, so a damaged one cannot export: the memories stay.
        if (!record || record === 'corrupt' || !installedRelease(record))
          return { ok: false, code: 'export_failed' }
        try {
          const exported = await runExport(
            [paths.executable, '--config', paths.config, 'memory', 'export'],
            buildComponentEnv(process.env as Record<string, string | undefined>)
          )
          writeFileDurably(destination, exported)
          exportedTo = destination
        } catch {
          return { ok: false, code: 'export_failed' }
        }
      }
    }
    rmSync(paths.root, { recursive: true, force: true })
    const addons = dirname(paths.root)
    try {
      if (readdirSync(addons).length === 0) rmdirSync(addons)
    } catch {}
    return {
      ok: true,
      value: { removed: true, exportedTo, residue: residueUnder(paths.root) },
    }
  }

  /**
   * Installs the reviewed release over an add-on whose files can't be read. Everything that was
   * there, memory included, moves as it is to a dated folder beside the add-on; nothing is
   * deleted. A release that does not install puts the old folder back where it was.
   */
  async function reinstall(
    request: Parameters<typeof install>[0]
  ): Promise<Result<Readonly<{ version: string; keptAt: string }>>> {
    if (availability() !== 'corrupt') return { ok: false, code: 'not_damaged' }
    const stopped = await stopProcess()
    if (!stopped.ok) return stopped
    access = new Map()
    const stamp = timestamp(now()).replace(/[-:]/g, '')
    let keptAt = `${paths.root}-old-${stamp}`
    for (let copy = 2; existsSync(keptAt); copy += 1) keptAt = `${paths.root}-old-${stamp}-${copy}`
    try {
      renameSync(paths.root, keptAt)
    } catch {
      return { ok: false, code: 'set_aside_failed' }
    }
    let installed: Result<CortanaInstallRecord>
    try {
      installed = installNow(request)
    } catch {
      installed = { ok: false, code: 'reinstall_failed' }
    }
    if (installed.ok) return { ok: true, value: { version: installed.value.version, keptAt } }
    rmSync(paths.root, { recursive: true, force: true })
    renameSync(keptAt, paths.root)
    return installed
  }

  async function proposalCall(
    workspaceId: string,
    path: string,
    init: Readonly<{ method: 'GET' | 'POST'; body?: unknown }>
  ): Promise<unknown> {
    const lane = access.get(workspaceId)
    if (!lane || availability() !== 'active') throw new Error('cortana_add_on_inactive')
    const response = await doFetch(`${endpointBase}${path}`, {
      method: init.method,
      redirect: 'error',
      signal: AbortSignal.timeout(PROPOSAL_REQUEST_TIMEOUT_MS),
      headers: {
        authorization: `Bearer ${lane.approverToken}`,
        accept: 'application/json',
        ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    })
    const body: unknown = await response.json().catch(() => null)
    if (!response.ok) {
      const error =
        body && typeof body === 'object' && 'error' in body ? String(body.error) : response.status
      throw new Error(`cortana_proposal_${error}`)
    }
    return body
  }

  /** Agent HQ's side of the proposal flow, always as the workspace's approver principal. */
  const proposals = {
    list: (workspaceId: string) => proposalCall(workspaceId, PROPOSALS_PATH, { method: 'GET' }),
    /** Posts the owner's decision; an approval is then applied, idempotently. */
    async decide(workspaceId: string, decision: CortanaProposalDecisionInput) {
      const lane = access.get(workspaceId)
      if (
        !lane ||
        decision.approver_ref !== lane.approverRef ||
        !PROPOSAL_DIGEST.test(decision.proposal_digest) ||
        !OPAQUE_ID.test(decision.approval_ref) ||
        (decision.decision !== 'approved' && decision.decision !== 'rejected')
      )
        throw new Error('cortana_proposal_decision_invalid')
      const body = {
        proposal_id: decision.proposal_id,
        proposal_digest: decision.proposal_digest,
        decision: decision.decision,
        approver_ref: decision.approver_ref,
        approval_ref: decision.approval_ref,
      }
      const decided = await proposalCall(
        workspaceId,
        proposalPath(decision.proposal_id, 'decision'),
        { method: 'POST', body }
      )
      if (decision.decision !== 'approved') return decided
      return proposalCall(workspaceId, proposalPath(decision.proposal_id, 'apply'), {
        method: 'POST',
      })
    },
    reconcile: async (workspaceId: string, proposalId: string) =>
      proposalCall(workspaceId, proposalPath(proposalId, 'reconcile'), { method: 'POST' }),
  }

  return {
    paths,
    availability,
    /** False until a Cortana release key is compiled in: every release is then refused. */
    releaseKeyPublished: () => trustedKeys.length > 0,
    review,
    install,
    update: (request: Parameters<typeof update>[0]) => lifecycleAction(() => update(request)),
    reinstall: (request: Parameters<typeof reinstall>[0]) =>
      lifecycleAction(() => reinstall(request)),
    /** The installed release's version; null when nothing readable is installed. */
    installedVersion: (): string | null => {
      const record = readRecord()
      return record && record !== 'corrupt' ? record.version : null
    },
    activate: (request: Parameters<typeof activate>[0]) => lifecycleAction(() => activate(request)),
    /** Every workspace mapping the last activation provisioned; kept across deactivate. */
    mappedLanes: (): readonly CortanaWorkspaceLane[] =>
      availability() === 'not_installed' ? [] : (provisionedLanes() ?? []),
    resume: () =>
      updating
        ? Promise.resolve({ ok: false as const, code: 'update_in_progress' as const })
        : serializeLifecycle(resume),
    deactivate: () => lifecycleAction(deactivate),
    uninstall: (request: Parameters<typeof uninstall>[0] = {}) =>
      lifecycleAction(() => uninstall(request)),
    /** The lane for one workspace while the add-on runs; undefined otherwise. */
    access: (workspaceId: string) =>
      availability() === 'active' ? access.get(workspaceId) : undefined,
    proposals,
    /** Runs one identity observation now (the watch loop runs it on its interval). */
    observe,
    /** Stops the supervised process; the install stays as it is. */
    stop: () => serializeLifecycle(stopProcess),
    /**
     * The shell is exiting and cannot wait for the engine's observed stop: signal the process this
     * shell launched, once, so it never outlives the app. Answers its pid, for a caller that ends
     * one that ignores the signal.
     */
    terminateOnExit(): number | undefined {
      if (terminated) return undefined
      terminated = true
      stopWatch()
      const launch = supervisor
        ?.snapshot()
        .components.find((component) => component.id === CORTANA_COMPONENT_ID)?.launch
      if (!launch) return undefined
      try {
        process.kill(launch.identity.pid, 'SIGTERM')
      } catch {}
      return launch.identity.pid
    },
  }
}
