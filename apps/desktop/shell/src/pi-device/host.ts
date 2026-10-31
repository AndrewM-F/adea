// Runs this machine's Pi host: the pinned, digest-verified pi-host bundle on the app's own Bun, on
// loopback only, with its state under the app data directory. Its configuration is public (the
// node's identifiers, Adea's public signing key, the spend cap); its secrets, the node signing
// key, the vault key and the relay keys, go over stdin once and never into the environment or onto
// disk.
//
// The host restarts with capped backoff when it exits, and stops with the shell.
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { buildComponentEnv } from '../supervision/process-adapter'
import { PI_DEVICE_PRINCIPAL_ID } from './assertion'
import type { PiDeviceIdentity } from './identity'
import { PI_DEVICE_LOCAL_KEY_ID } from './local-credentials'
import type { PiDevicePairing } from './pairing'

/** The local spend limits, per workspace, enforced by the host itself. */
export const PI_HOST_SPEND_CAP_USD = '25'
export const PI_HOST_SPEND_ALERT_USD = '10'
const BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 30_000] as const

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
    cloudOrigin: string
    pairing: PiDevicePairing
    localServicePublicKey: string
    inherited?: Record<string, string | undefined>
  }>
): Record<string, string> {
  const { pairing } = input
  return buildComponentEnv(input.inherited ?? (process.env as Record<string, string | undefined>), {
    PI_DURABLE_HOSTED: '1',
    PI_HOST_INITIALIZE_STATE: '1',
    PI_HOST_SECRETS_STDIN: '1',
    CONTROL_PLANE_DATA_DIR: input.dataDir,
    CONTROL_PLANE_BIND_HOST: '127.0.0.1',
    LOCAL_CONTROL_PLANE_PORT: String(input.port),
    PI_HOST_ADEA_ORIGIN: input.cloudOrigin,
    PI_HOST_ADEA_PRINCIPAL_ID: PI_DEVICE_PRINCIPAL_ID,
    PI_HOST_ASSERTION_ISSUER: pairing.assertionIssuer,
    PI_HOST_ASSERTION_KEY_ID: pairing.keyId,
    PI_HOST_CHILD_WORKSPACE_ID: pairing.controlPlaneWorkspaceId,
    PI_HOST_SPEND_CAP_USD,
    PI_HOST_SPEND_ALERT_USD,
    CONTROL_PLANE_SERVICE_AUTH_ISSUER: pairing.serviceTrust.issuer,
    // Adea's key for the calls it relays, and this machine's own for the keys entered here.
    CONTROL_PLANE_SERVICE_AUTH_TRUSTED_KEYS: JSON.stringify([
      { keyId: pairing.serviceTrust.keyId, publicKey: pairing.serviceTrust.publicKey },
      { keyId: PI_DEVICE_LOCAL_KEY_ID, publicKey: input.localServicePublicKey },
    ]),
    CONTROL_PLANE_SERVICE_AUTH_REVOKED_CREDENTIAL_IDS: '[]',
    PI_HOST_RELAY_WORKSPACE_ID: pairing.controlPlaneWorkspaceId,
  })
}

/**
 * The one stdin write: exactly the secrets the host accepts there. The relay fields name this
 * device, the principal it acts for and the primary device key it verifies keyrings against; the
 * primary key is the one this machine pinned, never a newer answer from Adea.
 */
export function piHostSecrets(identity: PiDeviceIdentity, pairing: PiDevicePairing): string {
  return JSON.stringify({
    PI_HOST_ASSERTION_PRIVATE_KEY: identity.signingKey.export({ type: 'pkcs8', format: 'pem' }),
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

export function startPiHost(
  input: Readonly<{
    bundle: PiHostBundle
    dataDir: string
    port: number
    cloudOrigin: string
    pairing: PiDevicePairing
    identity: PiDeviceIdentity
    runtime?: string
    spawn?: PiHostSpawn
    setTimer?: (callback: () => void, ms: number) => unknown
    clearTimer?: (timer: unknown) => void
    onState?: (state: 'running' | 'exited' | 'unverified') => void
  }>
): { stop(): void } {
  const spawn = input.spawn ?? defaultSpawn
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

  const launch = () => {
    timer = undefined
    if (stopped) return
    // Re-verified before every launch: a bundle changed on disk never runs.
    if (!verifyPiHostBundle(input.bundle)) {
      input.onState?.('unverified')
      return
    }
    mkdirSync(input.dataDir, { recursive: true, mode: 0o700 })
    const started = Date.now()
    const current = spawn(
      [input.runtime ?? process.execPath, input.bundle.path],
      env,
      piHostSecrets(input.identity, input.pairing)
    )
    child = current
    input.onState?.('running')
    void current.exited.then(() => {
      if (child !== current) return
      child = undefined
      input.onState?.('exited')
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
      if (timer !== undefined) clearTimer(timer)
      child?.kill()
      child = undefined
    },
  }
}

/** Where the host keeps its state for one workspace on this machine. */
export function piHostDataDir(appDataDir: string, controlPlaneWorkspaceId: string): string {
  return join(appDataDir, 'components', 'pi-host', controlPlaneWorkspaceId)
}
