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
    /** The Cortana add-on's lane for this workspace, while the add-on runs. */
    cortana?: CortanaWorkspaceAccess
    inherited?: Record<string, string | undefined>
  }>
): Record<string, string> {
  const { pairing, cortana } = input
  return buildComponentEnv(input.inherited ?? (process.env as Record<string, string | undefined>), {
    PI_DURABLE_HOSTED: '1',
    // This machine is a desktop; the host requires the machine kind.
    PI_HOST_MACHINE: 'desktop',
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
    CONTROL_PLANE_SERVICE_AUTH_ISSUER: pairing.assertionIssuer,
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
export type PiHostProcess = Readonly<{ exited: Promise<number>; kill(): void }>
export type PiHostSpawn = (
  argv: string[],
  env: Record<string, string>,
  stdin: string
) => PiHostProcess

function defaultSpawn(argv: string[], env: Record<string, string>, stdin: string): PiHostProcess {
  const child = Bun.spawn(argv, { env, stdin: 'pipe', stdout: 'ignore', stderr: 'ignore' })
  child.stdin.write(stdin)
  void child.stdin.end()
  return { exited: child.exited, kill: () => child.kill('SIGTERM') }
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
      piHostSecrets(input.identity, input.pairing, input.cortana)
    )
    child = current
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
