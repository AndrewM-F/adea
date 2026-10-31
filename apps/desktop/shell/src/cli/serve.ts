// `adea serve`: this machine's durable Pi agent, headless. It is the desktop app's own Pi device
// (pi-device/index.ts) composed without a window: pair to the chosen workspace as a runtime node,
// run the pinned Pi host on loopback, and hold the relay Adea routes the workspace's Pi turns
// through. Provider keys and turns stay on the machine.
//
// Nothing listens beyond loopback. Browsers and phones reach this machine only through the
// end-to-end encrypted relay, and only once a primary device approved their session key. When this
// machine is the primary device, the approval is the operator's: the request waits in
// `relay-approvals.json` until `adea sessions approve <code>` (or `deny`) answers it, after the
// operator compared both codes.
import { hostname } from 'node:os'

import type { VaultKeyStore } from '../dev-runtime/vault'
import { createPiDeviceManager, PI_HOST_DEFAULT_PORT, type PiDeviceStatus } from '../pi-device'
import type { PiHostBundle } from '../pi-device/host'
import type { RelaySessionApprovalPrompt } from '../pi-device/relay-keyring'
import {
  CLI_SHELL_ORIGIN,
  createCliSessionBroker,
  liveCliSession,
  refreshCliSession,
} from './sign-in'
import {
  readCliConfig,
  readRelayApprovals,
  writeRelayApprovals,
  writeServeStatus,
  type CliServeStatus,
} from './state'

/** How long a session request waits for the operator before it is declined. */
export const RELAY_APPROVAL_WAIT_MS = 120_000
/** How often serve re-checks the session, the chosen workspace and the host. */
export const SERVE_RECONCILE_MS = 30_000
/** How often serve refreshes (and so rotates) the desktop session. */
export const SESSION_REFRESH_MS = 12 * 60 * 60_000

type Timer = ReturnType<typeof setInterval>

/**
 * Waits for the operator's decision on one session request. The request is listed for
 * `adea sessions` and announced on stderr with both codes; no answer in time declines it, and the
 * browser can ask again.
 */
export function createOperatorApproval(
  input: Readonly<{
    dataDir: string
    log: (line: string) => void
    waitMs?: number
    pollMs?: number
    sleep?: (ms: number) => Promise<void>
    now?: () => number
  }>
): (prompt: RelaySessionApprovalPrompt) => Promise<boolean> {
  const waitMs = input.waitMs ?? RELAY_APPROVAL_WAIT_MS
  const pollMs = input.pollMs ?? 1_000
  const sleep = input.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const now = input.now ?? Date.now
  const settle = (code: string) => {
    const file = readRelayApprovals(input.dataDir)
    const decision = file.decisions[code]
    writeRelayApprovals(input.dataDir, {
      pending: file.pending.filter((entry) => entry.sessionFingerprint !== code),
      decisions: Object.fromEntries(Object.entries(file.decisions).filter(([key]) => key !== code)),
    })
    return decision === 'approve'
  }
  return async (prompt) => {
    const code = prompt.sessionFingerprint
    const file = readRelayApprovals(input.dataDir)
    writeRelayApprovals(input.dataDir, {
      pending: [
        ...file.pending.filter((entry) => entry.sessionFingerprint !== code),
        {
          label: prompt.label,
          sessionFingerprint: code,
          deviceFingerprint: prompt.deviceFingerprint,
          requestedAt: prompt.requestedAt,
        },
      ],
      decisions: file.decisions,
    })
    input.log(
      `"${prompt.label}" asks to run work on your machines. Approve only if that ` +
        `${prompt.kind === 'device' ? 'machine' : 'session'} shows ` +
        `${code} and shows this machine's code ${prompt.deviceFingerprint}: ` +
        `adea sessions approve ${code}   (or: adea sessions deny ${code})`
    )
    const deadline = now() + waitMs
    while (now() < deadline) {
      if (readRelayApprovals(input.dataDir).decisions[code] !== undefined) return settle(code)
      await sleep(pollMs)
    }
    settle(code)
    input.log(`the session request ${code} was not answered in time and was declined`)
    return false
  }
}

export type ServeOptions = Readonly<{
  dataDir: string
  cloudOrigin: string
  store: VaultKeyStore
  bundle: PiHostBundle | undefined
  softwareVersion: string
  port?: number
  displayName?: string
  /**
   * The executable that runs the pi-host bundle. A packaged CLI names the Bun shipped beside it;
   * omitted, the Pi device uses this process's own runtime.
   */
  runtime?: string
  log?: (line: string) => void
  fetchImpl?: typeof fetch
  /** Seams for tests: the desktop's own starters are used otherwise. */
  start?: Parameters<typeof createPiDeviceManager>[0]['start']
  now?: () => number
}>

export type ServeHandle = Readonly<{
  /** Resolves with each reconcile's status. */
  reconcile(): Promise<PiDeviceStatus>
  refreshSession(): Promise<string>
  stop(): void
}>

/** Composes the Pi device and keeps it reconciled until stopped. */
export function startServe(options: ServeOptions): ServeHandle {
  const log = options.log ?? ((line: string) => console.error(`adea: ${line}`))
  const port = options.port ?? PI_HOST_DEFAULT_PORT
  const now = options.now ?? Date.now
  const startedAt = new Date(now()).toISOString()
  let lastStatus: string = 'starting'
  const report = (status: string) => {
    const changed = status !== lastStatus
    lastStatus = status
    const record: CliServeStatus = {
      pid: process.pid,
      status,
      workspaceId: readCliConfig(options.dataDir).workspaceId ?? null,
      hostPort: port,
      startedAt,
      updatedAt: new Date(now()).toISOString(),
    }
    writeServeStatus(options.dataDir, record)
    if (changed) log(serveStatusLine(status))
  }

  const manager = createPiDeviceManager({
    dataDir: options.dataDir,
    cloudOrigin: options.cloudOrigin,
    shellOrigin: CLI_SHELL_ORIGIN,
    credentialStore: options.store,
    bundle: options.bundle,
    readSession: () => liveCliSession(options.store, now()),
    currentWorkspaceId: () => readCliConfig(options.dataDir).workspaceId,
    displayName: options.displayName ?? hostname(),
    platform: `${process.platform}-${process.arch}`,
    softwareVersion: options.softwareVersion,
    port,
    ...(options.runtime ? { runtime: options.runtime } : {}),
    onStatus: report,
    confirmRelaySession: createOperatorApproval({ dataDir: options.dataDir, log }),
    fetchImpl: options.fetchImpl,
    start: options.start,
  })

  const refreshSession = async () => {
    const result = await refreshCliSession({
      cloudOrigin: options.cloudOrigin,
      store: options.store,
      broker: createCliSessionBroker(options.cloudOrigin, options.fetchImpl),
    })
    if (result === 'refused') log('the cloud refused to refresh the session; run adea login')
    return result
  }

  report('starting')
  const timers: Timer[] = [
    setInterval(() => void manager.reconcile(), SERVE_RECONCILE_MS),
    setInterval(() => void refreshSession().then(() => manager.reconcile()), SESSION_REFRESH_MS),
  ]
  void manager.reconcile()

  return {
    reconcile: () => manager.reconcile(),
    refreshSession,
    stop() {
      for (const timer of timers) clearInterval(timer)
      manager.stop()
      report('stopped')
    },
  }
}

/** One line per status change, saying what the operator can do about it. */
export function serveStatusLine(status: string): string {
  switch (status) {
    case 'starting':
      return 'starting this machine’s Pi agent'
    case 'running':
      return 'this machine’s Pi agent is running and paired; it is reachable through the relay'
    case 'host_starting':
      return 'paired; waiting for this machine’s Pi host to report ready'
    case 'host_not_ready':
      return 'not serving: this machine’s Pi host is up but not ready (its store may be damaged); requests are refused until it is'
    case 'idle':
      return 'not serving: sign in with adea login and choose a workspace with adea workspace use <id>'
    case 'stopped':
      return 'stopped'
    case 'no_bundle':
      return 'not serving: this install has no verified Pi host bundle'
    case 'insecure_cloud':
      return 'not serving: the cloud origin is not https'
    case 'credential_store_unavailable':
      return 'not serving: the secret store could not hold this machine’s key'
    case 'relay_primary_changed':
      return 'not serving: the workspace’s primary device changed since this machine paired; re-pair deliberately'
    case 'pairing_revoked':
      return 'not serving: this machine was revoked in Settings › Connections'
    default:
      return status.startsWith('pairing_')
        ? `not serving: pairing failed (${status.slice('pairing_'.length)}); retrying`
        : status
  }
}
