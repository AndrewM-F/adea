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
// beside the store; before the first launch an instance still answering /health with that id holds
// the store, so it is stopped and waited for, and nothing starts while it keeps answering. Hosts
// left by builds that never wrote that record are found by what they hold (legacy-host.ts): only an
// orphan that has this store open, runs the Pi host bundle and answers /health is stopped.
import { createHash, randomUUID } from 'node:crypto'
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'

import type { CortanaWorkspaceAccess } from '../cortana-add-on/host'
import { buildComponentEnv } from '../supervision/process-adapter'
import { piHostAssertionIssuer } from './assertion'
import {
  confirmLegacyPiHosts,
  findLegacyPiHostCandidates,
  healthInstanceId,
  type LegacyPiHost,
  type LegacyPiHostCandidate,
} from './legacy-host'
import { recordPiHostPid } from './stale-host'
import type { PiDeviceIdentity } from './identity'
import { PI_DEVICE_LOCAL_KEY_ID } from './local-credentials'
import type { PiDevicePairing } from './pairing'

/** The local spend limits, per workspace, enforced by the host itself. */
export const PI_HOST_SPEND_CAP_USD = '25'
export const PI_HOST_SPEND_ALERT_USD = '10'
const BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 30_000] as const
/** A launched host not ready within this long is reported not ready; it keeps being polled. */
export const PI_HOST_READY_TIMEOUT_MS = 30_000
/** How often a ready host is asked again. */
export const PI_HOST_READY_RECHECK_MS = 10_000
const READY_PROBE_MS = [100, 250, 500, 1_000, 2_000, 5_000] as const
const READY_PROBE_TIMEOUT_MS = 2_000

/** The machine kinds the Pi host's decision layer knows. */
export type PiHostMachine = 'desktop' | 'vps'

export type PiHostBundle = Readonly<{
  path: string
  sha256: string
  /** The Control Plane release the pinned bundle came from; the host reports it as its version. */
  release?: string
}>

/**
 * Preloaded into the host: once the shell that started it is gone (the host is reparented), it
 * sends itself SIGTERM, so the host's own graceful shutdown closes the store. Never keeps it alive.
 */
export const PI_HOST_PARENT_GUARD_SOURCE = `const parent = process.ppid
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
    const value = JSON.parse(readFileSync(piHostOwnerPath(dataDir), 'utf8')) as Record<
      string,
      unknown
    >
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

function writePiHostOwner(dataDir: string, owner: PiHostOwner): void {
  try {
    writeFileSync(piHostOwnerPath(dataDir), JSON.stringify(owner), { mode: 0o600 })
  } catch {
    // Without the record a later launch cannot stop this instance; the parent guard still does.
  }
}

function clearPiHostOwner(dataDir: string, instanceId: string): void {
  if (readPiHostOwner(dataDir)?.instanceId !== instanceId) return
  try {
    rmSync(piHostOwnerPath(dataDir), { force: true })
  } catch {
    // A stale record is checked against /health before it is ever acted on.
  }
}

/** How long a previous instance gets to exit after SIGTERM before the store counts as held. */
export const PI_HOST_PREVIOUS_STOP_MS = 10_000
const PREVIOUS_POLL_MS = 250

/** True only when the file on disk is exactly the pinned bundle. */
export function verifyPiHostBundle(bundle: PiHostBundle): boolean {
  if (!/^[0-9a-f]{64}$/.test(bundle.sha256)) return false
  try {
    return createHash('sha256').update(readFileSync(bundle.path)).digest('hex') === bundle.sha256
  } catch {
    return false
  }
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
    inherited?: Record<string, string | undefined>
  }>
): Record<string, string> {
  const { pairing, cortana } = input
  return buildComponentEnv(input.inherited ?? (process.env as Record<string, string | undefined>), {
    PI_DURABLE_HOSTED: '1',
    PI_HOST_MACHINE: input.machine ?? 'desktop',
    PI_HOST_INITIALIZE_STATE: '1',
    PI_HOST_SECRETS_STDIN: '1',
    CONTROL_PLANE_DATA_DIR: input.dataDir,
    CONTROL_PLANE_BIND_HOST: '127.0.0.1',
    LOCAL_CONTROL_PLANE_PORT: String(input.port),
    PI_HOST_CHILD_WORKSPACE_ID: pairing.controlPlaneWorkspaceId,
    PI_HOST_SPEND_CAP_USD,
    PI_HOST_SPEND_ALERT_USD,
    // Only this machine signs the calls its Pi host takes directly: the keys entered here. Every
    // other caller reaches it through the end-to-end relay.
    CONTROL_PLANE_SERVICE_AUTH_ISSUER: piHostAssertionIssuer(pairing),
    CONTROL_PLANE_SERVICE_AUTH_TRUSTED_KEYS: JSON.stringify([
      { keyId: PI_DEVICE_LOCAL_KEY_ID, publicKey: input.localServicePublicKey },
    ]),
    CONTROL_PLANE_SERVICE_AUTH_REVOKED_CREDENTIAL_IDS: '[]',
    PI_HOST_RELAY_WORKSPACE_ID: pairing.controlPlaneWorkspaceId,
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
  cortana?: CortanaWorkspaceAccess
): string {
  return JSON.stringify({
    CONTROL_PLANE_SECRET_ENCRYPTION_KEY: identity.hostSecret,
    PI_HOST_RELAY_DEVICE_ID: pairing.runtimeNodeRefId,
    PI_HOST_RELAY_PRINCIPAL_ID: pairing.relay.principalId,
    PI_HOST_RELAY_SIGNING_SEED: identity.relaySecrets.signingSeed,
    PI_HOST_RELAY_ENCRYPTION_PRIVATE_KEY: identity.relaySecrets.encryptionPrivateKey,
    PI_HOST_RELAY_PRIMARY_DEVICE_ID: pairing.relay.primaryDeviceId,
    PI_HOST_RELAY_PRIMARY_SIGNING_PUBLIC_KEY: pairing.relay.primarySigningPublicKey,
    // The Pi host derives each workspace content key version from this root, to open sealed
    // prompts and seal answers. It is the primary device's own root.
    PI_HOST_RELAY_CONTENT_KEY_SEED: identity.contentKeySeed,
    // While the Cortana add-on runs: the workspace agent's raw bearer token for its loopback
    // context lane. Absent otherwise.
    ...(cortana ? { CORTANA_CONTEXT_TOKEN: cortana.agentToken } : {}),
  })
}

/** The part of a child process the supervisor uses. */
export type PiHostProcess = Readonly<{ exited: Promise<number>; kill(): void; pid?: number }>
export type PiHostSpawn = (
  argv: string[],
  env: Record<string, string>,
  stdin: string,
  /** Called with each complete line the host writes to stdout. */
  onLine?: (line: string) => void,
  /** Called with each complete line the host writes to stderr. */
  onErrorLine?: (line: string) => void
) => PiHostProcess

/** Where a host's stderr is kept, beside its store; one older file is kept as `.1`. */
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

/** Drains a stdout stream, handing each bounded complete line on; always reads to the end. */
async function pumpLines(
  stream: ReadableStream<Uint8Array>,
  onLine: (line: string) => void
): Promise<void> {
  const decoder = new TextDecoder()
  let pending = ''
  let overflow = false
  const take = (text: string) => {
    for (const char of text) {
      if (char === '\n') {
        if (!overflow) onLine(pending)
        pending = ''
        overflow = false
      } else if (!overflow) {
        pending += char
        if (pending.length > PI_HOST_MAX_LINE_BYTES) {
          pending = ''
          overflow = true
        }
      }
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
  if (onLine) void pumpLines(child.stdout as ReadableStream<Uint8Array>, onLine)
  if (onErrorLine) void pumpLines(child.stderr as ReadableStream<Uint8Array>, onErrorLine)
  return { exited: child.exited, kill: () => child.kill('SIGTERM'), pid: child.pid }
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
  /** A previous instance on this store still answers after SIGTERM; nothing else starts on it. */
  | 'store_held'

export type PiHostHandle = Readonly<{
  stop(): void
  /** True only while the current process's last GET /ready answered 200. */
  ready(): boolean
  /** A call to the host failed: not ready until GET /ready answers 200 again. */
  recheck(): void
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
    /** The Cortana add-on's lane for this workspace, while the add-on runs. */
    cortana?: CortanaWorkspaceAccess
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
    /** Each line the host writes to stderr; a redacted local log beside the store by default. */
    errorLog?: (line: string) => void
    /** Signals a previous instance proven alive by its /health instance id; process.kill by default. */
    signal?: (pid: number, signal: 'SIGTERM') => void
    /**
     * Orphaned hosts from builds that never wrote the owner record (process checks only; /health
     * is asked here); legacy-host.ts by default.
     */
    legacyHosts?: (dataDir: string, bundlePath: string) => readonly LegacyPiHostCandidate[]
  }>
): PiHostHandle {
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
  // The host's stderr is the only place a refused inference names its code; it stays on this machine.
  const errorLog = input.errorLog ?? piHostLogWriter(piHostLogPath(input.dataDir))
  const guardPath = piHostParentGuardPath(input.dataDir)
  let previousChecked = false
  let child: PiHostProcess | undefined
  let timer: unknown
  let attempt = 0
  let stopped = false
  // Readiness of the current process; a probe answering for an older one is dropped.
  let ready = false
  let reported: PiHostState | undefined
  let generation = 0
  let launchedAt = 0
  let probeTimer: unknown
  let probeAttempt = 0
  let probing: number | undefined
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
  const scheduleProbe = (ms: number) => {
    clearProbe()
    probeTimer = setTimer(() => {
      probeTimer = undefined
      void probe()
    }, ms)
  }
  const probe = async () => {
    const current = generation
    if (stopped || !child || probing === current) return
    probing = current
    let answered = false
    try {
      const response = await doFetch(readyUrl, {
        redirect: 'manual',
        signal: AbortSignal.timeout(READY_PROBE_TIMEOUT_MS),
      })
      answered = response.status === 200
      await response.arrayBuffer().catch(() => undefined)
    } catch {
      answered = false
    }
    if (probing === current) probing = undefined
    if (stopped || current !== generation) return
    if (answered) {
      ready = true
      probeAttempt = 0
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
  /**
   * Stops the instance a previous shell left on this store. A pid alone is never acted on: only an
   * instance answering /health with the id this shell's predecessor gave it is signalled, and a
   * live process's pid cannot have been reused. True when the store is free.
   */
  const releasePrevious = async (owner: PiHostOwner): Promise<boolean> => {
    if (!(await previousAnswers(owner))) {
      clearPiHostOwner(input.dataDir, owner.instanceId)
      return true
    }
    try {
      signal(owner.pid, 'SIGTERM')
    } catch {
      // Already gone between the answer and the signal; the poll below confirms it.
    }
    const deadline = now() + PI_HOST_PREVIOUS_STOP_MS
    while (now() < deadline) {
      await sleep(PREVIOUS_POLL_MS)
      if (stopped) return false
      if (!(await previousAnswers(owner))) {
        clearPiHostOwner(input.dataDir, owner.instanceId)
        return true
      }
    }
    return false
  }

  const findLegacy =
    input.legacyHosts ??
    ((dataDir: string, bundlePath: string) => findLegacyPiHostCandidates({ dataDir, bundlePath }))
  const legacyCandidates = (): readonly LegacyPiHostCandidate[] => {
    try {
      return findLegacy(input.dataDir, input.bundle.path)
    } catch {
      return []
    }
  }
  /**
   * Stops orphaned hosts that older builds left on this store (they never wrote the owner record).
   * Each must hold this store with its shell gone and run the Pi host bundle (legacy-host.ts), and
   * answer /health here, before it is signalled. It counts as gone once its port no longer answers
   * with the same instance id. True when the store is free.
   */
  const releaseLegacy = async (candidates: readonly LegacyPiHostCandidate[]): Promise<boolean> => {
    let hosts: LegacyPiHost[] = await confirmLegacyPiHosts(
      candidates,
      doFetch,
      READY_PROBE_TIMEOUT_MS
    )
    if (stopped) return false
    for (const host of hosts) {
      try {
        signal(host.pid, 'SIGTERM')
      } catch {
        // Already gone; the poll below confirms it.
      }
    }
    const deadline = now() + PI_HOST_PREVIOUS_STOP_MS
    while (hosts.length > 0 && now() < deadline) {
      await sleep(PREVIOUS_POLL_MS)
      if (stopped) return false
      const still: LegacyPiHost[] = []
      for (const host of hosts) {
        if (
          (await healthInstanceId(doFetch, host.port, READY_PROBE_TIMEOUT_MS)) === host.instanceId
        )
          still.push(host)
      }
      hosts = still
    }
    return hosts.length === 0
  }
  const holdOrRetry = (free: boolean) => {
    if (stopped) return
    if (!free) {
      report('store_held')
      // Asked again later: the person may stop it, or it may finish shutting down.
      timer = setTimer(launch, BACKOFF_MS[BACKOFF_MS.length - 1]!)
      return
    }
    previousChecked = true
    launch()
  }

  const launch = () => {
    timer = undefined
    if (stopped) return
    if (!previousChecked) {
      const owner = readPiHostOwner(input.dataDir)
      if (owner) {
        void releasePrevious(owner).then((free) => {
          if (stopped) return
          if (!free) return holdOrRetry(false)
          const candidates = legacyCandidates()
          if (candidates.length === 0) return holdOrRetry(true)
          void releaseLegacy(candidates).then(holdOrRetry)
        })
        return
      }
      const candidates = legacyCandidates()
      if (candidates.length > 0) {
        void releaseLegacy(candidates).then(holdOrRetry)
        return
      }
      previousChecked = true
    }
    // Re-verified before every launch: a bundle changed on disk never runs.
    if (!verifyPiHostBundle(input.bundle)) {
      report('unverified')
      return
    }
    mkdirSync(input.dataDir, { recursive: true, mode: 0o700 })
    try {
      writeFileSync(guardPath, PI_HOST_PARENT_GUARD_SOURCE, { mode: 0o600 })
    } catch {
      // Without its guard the host would outlive a shell that ends abruptly: do not start one.
      report('unverified')
      return
    }
    const started = Date.now()
    const instanceId = randomUUID()
    const current = spawn(
      [input.runtime ?? process.execPath, '--preload', guardPath, input.bundle.path],
      { ...env, INSTANCE_ID: instanceId },
      piHostSecrets(input.identity, input.pairing, input.cortana),
      input.onSpendAlert
        ? (line) => {
            const alert = parsePiHostSpendAlert(line)
            if (alert && !stopped) input.onSpendAlert?.(alert)
          }
        : undefined,
      errorLog
    )
    child = current
    if (input.pidFile && current.pid) recordPiHostPid(input.pidFile, current.pid)
    if (current.pid)
      writePiHostOwner(input.dataDir, { instanceId, pid: current.pid, port: input.port })
    generation += 1
    ready = false
    launchedAt = now()
    probeAttempt = 0
    report('running')
    scheduleProbe(READY_PROBE_MS[0])
    void current.exited.then(() => {
      clearPiHostOwner(input.dataDir, instanceId)
      if (child !== current) return
      child = undefined
      generation += 1
      ready = false
      clearProbe()
      report('exited')
      if (stopped) return
      // A host that ran for a minute starts the backoff over.
      if (Date.now() - started > 60_000) attempt = 0
      const delay = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)]!
      attempt += 1
      timer = setTimer(launch, delay)
    })
  }

  launch()
  return {
    stop() {
      stopped = true
      ready = false
      clearProbe()
      if (timer !== undefined) clearTimer(timer)
      child?.kill()
      child = undefined
    },
    ready: () => ready && !stopped,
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
