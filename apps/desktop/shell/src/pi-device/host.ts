// Runs this machine's Pi host: the pinned, digest-verified pi-host bundle on the app's own Bun, on
// loopback only, with its state under the app data directory. Its configuration is public (the
// node's identifiers, Adea's public signing key, the spend cap); its secrets, the node signing
// key, the vault key and the relay keys, go over stdin once and never into the environment or onto
// disk.
//
// The host restarts with capped backoff when it exits, and stops with the shell. It counts as
// available only while its GET /ready answers 200: a host whose store is damaged stays up but fails
// closed there, and nothing is routed into it. Readiness is polled with short backoff after each
// launch, re-checked periodically, and re-checked at once when a call to the host fails.
//
// One host per store. The host runs with a parent guard (`--preload`) that stops it the moment the
// shell is gone, however the shell ended: a quit through the OS can end the shell without its exit
// handlers. Each launch records the instance it started (a fresh INSTANCE_ID, its pid and port)
// beside the store; before each launch an instance still answering /health with that id, or whose
// recorded process has not been proven gone, holds the store. Legacy builds are detected by
// enumerating store holders (legacy-host.ts); active and unknown holders are never signalled, and
// only an independently confirmed orphan may be stopped. The snapshot cannot prevent an older
// build opening the store immediately after the final rescan.
import { createHash, randomUUID } from 'node:crypto'
import {
  appendFileSync,
  closeSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { dirname, join } from 'node:path'

import type { CortanaWorkspaceAccess } from '../cortana-add-on/host'
import { DESKTOP_DATA_DIR_ENV, isolatedDesktopDataDir } from '../desktop-profile'
import { linuxProcessStartedAt, processAlive } from '../process-alive'
import { buildComponentEnv } from '../supervision/process-adapter'
import { windowsOwnerAcl } from '../windows-owner-acl'
import { piHostAssertionIssuer } from './assertion'
import {
  confirmLegacyPiHosts,
  findLegacyPiHostCandidates,
  type LegacyPiHost,
  type LegacyStoreInspection,
} from './legacy-host'
import { recordPiStoreRuntime } from './pi-store-runtime'
import { piHostSpendAlertUsd } from './spend-cap'
import {
  OCTY_DEFAULT_SPEND_CAP_USD,
  hasSpendCap,
  spendCapAmount,
  type OctySpendCapUsd,
} from '../../../../../packages/types/src/octy-spend-cap'
import { recordPiHostPid } from './stale-host'
import type { PiDeviceIdentity } from './identity'
import { PI_DEVICE_LOCAL_KEY_ID } from './local-credentials'
import type { PiDevicePairing } from './pairing'

/**
 * A test or certification run on its own data directory may lower the limits above so it can reach
 * them without real spend. Ignored, with a log line, anywhere else.
 */
export const TEST_SPEND_CAP_ENV = 'ADEA_TEST_SPEND_CAP_USD'
export const TEST_SPEND_ALERT_ENV = 'ADEA_TEST_SPEND_ALERT_USD'
/** A positive amount in dollars with at most six decimals (the host counts microdollars). */
const SPEND_AMOUNT = /^(?:0|[1-9]\d*)(?:\.\d{1,6})?$/
const BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 30_000] as const
/**
 * A store another host holds is looked at again every second at first: a host whose app was killed
 * ends moments later, and the app that takes its place must not wait the longest backoff for it.
 */
const HELD_QUICK_MS = 15_000
const HELD_LOOK_MS = 1_000
/** A launched host not ready within this long is reported not ready; it keeps being polled. */
export const PI_HOST_READY_TIMEOUT_MS = 30_000
/** How often a ready host is asked again. */
export const PI_HOST_READY_RECHECK_MS = 10_000
const READY_PROBE_MS = [100, 250, 500, 1_000, 2_000, 5_000] as const
const READY_PROBE_TIMEOUT_MS = 2_000
/** `/proc` gives the boot time in whole seconds, so a start time can read this much late. */
const PROCESS_START_SLACK_MS = 2_000

/** The machine kinds the Pi host's decision layer knows. */
export type PiHostMachine = 'desktop' | 'vps'

export type PiHostBundle = Readonly<{
  path: string
  sha256: string
  /** The Control Plane release the pinned bundle came from; the host reports it as its version. */
  release?: string
  /** The pinned bundle publishes ownership only after acquiring its store lock. */
  storeOwnershipProtocol?: 1
  /**
   * The pinned bundle takes Octy's machines bridge (octy-machines.ts): its URL in the environment
   * and its token on stdin. A bundle without it refuses an unknown stdin secret, so it is sent none.
   */
  octyMachines?: 1
  /**
   * The bundle asks the person before Octy changes anything on a machine (or matches a standing
   * rule). Without it this machine sends none of Octy's changes, only its reads.
   */
  octyApprovals?: 1
  /**
   * The bundle can serve automations, standing rules and keys with its Pi engine off. One without
   * it would ignore the setting and start the engine, so it is never told.
   */
  engineSwitch?: 1
  /** The Pi durable runtime the bundle embeds (pi-runtime.ts), recorded before it opens a store. */
  piRuntime?: string
}>

/** Where Octy's machines tool reaches this app, and the token it presents (octy-machines.ts). */
export type PiHostOctyMachines = Readonly<{ url: string; token: string }>

/**
 * Preloaded into the host: once the shell that started it is gone (the host is reparented), it
 * sends itself SIGTERM, so the host's own graceful shutdown closes the store. Never keeps it alive.
 * The shell names itself, because one that dies while the host loads is no longer its parent here.
 */
export const PI_HOST_PARENT_GUARD_SOURCE = `const parent = Number(process.env.PI_HOST_PARENT_PID) || process.ppid
const guard = setInterval(() => {
  if (process.ppid === parent) return
  clearInterval(guard)
  process.kill(process.pid, 'SIGTERM')
}, 500)
guard.unref?.()
`

/** Where the guard is written for a host whose store is `dataDir`. */
export function piHostParentGuardPath(dataDir: string): string {
  return join(dirname(dataDir), 'parent-guard.mjs')
}

/** The instance last launched on a store: its own INSTANCE_ID, pid and loopback port. */
export type PiHostOwner = Readonly<{ instanceId: string; pid: number; port: number }>

export function piHostOwnerPath(dataDir: string): string {
  return `${dataDir}.owner.json`
}

export function readPiHostOwner(dataDir: string): PiHostOwner | undefined {
  try {
    return parsePiHostOwner(readFileSync(piHostOwnerPath(dataDir), 'utf8'))
  } catch {
    return undefined
  }
}

function parsePiHostOwner(text: string): PiHostOwner | undefined {
  try {
    const value = JSON.parse(text) as Record<string, unknown>
    const { instanceId, pid, port } = value
    if (typeof instanceId !== 'string' || !/^[0-9a-f-]{36}$/.test(instanceId)) return undefined
    if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 1) return undefined
    if (typeof port !== 'number' || !Number.isSafeInteger(port) || port <= 0 || port > 65_535)
      return undefined
    return { instanceId, pid, port }
  } catch {
    return undefined
  }
}

/**
 * Writes an owner record in full to a fresh file beside the record and flushes it. The record is
 * then published with link (create) or rename (replace), so a reader never sees a partial one.
 */
function stagePiHostOwner(path: string, owner: PiHostOwner): string {
  const staged = `${path}.${process.pid}.${randomUUID()}.tmp`
  const fd = openSync(staged, 'wx', 0o600)
  try {
    writeSync(fd, JSON.stringify(owner))
    fsyncSync(fd)
  } catch (error) {
    closeSync(fd)
    rmSync(staged, { force: true })
    throw error
  }
  closeSync(fd)
  return staged
}

function writePiHostOwner(dataDir: string, owner: PiHostOwner): void {
  const path = piHostOwnerPath(dataDir)
  let staged: string | undefined
  try {
    staged = stagePiHostOwner(path, owner)
    renameSync(staged, path)
    staged = undefined
  } catch {
    // Without the record a later launch cannot stop this instance; the parent guard still does.
  } finally {
    if (staged) rmSync(staged, { force: true })
  }
}

/** Test seam: runs between staging the reservation and publishing it. */
export type PiHostOwnerPublishHook = () => void

/** Why a reservation was not made. */
type Reservation = 'reserved' | 'held' | 'malformed'

/**
 * A malformed owner record refuses every launch on its store (`owner_record_malformed`) until the
 * person removes it. Records are only ever published whole (staged, then linked), so one that does
 * not parse comes from a build before that, or from a damaged disk. Nothing here renames, removes
 * or locks it: any automatic recovery could move a newer valid record and let two hosts start.
 */
export const PI_HOST_OWNER_RECORD_MALFORMED = 'PI_HOST_OWNER_RECORD_MALFORMED'
/** Another process has this machine's Pi host store open, so no host starts on it yet. */
export const PI_HOST_STORE_HELD = 'PI_HOST_STORE_HELD'

/** The held-store reason, naming the processes that hold it when they are known. */
export function storeHeldBy(pids: readonly number[]): string {
  return pids.length === 0
    ? PI_HOST_STORE_HELD
    : `${PI_HOST_STORE_HELD}: in use by pid ${pids.join(', ')}`
}

/** The host could not listen: another process (often another `adea serve`) holds its port. */
export const PI_HOST_PORT_IN_USE = 'PI_HOST_PORT_IN_USE'

/**
 * The first `PI_HOST_*` error code in a line the host wrote (a JSON log's `code` field, or the
 * code in its text), or undefined. Only the code is kept: a message may name local paths. A host
 * that dies at startup because its port is taken logs a `service.fatal` whose cause is
 * `EADDRINUSE`; that reads as PI_HOST_PORT_IN_USE, so serve names it instead of guessing at a
 * damaged store.
 */
export function piHostErrorCode(line: string): string | undefined {
  if (line.startsWith('{')) {
    try {
      const parsed = JSON.parse(line) as {
        code?: unknown
        event?: unknown
        details?: { cause?: unknown }
      } | null
      const code = parsed?.code
      if (typeof code === 'string' && /^PI_HOST_[A-Z0-9_]+$/.test(code)) return code
      const cause = parsed?.event === 'service.fatal' ? parsed.details?.cause : undefined
      if (
        Array.isArray(cause) &&
        cause.some((item) => (item as { code?: unknown } | null)?.code === 'EADDRINUSE')
      )
        return PI_HOST_PORT_IN_USE
    } catch {
      /* not JSON: read as text below */
    }
  }
  return /\bPI_HOST_[A-Z0-9_]+\b/.exec(line)?.[0]
}

/**
 * Reserves the store for a launch by publishing the owner record only if none exists, recording
 * the reserving shell's pid until the host's own pid replaces it. The record is written in full
 * first and then hard-linked into place, which fails if any record exists, so creation is
 * exclusive and a reader never sees it partly written: two launchers on one store serialize, and
 * the second sees a recorded owner and waits for it to be proven gone. `held` when another
 * launcher holds the record (or it cannot be written); `malformed` when the record does not parse.
 */
function reservePiHostOwner(
  dataDir: string,
  owner: PiHostOwner,
  beforePublish?: PiHostOwnerPublishHook
): Reservation {
  const path = piHostOwnerPath(dataDir)
  let staged: string
  try {
    staged = stagePiHostOwner(path, owner)
  } catch {
    return 'held'
  }
  try {
    beforePublish?.()
    linkSync(staged, path)
    return 'reserved'
  } catch {
    // A record exists: a valid one is an owner; one that does not parse is refused, never moved.
    let text: string
    try {
      text = readFileSync(path, 'utf8')
    } catch {
      return 'held'
    }
    return parsePiHostOwner(text) ? 'held' : 'malformed'
  } finally {
    rmSync(staged, { force: true })
  }
}

/** Removes the owner record only if, once moved aside, it is still this instance's. */
function clearPiHostOwner(dataDir: string, instanceId: string): void {
  const path = piHostOwnerPath(dataDir)
  if (readPiHostOwner(dataDir)?.instanceId !== instanceId) return
  const aside = `${path}.${randomUUID()}.clearing`
  try {
    renameSync(path, aside)
  } catch {
    return
  }
  let moved: PiHostOwner | undefined
  try {
    moved = parsePiHostOwner(readFileSync(aside, 'utf8'))
  } catch {
    moved = undefined
  }
  if (moved?.instanceId !== instanceId) {
    try {
      linkSync(aside, path)
    } catch {
      // A newer record was published in the meantime; it stands.
    }
  }
  // A stale record is checked against /health before it is ever acted on.
  rmSync(aside, { force: true })
}

/** How long a confirmed legacy orphan gets to exit after SIGTERM before the store counts as held. */
export const PI_HOST_PREVIOUS_STOP_MS = 10_000
/** Grace period before shutdown reports that the store is still held. */
export const PI_HOST_SHUTDOWN_TIMEOUT_MS = 10_000
const PREVIOUS_POLL_MS = 250

/** True only when the file on disk is exactly the pinned bundle. */
// Verified bundles by path, with the file identity they were hashed at. A reconcile checks the
// bundle before it starts a host and the launch checks it again, every 30 s while pairing keeps
// failing; the multi-megabyte hash runs on the event loop, so it is redone only when the file may
// have changed. Any write or attribute change moves ctime, which no process can set back.
const verifiedBundles = new Map<string, Readonly<{ identity: string; sha256: string }>>()

function bundleFileIdentity(path: string): string {
  const stat = statSync(path, { bigint: true })
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
}

export function verifyPiHostBundle(bundle: PiHostBundle): boolean {
  if (!/^[0-9a-f]{64}$/.test(bundle.sha256)) return false
  try {
    const identity = bundleFileIdentity(bundle.path)
    const known = verifiedBundles.get(bundle.path)
    if (known?.identity === identity && known.sha256 === bundle.sha256) return true
    const verified =
      createHash('sha256').update(readFileSync(bundle.path)).digest('hex') === bundle.sha256
    // Only a match is remembered, and only if the file did not change while it was read.
    if (verified && bundleFileIdentity(bundle.path) === identity)
      verifiedBundles.set(bundle.path, { identity, sha256: bundle.sha256 })
    else verifiedBundles.delete(bundle.path)
    return verified
  } catch {
    verifiedBundles.delete(bundle.path)
    return false
  }
}

export type PiHostSpendLimits = Readonly<{ capUsd: string; alertUsd: string }>

/**
 * The spend limits the host runs with: the workspace's chosen cap (Settings › Octy, spend-cap.ts)
 * with its alert at 40%, or a lower test override. The host's process requires both amounts, so
 * without a cap it gets one that no workspace reaches, with the alert at the same amount. The
 * override is honoured only when `ADEA_DATA_DIR` names a directory other than the default install's,
 * so it can only ever govern a store an isolated run created. It can only lower the limits: each value
 * must be a positive amount, the cap at most the chosen cap, the alert at most its alert and at most
 * the cap. An alert left unset follows a lower cap down. Anything else is ignored whole and logged.
 */
export function piHostSpendLimits(
  env: Readonly<Record<string, string | undefined>>,
  log: (line: string) => void = (line) => console.warn(line),
  /** The workspace's choice; no cap when absent. */
  chosenCap: OctySpendCapUsd = OCTY_DEFAULT_SPEND_CAP_USD
): PiHostSpendLimits {
  const chosen = String(spendCapAmount(chosenCap))
  const capped = hasSpendCap(Number(chosen))
  const defaults = { capUsd: chosen, alertUsd: capped ? piHostSpendAlertUsd(chosen) : chosen }
  const cap = env[TEST_SPEND_CAP_ENV]
  const alert = env[TEST_SPEND_ALERT_ENV]
  if (!cap && !alert) return defaults
  const ignore = (reason: string) => {
    log(
      `pi-host: ignoring ${TEST_SPEND_CAP_ENV}/${TEST_SPEND_ALERT_ENV}: ${reason}; ${capped ? `spend cap $${defaults.capUsd}, alert $${defaults.alertUsd}` : 'no spend cap'}`
    )
    return defaults
  }
  if (isolatedDesktopDataDir(env) === null)
    return ignore(`only a test run on its own ${DESKTOP_DATA_DIR_ENV} may lower the limits`)
  for (const [name, value] of [
    [TEST_SPEND_CAP_ENV, cap],
    [TEST_SPEND_ALERT_ENV, alert],
  ] as const) {
    if (value && (!SPEND_AMOUNT.test(value) || Number(value) <= 0))
      return ignore(`${name}=${JSON.stringify(value)} is not a positive dollar amount`)
  }
  const capUsd = cap || defaults.capUsd
  if (Number(capUsd) > Number(defaults.capUsd))
    return ignore(`the cap may only be lowered (at most $${defaults.capUsd})`)
  const alertUsd =
    alert || (Number(capUsd) < Number(defaults.alertUsd) ? capUsd : defaults.alertUsd)
  if (Number(alertUsd) > Number(defaults.alertUsd))
    return ignore(`the alert may only be lowered (at most $${defaults.alertUsd})`)
  if (Number(alertUsd) > Number(capUsd)) return ignore('the alert must not exceed the cap')
  log(
    `pi-host: test run on its own ${DESKTOP_DATA_DIR_ENV}: spend cap $${capUsd}, alert $${alertUsd}`
  )
  return { capUsd, alertUsd }
}

export function piHostEnvironment(
  input: Readonly<{
    dataDir: string
    port: number
    pairing: PiDevicePairing
    localServicePublicKey: string
    /** The pinned bundle, for the host's reported version and build provenance. */
    bundle?: PiHostBundle
    /**
     * What this machine is: the desktop app, or a headless `adea serve` machine (a VPS). The host
     * requires it, and the decision layer resolves a turn onto it. Defaults to the desktop.
     */
    machine?: PiHostMachine
    /** The Cortana add-on's lane for this workspace, while the add-on runs. */
    cortana?: CortanaWorkspaceAccess
    /**
     * On a machine that is not the workspace's primary: the file of content key wraps the primary
     * made for it, which the host opens instead of deriving keys (host-content-keys.ts). A host
     * without that feature ignores it.
     */
    contentKeyWrapsFile?: string
    /**
     * The head of the newest sender keyring this machine's desktop accepted (relay-keyring.ts
     * `keyringHeadPath`): the host takes no keyring that does not extend it, and follows a
     * compacted manager chain from it. A host without that feature ignores it.
     */
    keyringHeadFile?: string
    /**
     * The file naming the workspace's project folders (workspace-folders.ts), which the host's
     * researcher children may read. A host without that feature ignores it.
     */
    workspaceFoldersFile?: string
    /** Octy's machines bridge, for a bundle that takes it (`PiHostBundle.octyMachines`). */
    octyMachines?: PiHostOctyMachines
    /** Leaves the Pi engine off, on a bundle that can (`PiHostBundle.engineSwitch`). */
    engineOff?: boolean
    inherited?: Record<string, string | undefined>
    /** Where an ignored or applied test spend override is reported. */
    log?: (line: string) => void
    /** The workspace's spend cap from Settings › Octy; none when absent. */
    spendCapUsd?: OctySpendCapUsd
  }>
): Record<string, string> {
  const { pairing, cortana } = input
  const inherited = input.inherited ?? (process.env as Record<string, string | undefined>)
  const spend = piHostSpendLimits(inherited, input.log, input.spendCapUsd)
  return buildComponentEnv(inherited, {
    PI_DURABLE_HOSTED: '1',
    PI_HOST_MACHINE: input.machine ?? 'desktop',
    PI_HOST_INITIALIZE_STATE: '1',
    PI_HOST_SECRETS_STDIN: '1',
    CONTROL_PLANE_DATA_DIR: input.dataDir,
    CONTROL_PLANE_BIND_HOST: '127.0.0.1',
    LOCAL_CONTROL_PLANE_PORT: String(input.port),
    PI_HOST_CHILD_WORKSPACE_ID: pairing.controlPlaneWorkspaceId,
    PI_HOST_SPEND_CAP_USD: spend.capUsd,
    PI_HOST_SPEND_ALERT_USD: spend.alertUsd,
    // Only this machine signs the calls its Pi host takes directly: the keys entered here. Every
    // other caller reaches it through the end-to-end relay.
    CONTROL_PLANE_SERVICE_AUTH_ISSUER: piHostAssertionIssuer(pairing),
    CONTROL_PLANE_SERVICE_AUTH_TRUSTED_KEYS: JSON.stringify([
      { keyId: PI_DEVICE_LOCAL_KEY_ID, publicKey: input.localServicePublicKey },
    ]),
    CONTROL_PLANE_SERVICE_AUTH_REVOKED_CREDENTIAL_IDS: '[]',
    PI_HOST_RELAY_WORKSPACE_ID: pairing.controlPlaneWorkspaceId,
    ...(input.contentKeyWrapsFile
      ? { PI_HOST_RELAY_CONTENT_KEY_WRAPS_FILE: input.contentKeyWrapsFile }
      : {}),
    ...(input.keyringHeadFile ? { PI_HOST_RELAY_KEYRING_HEAD_FILE: input.keyringHeadFile } : {}),
    ...(input.workspaceFoldersFile
      ? { PI_HOST_WORKSPACE_FOLDERS_FILE: input.workspaceFoldersFile }
      : {}),
    // Octy's machines tool: the bridge's loopback URL; its token goes over stdin.
    ...(input.octyMachines && input.bundle?.octyMachines === 1
      ? { PI_HOST_OCTY_MACHINES_URL: input.octyMachines.url }
      : {}),
    // Automations, webhooks, standing rules and keys are served; Octy's lead is not.
    ...(input.engineOff && input.bundle?.engineSwitch === 1 ? { PI_HOST_ENGINE: 'off' } : {}),
    // Provenance on /health: the Control Plane release and the exact bundle digest that runs.
    ...(input.bundle
      ? {
          SERVICE_VERSION: input.bundle.release ?? 'unreleased',
          COMMIT_SHA: `sha256:${input.bundle.sha256}`,
        }
      : {}),
    // The co-located Cortana add-on: the host reads context straight from it on loopback. The
    // lane coordinates are public; its token goes over stdin with the other secrets.
    ...(cortana
      ? {
          CORTANA_CONTEXT_ENDPOINT: cortana.contextEndpoint,
          CORTANA_CONTEXT_PRINCIPAL_REF: cortana.principalRef,
          CORTANA_CONTEXT_PROJECT_REF: cortana.projectId,
          CORTANA_CONTEXT_SCOPE_DIGEST: cortana.scopeDigest,
          // With the mapping, the host gives agents `propose_memory` (pi-host 9.2.0 and later;
          // earlier hosts ignore it). Proposals wait for the owner's approval in Agent HQ.
          CORTANA_CONTEXT_MAPPING_REF: cortana.mappingRef,
        }
      : {}),
  })
}

/**
 * The one stdin write: exactly the secrets the host accepts there. The relay fields name this
 * device, the principal it acts for and the primary device key it verifies keyrings against; the
 * primary key is the one this machine pinned, never a newer answer from Adea.
 */
export function piHostSecrets(
  identity: PiDeviceIdentity,
  pairing: PiDevicePairing,
  cortana?: CortanaWorkspaceAccess,
  /** Only for a bundle that takes it (`PiHostBundle.octyMachines`). */
  octyMachines?: PiHostOctyMachines
): string {
  return JSON.stringify({
    CONTROL_PLANE_SECRET_ENCRYPTION_KEY: identity.hostSecret,
    PI_HOST_RELAY_DEVICE_ID: pairing.runtimeNodeRefId,
    PI_HOST_RELAY_PRINCIPAL_ID: pairing.relay.principalId,
    PI_HOST_RELAY_SIGNING_SEED: identity.relaySecrets.signingSeed,
    PI_HOST_RELAY_ENCRYPTION_PRIVATE_KEY: identity.relaySecrets.encryptionPrivateKey,
    PI_HOST_RELAY_PRIMARY_DEVICE_ID: pairing.relay.primaryDeviceId,
    PI_HOST_RELAY_PRIMARY_SIGNING_PUBLIC_KEY: pairing.relay.primarySigningPublicKey,
    // This machine's own content-key root. On the workspace's primary it is the workspace's root,
    // and the Pi host derives every content key version from it. On any other machine it is not;
    // that host opens the wraps the primary made for it instead (PI_HOST_RELAY_CONTENT_KEY_WRAPS_FILE,
    // host-content-keys.ts), or, on a host without that feature, cannot open workspace content.
    PI_HOST_RELAY_CONTENT_KEY_SEED: identity.contentKeySeed,
    // While the Cortana add-on runs: the workspace agent's raw bearer token for its loopback
    // context lane. Absent otherwise.
    ...(cortana ? { CORTANA_CONTEXT_TOKEN: cortana.agentToken } : {}),
    // While Octy's machines bridge runs: the token the host's machines tool presents to it.
    ...(octyMachines ? { PI_HOST_OCTY_MACHINES_TOKEN: octyMachines.token } : {}),
  })
}

/** The part of a child process the supervisor uses. */
export type PiHostProcess = Readonly<{
  exited: Promise<number>
  kill(): void
  /** SIGKILL, for a host that did not exit within PI_HOST_SHUTDOWN_TIMEOUT_MS of kill(). */
  forceKill?(): void
  pid?: number
}>

/** How long a host that was sent SIGKILL gets to be reaped before its store counts as held. */
const PI_HOST_FORCE_KILL_WAIT_MS = 2_000
export type PiHostSpawn = (
  argv: string[],
  env: Record<string, string>,
  stdin: string,
  /** Called with each complete line the host writes to stdout. */
  onLine?: (line: string) => void,
  /** Called with each complete line the host writes to stderr. */
  onErrorLine?: (line: string) => void
) => PiHostProcess

/**
 * Where a host's stderr and stdout warnings are kept, beside its store; one older file is kept as
 * `.1`.
 */
export function piHostLogPath(dataDir: string): string {
  return join(dataDir, 'logs', 'pi-host.log')
}

/** The largest log file before it is moved to `.1` and a new one starts. */
export const PI_HOST_LOG_MAX_BYTES = 1024 * 1024

/** Field names whose value is a credential, whatever the value looks like. */
const PI_HOST_LOG_CREDENTIAL_FIELD =
  /\b((?:proxy-)?authorization|x-api-key|api[-_]?key|apikey|(?:access|refresh|id|session|auth)[-_]?token|token|client[-_]?secret|secret|password|passwd|cookie|set-cookie|credentials?|private[-_]?key)(["']?\s*[:=]\s*["']?)((?:bearer|basic|token)\s+)?[^\s"',;}&]+/gi

/** A scheme word before a credential: `Bearer <value>`, `Basic <value>`. */
const PI_HOST_LOG_SCHEME = /\b(bearer|basic)(\s+)(?!\[redacted\])[^\s"',;}]+/gi

/** Key prefixes providers and services use, masked at any length. */
const PI_HOST_LOG_KEY_PREFIX =
  /^(?:sk|pk|rk)[-_]|^(?:ghp|gho|ghu|ghs|ghr)_|^github_pat_|^xox[abprse]-|^glpat-|^AKIA|^ASIA|^AIza|^eyJ|^ya29\.|^npm_/

/** One token: a run without spaces or the punctuation that separates fields. */
const PI_HOST_LOG_TOKEN = /[^\s"'`{}[\](),;:=<>]+/g

/** An error code such as `PI_CONSERVATIVE_INPUT_BUDGET_EXHAUSTED`. */
const PI_HOST_LOG_CODE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/

/** An absolute file path, optionally with a line and column. */
const PI_HOST_LOG_PATH = /^(?:file|node)?\/+(?:[\w.@-]{1,64}\/)*[\w.@-]{1,64}$/

/** A dotted or dashed name of short words, such as `pi_durable.inference.failed` or `deepseek-v4.1-flash`. */
const PI_HOST_LOG_NAME = /^[A-Za-z][A-Za-z0-9]{0,11}(?:[._-][A-Za-z0-9]{1,12})*$/

function keepPiHostLogToken(token: string): boolean {
  if (PI_HOST_LOG_KEY_PREFIX.test(token) && token.length >= 8) return false
  if (token.length < 20) return true
  if (PI_HOST_LOG_CODE.test(token) || PI_HOST_LOG_PATH.test(token)) return true
  return PI_HOST_LOG_NAME.test(token) && (token.match(/[0-9]/g)?.length ?? 0) <= 6
}

/**
 * Masks what could be a credential in a host's error line before it is written to disk. A
 * credential field's value and a bearer value are masked whatever they look like; any other token
 * is kept only when it is short or reads as an error code, a file path or a name of short words, so
 * an unrecognised long value is masked whether or not it has digits or slashes.
 */
export function redactPiHostLogLine(line: string): string {
  return line
    .replaceAll(PI_HOST_LOG_CREDENTIAL_FIELD, '$1$2$3[redacted]')
    .replaceAll(PI_HOST_LOG_SCHEME, '$1$2[redacted]')
    .replaceAll(PI_HOST_LOG_TOKEN, (token) =>
      token === 'redacted' || keepPiHostLogToken(token) ? token : '[redacted]'
    )
}

/**
 * Appends each line to the host's local log, timestamped and redacted, never failing the host: a
 * log that cannot be written is skipped. Only this machine keeps it; nothing uploads it.
 */
export function piHostLogWriter(
  path: string,
  options: Readonly<{ maxBytes?: number; now?: () => Date }> = {}
): (line: string) => void {
  const maxBytes = options.maxBytes ?? PI_HOST_LOG_MAX_BYTES
  const now = options.now ?? (() => new Date())
  let ready = false
  return (line) => {
    try {
      if (!ready) {
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
        ready = true
      }
      let size = 0
      try {
        size = statSync(path).size
      } catch {
        // No file yet.
      }
      if (size >= maxBytes) renameSync(path, `${path}.1`)
      appendFileSync(path, `${now().toISOString()} ${redactPiHostLogLine(line)}\n`, {
        mode: 0o600,
      })
    } catch {
      // Logging never changes what the host does.
    }
  }
}

/**
 * True for a host stdout line that is a structured warning or error. The host's application logger
 * writes `pi_lead.admission.unavailable` and its other refusal causes at warn level on stdout, and
 * they are the only record of why a lead read failed, so the shell keeps them in the host's log
 * beside its stderr. Anything else on stdout (info lines, ownership notices, spend alerts) is not
 * logged.
 */
export function isPiHostWarningLine(line: string): boolean {
  if (!line.startsWith('{')) return false
  try {
    const level = (JSON.parse(line) as { level?: unknown } | null)?.level
    if (typeof level === 'number') return level >= 40
    return level === 'warn' || level === 'warning' || level === 'error' || level === 'fatal'
  } catch {
    return false
  }
}

/** The longest stdout line kept; a longer one is dropped whole, so a noisy host cannot grow memory. */
const PI_HOST_MAX_LINE_BYTES = 8192

/**
 * The host's spend alert: what providers charged reached the alert line. `heldMicrounits` is set
 * aside for turns still running or not yet settled; it counts toward the cap but is not spend.
 * Amounts are micro-USD integers, as the host logs them.
 */
export type PiHostSpendAlert = Readonly<{
  at: string
  spentMicrounits: number
  heldMicrounits: number
  capMicrounits: number
  alertMicrounits: number
}>

/** Reads one host stdout line as a spend alert; anything else, or anything malformed, is null. */
export function parsePiHostSpendAlert(line: string): PiHostSpendAlert | null {
  if (!line.includes('pi_host.spend.alert')) return null
  let value: unknown
  try {
    value = JSON.parse(line)
  } catch {
    return null
  }
  if (typeof value !== 'object' || value === null) return null
  const record = value as Record<string, unknown>
  if (record['event'] !== 'pi_host.spend.alert') return null
  const metadata = record['metadata']
  if (typeof metadata !== 'object' || metadata === null) return null
  const fields = metadata as Record<string, unknown>
  const amount = (key: string): number | null => {
    const number = fields[key]
    return typeof number === 'number' && Number.isSafeInteger(number) && number >= 0 ? number : null
  }
  const spentMicrounits = amount('spentMicrounits')
  const heldMicrounits = amount('heldMicrounits')
  const capMicrounits = amount('capMicrounits')
  const alertMicrounits = amount('alertMicrounits')
  if (
    spentMicrounits === null ||
    heldMicrounits === null ||
    capMicrounits === null ||
    alertMicrounits === null
  ) {
    return null
  }
  const at = typeof record['timestamp'] === 'string' ? record['timestamp'] : ''
  return { at, spentMicrounits, heldMicrounits, capMicrounits, alertMicrounits }
}

/**
 * Drains a stdout stream, handing each bounded complete line on; always reads to the end. Lines
 * are cut at newlines with indexOf, not built a character at a time (ten times the work).
 */
export async function pumpPiHostLines(
  stream: ReadableStream<Uint8Array>,
  onLine: (line: string) => void
): Promise<void> {
  const decoder = new TextDecoder()
  let pending = ''
  let overflow = false
  const take = (text: string) => {
    let start = 0
    for (let end = text.indexOf('\n'); end !== -1; end = text.indexOf('\n', start)) {
      if (!overflow && pending.length + end - start <= PI_HOST_MAX_LINE_BYTES)
        onLine(pending + text.slice(start, end))
      pending = ''
      overflow = false
      start = end + 1
    }
    if (overflow) return
    pending += text.slice(start)
    if (pending.length > PI_HOST_MAX_LINE_BYTES) {
      pending = ''
      overflow = true
    }
  }
  try {
    for await (const chunk of stream) take(decoder.decode(chunk, { stream: true }))
  } catch {
    // A closed stream ends the pump.
  }
}

function defaultSpawn(
  argv: string[],
  env: Record<string, string>,
  stdin: string,
  onLine?: (line: string) => void,
  onErrorLine?: (line: string) => void
): PiHostProcess {
  const child = Bun.spawn(argv, {
    env,
    stdin: 'pipe',
    stdout: onLine ? 'pipe' : 'ignore',
    stderr: onErrorLine ? 'pipe' : 'ignore',
  })
  child.stdin.write(stdin)
  void child.stdin.end()
  if (onLine) void pumpPiHostLines(child.stdout as ReadableStream<Uint8Array>, onLine)
  if (onErrorLine) void pumpPiHostLines(child.stderr as ReadableStream<Uint8Array>, onErrorLine)
  return {
    exited: child.exited,
    kill: () => child.kill('SIGTERM'),
    forceKill: () => child.kill('SIGKILL'),
    pid: child.pid,
  }
}

/**
 * `running` is a launched process not yet ready; `ready` and `not_ready` are what its GET /ready
 * answers; `not_ready` once a ready host stops answering 200, or a new one is not ready in time.
 */
export type PiHostState =
  | 'running'
  | 'ready'
  | 'not_ready'
  | 'exited'
  | 'unverified'
  /** A previous instance may still own this store; nothing else starts on it. */
  | 'store_held'
  /**
   * The store's owner record does not parse. Nothing starts on it until the person removes the
   * record (PI_HOST_OWNER_RECORD_MALFORMED); it is checked again each round.
   */
  | 'owner_record_malformed'

export type PiHostHandle = Readonly<{
  /** Stops restarting now and resolves true only after the current child exits. */
  stop(): Promise<boolean>
  /** True only while the current process's last GET /ready answered 200. */
  ready(): boolean
  /** A call to the host failed: not ready until GET /ready answers 200 again. */
  recheck(): void
  /**
   * The code that keeps the host from starting, while one does (e.g.
   * `PI_HOST_STORE_INSPECTION_UNAVAILABLE: unsupported_platform`); undefined otherwise.
   */
  notReadyReason?(): string | undefined
  /** Numeric result of the most recent observed child exit, without process output. */
  lastExitCode?(): number | undefined
  /** The process running now, if one is. */
  pid?(): number | undefined
}>

export function startPiHost(
  input: Readonly<{
    bundle: PiHostBundle
    dataDir: string
    port: number
    pairing: PiDevicePairing
    identity: PiDeviceIdentity
    /** The kind of machine this host runs on; the desktop unless a headless machine says so. */
    machine?: PiHostMachine
    /** On a machine that is not the primary: the content key wraps file its host opens. */
    contentKeyWrapsFile?: string
    /** The head of the newest sender keyring the desktop accepted, which the host extends. */
    keyringHeadFile?: string
    /** The project folders file researcher children read (workspace-folders.ts). */
    workspaceFoldersFile?: string
    /** The Cortana add-on's lane for this workspace, while the add-on runs. */
    cortana?: CortanaWorkspaceAccess
    /** Octy's machines bridge; sent only to a bundle that takes it (`PiHostBundle.octyMachines`). */
    octyMachines?: PiHostOctyMachines
    /** Leaves the Pi engine off, on a bundle that can (`PiHostBundle.engineSwitch`). */
    engineOff?: boolean
    /** The workspace's spend cap from Settings › Octy, in dollars (spend-cap.ts). */
    spendCapUsd?: OctySpendCapUsd
    /** The executable that runs the bundle; the shell's own Bun by default. */
    runtime?: string
    spawn?: PiHostSpawn
    fetchImpl?: typeof fetch
    now?: () => number
    setTimer?: (callback: () => void, ms: number) => unknown
    clearTimer?: (timer: unknown) => void
    onState?: (state: PiHostState) => void
    /** Legacy pid bookkeeping only; this record never authorizes a later process signal. */
    pidFile?: string
    /** The host reported its spend crossing the alert line. */
    onSpendAlert?: (alert: PiHostSpendAlert) => void
    /**
     * Each line the host writes to stderr, and each warning or error it writes to stdout; a redacted
     * local log beside the store by default.
     */
    errorLog?: (line: string) => void
    /** Signals a confirmed legacy orphan; process.kill by default. */
    signal?: (pid: number, signal: 'SIGTERM') => void
    shutdownTimeoutMs?: number
    /** True only if the recorded process is proven absent; unknown is treated as still present. */
    processGone?: (pid: number) => boolean
    /** When a process started, in ms since the epoch; undefined when that cannot be known. */
    processStartedAt?: (pid: number) => number | undefined
    /** Mixed-version store inspection; throws and unsupported platforms remain unavailable. */
    legacyHosts?: (
      dataDir: string,
      bundlePath: string
    ) => LegacyStoreInspection | Promise<LegacyStoreInspection>
    /** Test seam: called after the shell's reservation is staged and before it is published. */
    beforeOwnerPublish?: PiHostOwnerPublishHook
  }>
): PiHostHandle {
  // Before any launch: a host may record its runtime in the store as soon as it opens it.
  recordPiStoreRuntime(dirname(input.dataDir), input.bundle.piRuntime)
  const spawn = input.spawn ?? defaultSpawn
  const doFetch = input.fetchImpl ?? fetch
  const now = input.now ?? Date.now
  const setTimer = input.setTimer ?? ((callback, ms) => setTimeout(callback, ms))
  const clearTimer =
    input.clearTimer ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>))
  const env = piHostEnvironment({
    ...input,
    localServicePublicKey: input.identity.localServicePublicKey,
  })
  const signal = input.signal ?? ((pid, name) => process.kill(pid, name))
  const processGone = input.processGone ?? ((pid: number) => !processAlive(pid))
  const processStartedAt =
    input.processStartedAt ??
    ((pid: number) => (process.platform === 'linux' ? linuxProcessStartedAt(pid) : undefined))
  /**
   * The recorded id belongs to a process that started after the record was written, as after a power
   * cut or a killed container: not the recorded host. The store is still inspected before a launch.
   */
  const recordOutlivedProcess = (owner: PiHostOwner): boolean => {
    try {
      const written = statSync(piHostOwnerPath(input.dataDir)).mtimeMs
      const started = processStartedAt(owner.pid)
      return started !== undefined && started > written + PROCESS_START_SLACK_MS
    } catch {
      return false
    }
  }
  // The host's stderr and its stdout warnings are the only place a refused inference or read names
  // its code; they stay on this machine.
  const errorLog = input.errorLog ?? piHostLogWriter(piHostLogPath(input.dataDir))
  const guardPath = piHostParentGuardPath(input.dataDir)
  let child: PiHostProcess | undefined
  let timer: unknown
  let attempt = 0
  let stopped = false
  let stopPromise: Promise<boolean> | undefined
  let ownershipConfirmed = input.bundle.storeOwnershipProtocol !== 1
  let ownershipTimedOut = false
  let ownershipTimer: unknown
  // Readiness of the current process; a probe answering for an older one is dropped.
  let ready = false
  let reported: PiHostState | undefined
  let generation = 0
  let launchedAt = 0
  let probeTimer: unknown
  let probeAttempt = 0
  let probing: number | undefined
  // The code naming why no host was launched this round; cleared once one is.
  let notReadyReason: string | undefined
  let lastExitCode: number | undefined
  const readyUrl = `http://127.0.0.1:${input.port}/ready`

  const report = (state: PiHostState) => {
    if (state === reported) return
    reported = state
    input.onState?.(state)
  }
  const clearProbe = () => {
    if (probeTimer !== undefined) clearTimer(probeTimer)
    probeTimer = undefined
  }
  const clearOwnershipTimer = () => {
    if (ownershipTimer !== undefined) clearTimer(ownershipTimer)
    ownershipTimer = undefined
  }
  const scheduleProbe = (ms: number) => {
    clearProbe()
    probeTimer = setTimer(() => {
      probeTimer = undefined
      void probe()
    }, ms)
  }
  const probe = async () => {
    const current = generation
    if (stopped || !child || ownershipTimedOut || probing === current) return
    probing = current
    let answered = false
    try {
      const response = await doFetch(readyUrl, {
        redirect: 'manual',
        signal: AbortSignal.timeout(READY_PROBE_TIMEOUT_MS),
      })
      answered = response.status === 200 && ownershipConfirmed && !ownershipTimedOut
      await response.arrayBuffer().catch(() => undefined)
    } catch {
      answered = false
    }
    if (probing === current) probing = undefined
    if (stopped || current !== generation || ownershipTimedOut) return
    if (answered && !ownershipTimedOut) {
      ready = true
      probeAttempt = 0
      notReadyReason = undefined
      report('ready')
      scheduleProbe(PI_HOST_READY_RECHECK_MS)
      return
    }
    ready = false
    if (reported === 'ready' || now() - launchedAt >= PI_HOST_READY_TIMEOUT_MS) report('not_ready')
    scheduleProbe(READY_PROBE_MS[Math.min(probeAttempt, READY_PROBE_MS.length - 1)]!)
    probeAttempt += 1
  }

  /** True only while the recorded instance itself answers /health with its own instance id. */
  const previousAnswers = async (owner: PiHostOwner): Promise<boolean> => {
    try {
      const response = await doFetch(`http://127.0.0.1:${owner.port}/health`, {
        redirect: 'manual',
        signal: AbortSignal.timeout(READY_PROBE_TIMEOUT_MS),
      })
      if (response.status !== 200) {
        await response.arrayBuffer().catch(() => undefined)
        return false
      }
      const body = (await response.json()) as { metadata?: { instanceId?: unknown } }
      return body?.metadata?.instanceId === owner.instanceId
    } catch {
      return false
    }
  }
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimer(resolve, ms))
  /** A response alone does not show whether the owning shell is gone. */
  const releasePrevious = async (owner: PiHostOwner): Promise<boolean> => {
    if (stopped) return false
    if (await previousAnswers(owner)) {
      if (stopped) return false
      // A recorded instance is recoverable only when the same independent store, parent and
      // bundle checks used for legacy orphans also identify this exact process and port.
      const inspection = await legacyInspection()
      if (stopped || inspection.status !== 'holders') return false
      const candidate = inspection.holders.find(
        (holder) => holder.pid === owner.pid && holder.ports.includes(owner.port)
      )
      if (
        !candidate ||
        !(await releaseLegacy(
          { status: 'holders', holders: [{ ...candidate, ports: [owner.port] }] },
          owner
        ))
      )
        return false
      if (await previousAnswers(owner)) return false
    }
    if (!processGone(owner.pid) && !recordOutlivedProcess(owner)) return false
    clearPiHostOwner(input.dataDir, owner.instanceId)
    return true
  }

  const findLegacy =
    input.legacyHosts ??
    ((dataDir: string, bundlePath: string) => findLegacyPiHostCandidates({ dataDir, bundlePath }))
  const inspectionFailed: LegacyStoreInspection = {
    status: 'unavailable',
    reason: 'store_inspection_failed',
  }
  const legacyInspection = (): LegacyStoreInspection | Promise<LegacyStoreInspection> => {
    try {
      const inspection = findLegacy(input.dataDir, input.bundle.path)
      return inspection instanceof Promise ? inspection.catch(() => inspectionFailed) : inspection
    } catch {
      return inspectionFailed
    }
  }
  /**
   * Stops orphaned hosts that older builds left on this store (they never wrote the owner record).
   * Each must hold this store with its shell gone and run the Pi host bundle (legacy-host.ts), and
   * answer /health here, before it is signalled. A missing health response does not establish
   * process exit: every discovered candidate must be proven gone before the store counts as free.
   */
  const releaseLegacy = async (
    inspection: Extract<LegacyStoreInspection, { status: 'holders' }>,
    expected?: PiHostOwner
  ): Promise<boolean> => {
    const holders = inspection.holders
    if (holders.length === 0) return false
    let hosts: LegacyPiHost[] = await confirmLegacyPiHosts(holders, doFetch, READY_PROBE_TIMEOUT_MS)
    if (expected)
      hosts = hosts.filter(
        (host) =>
          host.pid === expected.pid &&
          host.port === expected.port &&
          host.instanceId === expected.instanceId
      )
    if (stopped) return false
    for (const host of hosts) {
      try {
        signal(host.pid, 'SIGTERM')
      } catch {
        // Already gone; the poll below confirms it.
      }
    }
    let remaining = holders.filter((holder) => !processGone(holder.pid))
    const deadline = now() + PI_HOST_PREVIOUS_STOP_MS
    while (remaining.length > 0 && now() < deadline) {
      await sleep(PREVIOUS_POLL_MS)
      if (stopped) return false
      remaining = remaining.filter((holder) => !processGone(holder.pid))
    }
    if (remaining.length > 0) return false
    // Process exit is necessary but not sufficient: enumerate again immediately before launch.
    // This point-in-time rescan cannot prevent a legacy build opening the store afterwards.
    return (await legacyInspection()).status === 'clear'
  }
  /** Since when a host has held the store, without a launch of ours in between. */
  let heldSince: number | undefined
  /** The store is another host's for now: `heldBy` names it. */
  const holdFor = (heldBy: string) => {
    heldSince ??= now()
    holdOrRetry(
      heldBy,
      now() - heldSince < HELD_QUICK_MS ? HELD_LOOK_MS : BACKOFF_MS[BACKOFF_MS.length - 1]!
    )
  }
  const holdOrRetry = (reason?: string, ms: number = BACKOFF_MS[BACKOFF_MS.length - 1]!) => {
    if (stopped) return
    if (reason) notReadyReason = reason
    report('store_held')
    // Asked again later: the person may stop it, or it may finish shutting down.
    timer = setTimer(launch, ms)
  }

  /** A malformed owner record: refuse, name it, and look again later; never touch it. */
  const refuseMalformed = () => {
    if (stopped) return
    report('owner_record_malformed')
    errorLog(
      `${PI_HOST_OWNER_RECORD_MALFORMED}: ${piHostOwnerPath(input.dataDir)} does not parse; remove it to let this machine's Pi host start`
    )
    timer = setTimer(launch, BACKOFF_MS[BACKOFF_MS.length - 1]!)
  }

  /** Nothing started: the disk or the system refused (full, out of processes), so it is tried again. */
  const launchRefused = (error: unknown) => {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    notReadyReason = 'PI_HOST_START_FAILED'
    errorLog(`${notReadyReason}: ${typeof code === 'string' ? code : 'unknown'}; retrying`)
    report('exited')
    retryLaunch()
  }

  const retryLaunch = () => {
    const delay = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)]!
    attempt += 1
    timer = setTimer(launch, delay)
  }

  const spawnHost = () => {
    if (stopped) return
    // Re-verified before every launch: a bundle changed on disk never runs.
    if (!verifyPiHostBundle(input.bundle)) {
      report('unverified')
      return
    }
    if (process.platform === 'win32') {
      try {
        // The pinned Pi host checks the owner as well as the access list. An elevated
        // service can create directories whose default owner is Administrators.
        windowsOwnerAcl().ensureDirectory(input.dataDir, { setOwnerOnCreate: true })
      } catch (error) {
        holdOrRetry(`PI_HOST_DATA_DIRECTORY_NOT_PRIVATE: ${(error as Error).message}`)
        return
      }
    }
    try {
      if (process.platform !== 'win32') mkdirSync(input.dataDir, { recursive: true, mode: 0o700 })
      writeFileSync(guardPath, PI_HOST_PARENT_GUARD_SOURCE, { mode: 0o600 })
    } catch (error) {
      // Without its guard the host would outlive a shell that ends abruptly: do not start one.
      launchRefused(error)
      return
    }
    const started = Date.now()
    const instanceId = randomUUID()
    ownershipConfirmed = input.bundle.storeOwnershipProtocol !== 1
    ownershipTimedOut = false
    // A host without the store-ownership protocol takes no lock of its own, so the shell reserves
    // the store before spawning it (adea-ai/adea#35). A lock-aware host publishes its own record.
    if (input.bundle.storeOwnershipProtocol !== 1) {
      const reservation = reservePiHostOwner(
        input.dataDir,
        { instanceId, pid: process.pid, port: input.port },
        input.beforeOwnerPublish
      )
      if (reservation === 'malformed') return refuseMalformed()
      if (reservation === 'held') {
        holdOrRetry(PI_HOST_STORE_HELD)
        return
      }
    }
    let current: PiHostProcess | undefined
    let pendingOwnershipNotice = false
    const confirmOwnership = () => {
      if (!current || child !== current || !current.pid || ownershipTimedOut) return
      const owner = readPiHostOwner(input.dataDir)
      if (
        owner?.instanceId !== instanceId ||
        owner.pid !== current.pid ||
        owner.port !== input.port
      )
        return
      ownershipConfirmed = true
      clearOwnershipTimer()
      if (input.pidFile) recordPiHostPid(input.pidFile, current.pid)
      if (!stopped) void probe()
    }
    // The code a refusing host names (PI_HOST_DATA_DIRECTORY_NOT_PRIVATE and the like) is kept as
    // why it is not ready, for serve's line and `adea status`; only the code, never the message.
    // A ready host's warnings (a refused turn) say nothing about readiness and are not kept.
    const noteCode = (line: string) => {
      if (stopped || ready) return
      const code = piHostErrorCode(line)
      if (code) notReadyReason = code
    }
    const hostErrorLine = (line: string) => {
      noteCode(line)
      errorLog(line)
    }
    const onLine = (line: string) => {
      if (isPiHostWarningLine(line)) hostErrorLine(line)
      if (input.bundle.storeOwnershipProtocol === 1) {
        try {
          const message = JSON.parse(line) as {
            event?: unknown
            metadata?: { instanceId?: unknown }
          }
          if (
            message?.event === 'pi_host.store.owned' &&
            message.metadata?.instanceId === instanceId
          ) {
            pendingOwnershipNotice = true
            confirmOwnership()
          }
        } catch {
          // Unrelated stdout is handled by the spend-alert parser below.
        }
      }
      const alert = parsePiHostSpendAlert(line)
      if (alert && !stopped) input.onSpendAlert?.(alert)
    }
    try {
      current = spawn(
        // `--no-install`: the bundle is self-contained, so Bun never fetches a package for it.
        [
          input.runtime ?? process.execPath,
          '--no-install',
          '--preload',
          guardPath,
          input.bundle.path,
        ],
        {
          ...env,
          INSTANCE_ID: instanceId,
          // The host is this process's direct child: a wrapper in between would end it at once.
          PI_HOST_PARENT_PID: String(process.pid),
          ...(input.bundle.storeOwnershipProtocol === 1
            ? { PI_HOST_STORE_OWNERSHIP_PROTOCOL: '1' }
            : {}),
        },
        piHostSecrets(
          input.identity,
          input.pairing,
          input.cortana,
          input.bundle.octyMachines === 1 ? input.octyMachines : undefined
        ),
        onLine,
        hostErrorLine
      )
    } catch (error) {
      // Nothing started, so the reservation is released and the start is tried again: a machine
      // out of processes, or an app being replaced by its update, is one for a moment only.
      clearPiHostOwner(input.dataDir, instanceId)
      launchRefused(error)
      return
    }
    child = current
    heldSince = undefined
    if (input.bundle.storeOwnershipProtocol !== 1) {
      if (input.pidFile && current.pid) recordPiHostPid(input.pidFile, current.pid)
      if (current.pid)
        writePiHostOwner(input.dataDir, { instanceId, pid: current.pid, port: input.port })
    }
    generation += 1
    ready = false
    launchedAt = now()
    probeAttempt = 0
    notReadyReason = undefined
    report('running')
    scheduleProbe(READY_PROBE_MS[0])
    if (pendingOwnershipNotice) confirmOwnership()
    if (!ownershipConfirmed) {
      ownershipTimer = setTimer(() => {
        ownershipTimer = undefined
        if (child !== current || stopped || ownershipConfirmed) return
        ownershipTimedOut = true
        ready = false
        clearProbe()
        // An unconfirmed child may still hold the store. Signal it, but only its observed exit
        // permits the ordinary restart path to launch another host.
        report('store_held')
        try {
          current?.kill()
        } catch {
          report('store_held')
        }
      }, PI_HOST_READY_TIMEOUT_MS)
    }
    void current.exited.then(
      (code) => {
        clearPiHostOwner(input.dataDir, instanceId)
        if (child !== current) return
        lastExitCode = code
        clearOwnershipTimer()
        child = undefined
        generation += 1
        ready = false
        clearProbe()
        report('exited')
        if (stopped) return
        // A host that ran for a minute starts the backoff over.
        if (Date.now() - started > 60_000) attempt = 0
        retryLaunch()
      },
      () => {
        // An unobserved process-exit error cannot prove its store is free or safe to restart on.
        if (child !== current) return
        clearOwnershipTimer()
        ready = false
        clearProbe()
        report('store_held')
      }
    )
  }

  const inspectBeforeSpawn = () => {
    if (stopped) return
    const inspection = legacyInspection()
    // A listing of the store's holders runs as a child process; wait for it off the event loop.
    if (inspection instanceof Promise) {
      void inspection.then(afterInspection, () => holdOrRetry())
      return
    }
    afterInspection(inspection)
  }
  const afterInspection = (inspection: LegacyStoreInspection) => {
    if (stopped) return
    if (inspection.status === 'clear') {
      spawnHost()
      return
    }
    if (inspection.status === 'unavailable') {
      // Named in the host's log: a listing that always fails keeps the host from ever starting.
      notReadyReason = `PI_HOST_STORE_INSPECTION_UNAVAILABLE: ${inspection.reason}`
      const remediation =
        inspection.reason === 'lsof_unavailable'
          ? '; check that lsof is installed and available on the service PATH'
          : inspection.reason === 'proc_unavailable'
            ? '; check that /proc is mounted and readable'
            : ''
      errorLog(`${notReadyReason}${remediation}; retrying`)
      holdOrRetry()
      return
    }
    const held = storeHeldBy(inspection.holders.map((holder) => holder.pid))
    void releaseLegacy(inspection).then(
      (clear) => {
        if (stopped) return
        if (!clear) return holdFor(held)
        spawnHost()
      },
      () => holdFor(held)
    )
  }

  const launch = () => {
    timer = undefined
    if (stopped) return
    const owner = readPiHostOwner(input.dataDir)
    if (!owner) {
      inspectBeforeSpawn()
      return
    }
    const held = storeHeldBy([owner.pid])
    void releasePrevious(owner).then(
      (released) => {
        if (stopped) return
        if (!released) return holdFor(held)
        inspectBeforeSpawn()
      },
      () => holdFor(held)
    )
  }

  launch()
  return {
    stop() {
      stopped = true
      ready = false
      clearProbe()
      clearOwnershipTimer()
      if (timer !== undefined) clearTimer(timer)
      const current = child
      if (!current) return Promise.resolve(true)
      if (stopPromise) return stopPromise
      try {
        current.kill()
      } catch {
        // A failed signal never proves that the process or its store is free.
      }
      let timeout: unknown
      const exited = current.exited.then(
        () => true,
        () => false
      )
      const within = (ms: number) =>
        Promise.race([
          exited,
          new Promise<boolean>((resolve) => {
            timeout = setTimer(() => resolve(false), ms)
          }),
        ]).finally(() => {
          if (timeout !== undefined) clearTimer(timeout)
          timeout = undefined
        })
      stopPromise = within(input.shutdownTimeoutMs ?? PI_HOST_SHUTDOWN_TIMEOUT_MS)
        .then((graceful) => {
          if (graceful || !current.forceKill) return graceful
          // A host that ignores SIGTERM would hold its store (and block every relaunch) until it
          // happens to exit: it is killed, and its store is free once the kill is reaped.
          try {
            current.forceKill()
          } catch {
            return false
          }
          return within(PI_HOST_FORCE_KILL_WAIT_MS)
        })
        .finally(() => {
          stopPromise = undefined
        })
      return stopPromise
    },
    ready: () => ready && !stopped,
    notReadyReason: () => (stopped ? undefined : notReadyReason),
    lastExitCode: () => lastExitCode,
    pid: () => child?.pid,
    recheck() {
      if (stopped || !child) return
      ready = false
      void probe()
    },
  }
}

/** Where the host keeps its state for one workspace on this machine. */
export function piHostDataDir(appDataDir: string, controlPlaneWorkspaceId: string): string {
  return join(appDataDir, 'components', 'pi-host', controlPlaneWorkspaceId)
}
