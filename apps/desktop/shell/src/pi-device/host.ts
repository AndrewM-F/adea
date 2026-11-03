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
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { CortanaWorkspaceAccess } from '../cortana-add-on/host'
import { buildComponentEnv } from '../supervision/process-adapter'
import { piHostAssertionIssuer } from './assertion'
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

export type PiHostBundle = Readonly<{ path: string; sha256: string }>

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
    // The co-located Cortana add-on: the host reads context straight from it on loopback. The
    // lane coordinates are public; its token goes over stdin with the other secrets.
    ...(cortana
      ? {
          CORTANA_CONTEXT_ENDPOINT: cortana.contextEndpoint,
          CORTANA_CONTEXT_PRINCIPAL_REF: cortana.principalRef,
          CORTANA_CONTEXT_PROJECT_REF: cortana.projectId,
          CORTANA_CONTEXT_SCOPE_DIGEST: cortana.scopeDigest,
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
  onLine?: (line: string) => void
) => PiHostProcess

/** The longest stdout line kept; a longer one is dropped whole, so a noisy host cannot grow memory. */
const PI_HOST_MAX_LINE_BYTES = 8192

/**
 * The host's spend alert: its committed spend plus the turn being admitted reached the alert line.
 * Amounts are micro-USD integers, as the host logs them.
 */
export type PiHostSpendAlert = Readonly<{
  at: string
  committedMicrounits: number
  requestedMicrounits: number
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
  const committedMicrounits = amount('committedMicrounits')
  const requestedMicrounits = amount('requestedMicrounits')
  const capMicrounits = amount('capMicrounits')
  const alertMicrounits = amount('alertMicrounits')
  if (
    committedMicrounits === null ||
    requestedMicrounits === null ||
    capMicrounits === null ||
    alertMicrounits === null
  ) {
    return null
  }
  const at = typeof record['timestamp'] === 'string' ? record['timestamp'] : ''
  return { at, committedMicrounits, requestedMicrounits, capMicrounits, alertMicrounits }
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
  onLine?: (line: string) => void
): PiHostProcess {
  const child = Bun.spawn(argv, {
    env,
    stdin: 'pipe',
    stdout: onLine ? 'pipe' : 'ignore',
    stderr: 'ignore',
  })
  child.stdin.write(stdin)
  void child.stdin.end()
  if (onLine) void pumpLines(child.stdout as ReadableStream<Uint8Array>, onLine)
  return { exited: child.exited, kill: () => child.kill('SIGTERM'), pid: child.pid }
}

/**
 * `running` is a launched process not yet ready; `ready` and `not_ready` are what its GET /ready
 * answers; `not_ready` once a ready host stops answering 200, or a new one is not ready in time.
 */
export type PiHostState = 'running' | 'ready' | 'not_ready' | 'exited' | 'unverified'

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
    /** Where the running host's pid is recorded, so a later start can stop a leftover one. */
    pidFile?: string
    /** The host reported its spend crossing the alert line. */
    onSpendAlert?: (alert: PiHostSpendAlert) => void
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

  const launch = () => {
    timer = undefined
    if (stopped) return
    // Re-verified before every launch: a bundle changed on disk never runs.
    if (!verifyPiHostBundle(input.bundle)) {
      report('unverified')
      return
    }
    mkdirSync(input.dataDir, { recursive: true, mode: 0o700 })
    const started = Date.now()
    const current = spawn(
      [input.runtime ?? process.execPath, input.bundle.path],
      env,
      piHostSecrets(input.identity, input.pairing, input.cortana),
      input.onSpendAlert
        ? (line) => {
            const alert = parsePiHostSpendAlert(line)
            if (alert && !stopped) input.onSpendAlert?.(alert)
          }
        : undefined
    )
    child = current
    if (input.pidFile && current.pid) recordPiHostPid(input.pidFile, current.pid)
    generation += 1
    ready = false
    launchedAt = now()
    probeAttempt = 0
    report('running')
    scheduleProbe(READY_PROBE_MS[0])
    void current.exited.then(() => {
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
