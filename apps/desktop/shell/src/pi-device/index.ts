// The machine's durable Pi agent. It always runs its own Pi host on loopback, on a device-local
// pairing that needs no account. While the desktop is signed in and a cloud workspace is selected,
// this machine pairs to that workspace as a runtime node instead and holds the relay socket Adea
// routes that workspace's Pi turns through. Turns, tools and model keys stay on the machine; Adea
// only routes.
//
// It reconciles on every sign-in or workspace change: the same session and workspace keep what is
// running, anything else stops it before the next one starts. A machine that cannot pair, has no
// verified bundle, or targets a non-https cloud runs nothing and says why, once per reconcile.
//
// A started host is available only while its GET /ready answers 200 (host.ts). Until then, and
// whenever it stops answering, the status says so and the relay and the local key calls refuse
// with pi_device_unavailable rather than reaching the host or falling back to the cloud.
import { createServer } from 'node:net'
import { join } from 'node:path'

import { createRelayApprovalPoll } from './relay-approval-poll'

import type {
  DesktopSessionCredential,
  DesktopSessionLoader,
} from '../dev-runtime/channel/identity'
import type { CortanaWorkspaceAccess } from '../cortana-add-on/host'
import type { VaultKeyStore } from '../dev-runtime/vault'
import {
  startPiHost,
  type PiHostSpendAlert,
  piHostDataDir,
  verifyPiHostBundle,
  type PiHostBundle,
  type PiHostHandle,
  type PiHostMachine,
  type PiHostState,
} from './host'
import { hostContentKeyWrapsPath, isNonPrimary, keepHostContentKeyWraps } from './host-content-keys'
import { reapStalePiHost } from './stale-host'
import { derivePiDeviceIdentity, loadPiDeviceSeed } from './identity'
import type { PiDeviceLocalHost } from './local-credentials'
import { deriveLocalPiDevicePairing } from './local-pairing'
import { pairPiDevice, PiDevicePairingError } from './pairing'
import piHostPin from './pi-host-pin.json'
import { startPiDeviceRelay } from './relay-client'
import {
  answerRelaySessionApprovals,
  approvedOwnSessionPrimary,
  publishPrimaryRelayKeyring,
  relayDeviceEnrolled,
  requestRelayDeviceApproval,
  type RelayApprovalDecision,
  type RelayDeviceApprovalRequest,
  revokeDepartedMembers,
  type RelaySessionApprovalPrompt,
} from './relay-keyring'
import { pinRelayPrimary } from './relay-pin'
import type { startPiDeviceSync } from './sync'
import type { HarnessSessionAccess } from './sync/harness-sessions'
import type { PiDeviceSyncHandle } from './sync/surface'

/**
 * The pi-host bundle this app version runs, pinned (pi-host-pin.json) by the Control Plane release
 * it was attached to and its sha256; the desktop build stages exactly that file into the app. Null
 * until the first release carrying the bundle is pinned; a development run may name a bundle and
 * digest with ADEA_PI_HOST_BUNDLE and ADEA_PI_HOST_BUNDLE_SHA256.
 */
export const PI_HOST_BUNDLE_PIN = readPiHostBundlePin(piHostPin)

/** The pin, only when it names a workspace release and a sha256; anything else pins nothing. */
export function readPiHostBundlePin(
  value: unknown
): Readonly<{ release: string; sha256: string; storeOwnershipProtocol?: 1 }> | null {
  const { release, sha256, storeOwnershipProtocol } = (value ?? {}) as {
    release?: unknown
    sha256?: unknown
    storeOwnershipProtocol?: unknown
  }
  if (
    typeof release !== 'string' ||
    !/^workspace-v\d+\.\d+\.\d+$/.test(release) ||
    typeof sha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(sha256) ||
    (storeOwnershipProtocol !== undefined && storeOwnershipProtocol !== 1)
  )
    return null
  return Object.freeze({
    release,
    sha256,
    ...(storeOwnershipProtocol === 1 ? { storeOwnershipProtocol: 1 as const } : {}),
  })
}

export const PI_HOST_DEFAULT_PORT = 3210

const listenOnLoopback = (candidate: number) =>
  new Promise<number | undefined>((resolve) => {
    const server = createServer()
    server.once('error', () => resolve(undefined))
    server.listen(candidate, '127.0.0.1', () => {
      const address = server.address()
      const bound = typeof address === 'object' && address ? address.port : undefined
      server.close(() => resolve(bound))
    })
  })

/** The preferred loopback port when it is free, otherwise one the system hands out. */
export async function freeLoopbackPort(preferred: number): Promise<number> {
  return (await listenOnLoopback(preferred)) ?? (await listenOnLoopback(0)) ?? preferred
}

export type PiDeviceRelayAdmission = 'local' | 'paired' | 'update_required'

export type PiDeviceStatus =
  | 'idle'
  | 'running'
  /** The host was launched or is being re-checked, and GET /ready has not yet answered 200. */
  | 'host_starting'
  /** The host is up but GET /ready refuses (a damaged store fails closed there), or it exited. */
  | 'host_not_ready'
  /** The store's owner record does not parse; nothing starts until the person removes it. */
  | 'host_owner_record_malformed'
  | 'no_bundle'
  | 'insecure_cloud'
  | 'credential_store_unavailable'
  | 'relay_primary_changed'
  | `pairing_${PiDevicePairingError['code']}`

/** How often the primary device looks for sessions waiting on its approval. */
export const RELAY_APPROVAL_POLL_MS = 5_000
/** How often a machine not yet on the keyring checks, and asks the primary device to add it. */
export const RELAY_ENROLLMENT_POLL_MS = 10_000
/** How often the primary device checks for members who left, to revoke their keys. */
export const RELAY_MEMBERSHIP_POLL_MS = 60_000
/**
 * How often a running machine asks Adea again whether it may still pair. A machine that was
 * current when it started stops serving once the minimum version passes it, or once it is revoked,
 * without waiting for a restart. An unreachable answer never stops it.
 */
export const PAIRING_RECHECK_MS = 60 * 60_000

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** Host states Start replaces with a fresh host: it exited, or it never became ready. */
const STOPPED_HOST_STATES: ReadonlySet<PiHostState> = new Set(['exited', 'not_ready', 'unverified'])

export type PiDevicePendingEnrollment = Readonly<{
  code: string
  expiresAt: string
  denied?: true
  deviceId?: string
}>

export function createPiDeviceManager(
  options: Readonly<{
    dataDir: string
    cloudOrigin: string
    shellOrigin: string
    credentialStore: VaultKeyStore
    bundle: PiHostBundle | undefined
    /** The canonical Keychain-backed session; a throw means the store failed and the manager fails
     *  closed rather than falling back to device-local mode. */
    readSession: DesktopSessionLoader
    currentWorkspaceId: () => string | undefined
    /**
     * The workspace id the Dev Runtime scope holds, which a device-local host answers for when no
     * hosted workspace is selected (a guest or device-local identity). Defaults to none.
     */
    localWorkspaceId?: () => string | undefined
    displayName: string
    platform: string
    softwareVersion: string
    port?: number
    /** What this machine is; the desktop unless a headless `adea serve` machine says `vps`. */
    machine?: PiHostMachine
    now?: () => number
    /**
     * The Cortana add-on's lane for a workspace while the add-on runs. The host is pointed at it
     * and given its agent token; a change of either restarts the host on the next reconcile.
     */
    cortanaLane?: (workspaceId: string) => CortanaWorkspaceAccess | undefined
    /** The executable that runs the pi-host bundle; this process's own Bun when not named. */
    runtime?: string
    /**
     * Each reconcile's status, and each later change of the running host's readiness. For
     * `host_not_ready`, `reason` is the code the host named for not starting, when it named one.
     */
    onStatus?: (status: PiDeviceStatus, reason?: string) => void
    /**
     * Asks this machine's person whether to let a browser or phone session send commands, after
     * comparing both fingerprints. Without it the primary device approves nothing.
     */
    confirmRelaySession?: (prompt: RelaySessionApprovalPrompt) => Promise<RelayApprovalDecision>
    /**
     * Whether the person is at the app window, where they answer those prompts. While they are not,
     * an idle approval round waits longer (relay-approval-poll.ts); `wakeRelayApprovals` runs one
     * at once when they come back. Always, when there is no window.
     */
    relayAttended?: () => boolean
    /**
     * The encrypted synced folder (adea-ai/adea#1866); off unless a folder is named. A function is
     * read on every reconcile, so turning sync on or off, or moving the folder, takes effect on the
     * next reconcile without restarting the host or the relay.
     */
    deviceSync?: Readonly<{ root: string }> | (() => Readonly<{ root: string }> | undefined)
    /** The Dev runtime's harness sessions, which the synced folder adds to session history. */
    harnessSessions?: () => HarnessSessionAccess | undefined
    /**
     * A machine that is not the workspace's primary device asks the primary to add its key to the
     * keyring. While it waits this names the code the person matches on the primary device
     * (`waiting`); it says `enrolled` once the primary signed the key in.
     */
    onEnrollment?: (
      enrollment:
        | Readonly<{ state: 'waiting'; code: string; expiresAt: string }>
        | Readonly<{ state: 'enrolled' }>
    ) => void
    fetchImpl?: typeof fetch
    start?: Readonly<{
      host?: typeof startPiHost
      relay?: typeof startPiDeviceRelay
      keyring?: typeof publishPrimaryRelayKeyring
      approvals?: typeof answerRelaySessionApprovals
      ownSession?: typeof approvedOwnSessionPrimary
      departures?: typeof revokeDepartedMembers
      enrolled?: typeof relayDeviceEnrolled
      requestEnrollment?: typeof requestRelayDeviceApproval
      sync?: typeof startPiDeviceSync
    }>
  }>
): {
  reconcile(): Promise<PiDeviceStatus>
  /** The latest reconcile's status, or undefined before the first one answered. */
  status(): PiDeviceStatus | undefined
  /**
   * Settings › Providers' Start: a host that exited or never became ready is stopped first, so the
   * reconcile that follows starts a fresh one. A host that is up is left as it is.
   */
  start(): Promise<PiDeviceStatus>
  /** Hosted relay admission, independently of whether the device-local host is ready. */
  relayAdmission(): PiDeviceRelayAdmission
  /** The Pi host running for the current workspace, for the keys entered on this machine. */
  localHost(): PiDeviceLocalHost | undefined
  /** The loopback port this machine's Pi host runs on, or will start on. */
  hostPort(): number
  /** The synced folder running with the relay, with the folder it syncs. */
  deviceSync(): Readonly<{ root: string; handle: PiDeviceSyncHandle }> | undefined
  /** The active hosted workspace’s unconfirmed device enrollment request. */
  pendingEnrollment(workspaceId: string): PiDevicePendingEnrollment | undefined
  retryEnrollment(workspaceId: string): Promise<boolean>
  /** The latest time the running host reported its spend reaching the alert line, if it has. */
  spendAlert(): PiHostSpendAlert | undefined
  /**
   * On the primary device, this machine's fingerprint when its keyring already approved the
   * person's own session with that fingerprint (relay-keyring.ts approvedOwnSessionPrimary); null
   * otherwise, or while no relay runs.
   */
  approvedOwnSession(sessionFingerprint: string): Promise<string | null>
  /** The person came back to the app window: the primary device looks for waiting sessions now. */
  wakeRelayApprovals(): void
  stop(): Promise<boolean>
} {
  // The preferred port is taken by something else (another app's dev server, or a host a crashed
  // shell left behind): the host then runs on a free loopback port instead of never starting.
  let port = options.port ?? PI_HOST_DEFAULT_PORT
  const now = options.now ?? Date.now
  const startHost = options.start?.host ?? startPiHost
  const startRelay = options.start?.relay ?? startPiDeviceRelay
  const publishKeyring = options.start?.keyring ?? publishPrimaryRelayKeyring
  const answerApprovals = options.start?.approvals ?? answerRelaySessionApprovals
  const ownSession = options.start?.ownSession ?? approvedOwnSessionPrimary
  const revokeDepartures = options.start?.departures ?? revokeDepartedMembers
  const isEnrolled = options.start?.enrolled ?? relayDeviceEnrolled
  const requestEnrollment = options.start?.requestEnrollment ?? requestRelayDeviceApproval
  const startSync = options.start?.sync ?? loadPiDeviceSync
  const syncTarget = () =>
    typeof options.deviceSync === 'function' ? options.deviceSync() : options.deviceSync
  let running:
    | {
        key: string
        local: PiDeviceLocalHost
        host: PiHostHandle
        state: PiHostState
        /** Absent for a device-local host, which has no relay and so no synced folder. */
        keyringInput: Omit<Parameters<typeof startPiDeviceSync>[0], 'dataDir' | 'root'> | undefined
        /**
         * The session the relay, keyring and sync rounds present (keyringInput.session, shared by
         * every copy of it). A refresh rotates its credential in place: the scope is the session,
         * not its credential, so a refresh never restarts the host and its turns.
         */
        liveSession: LiveSession | undefined
        pairedAt: number
        pendingEnrollment?: () => PiDevicePendingEnrollment | undefined
        retryEnrollment?: () => Promise<boolean>
        sync: { root: string; handle: PiDeviceSyncHandle } | undefined
        stop(): Promise<boolean>
      }
    | undefined
  type LiveSession = {
    -readonly [K in keyof DesktopSessionCredential]: DesktopSessionCredential[K]
  }
  let queue: Promise<PiDeviceStatus> = Promise.resolve('idle')
  let lastStatus: PiDeviceStatus | undefined
  let lastReason: string | undefined
  let relayUpdateRequiredFor: string | undefined
  let wakeApprovals: (() => void) | undefined
  let spendAlert: PiHostSpendAlert | undefined

  const hostStatus = (entry: NonNullable<typeof running>): PiDeviceStatus =>
    entry.state === 'owner_record_malformed'
      ? 'host_owner_record_malformed'
      : entry.state === 'store_held'
        ? 'host_not_ready'
        : entry.host.ready()
          ? 'running'
          : entry.state === 'running' || entry.state === 'ready'
            ? 'host_starting'
            : 'host_not_ready'
  const notReadyReason = (status: PiDeviceStatus): string | undefined =>
    status === 'host_not_ready' ? running?.host.notReadyReason?.() : undefined
  const emit = (status: PiDeviceStatus) => {
    lastStatus = status
    lastReason = notReadyReason(status)
    options.onStatus?.(status, lastReason)
  }
  /** A readiness change between reconciles, reported once each (with the reason it names). */
  const emitChange = (status: PiDeviceStatus) => {
    if (status !== lastStatus || notReadyReason(status) !== lastReason) emit(status)
  }

  const stopRunning = async (): Promise<boolean> => {
    const entry = running
    if (!entry) {
      spendAlert = undefined
      return true
    }
    const stopped = await entry.stop()
    if (stopped && running === entry) {
      running = undefined
      spendAlert = undefined
    } else if (!stopped) {
      entry.state = 'store_held'
    }
    return stopped
  }

  let reaped = false
  let generation = 0
  let managerStopped = false
  let managerStopPromise: Promise<boolean> | undefined
  const readTarget = () => {
    const credential = options.readSession()
    const session = credential ? { ...credential } : undefined
    const workspaceId = options.currentWorkspaceId()
    const localWorkspaceId = options.localWorkspaceId?.() ?? workspaceId
    const cortana =
      session && workspaceId && UUID.test(workspaceId)
        ? options.cortanaLane?.(workspaceId)
        : undefined
    // The device-local host serves this machine's own workspace with no account, so its Cortana
    // lane follows that workspace, signed in or not.
    const localCortana =
      localWorkspaceId && UUID.test(localWorkspaceId)
        ? options.cortanaLane?.(localWorkspaceId)
        : undefined
    // The session's id, not its credential: a refresh rotates the credential of the same session.
    const scope = [session?.sessionId, workspaceId, localWorkspaceId]
    const key = JSON.stringify([...scope, cortana?.contextEndpoint, cortana?.agentToken])
    const localKey = JSON.stringify([
      'device-local',
      ...scope,
      localCortana?.contextEndpoint,
      localCortana?.agentToken,
    ])
    return { session, workspaceId, localWorkspaceId, cortana, localCortana, key, localKey }
  }

  const targetIsCurrent = (expected: ReturnType<typeof readTarget>, capturedGeneration: number) => {
    if (managerStopped || capturedGeneration !== generation) return false
    try {
      const current = readTarget()
      return current.key === expected.key && current.localKey === expected.localKey
    } catch {
      return false
    }
  }

  const reconcileOnce = async (capturedGeneration: number): Promise<PiDeviceStatus> => {
    if (!reaped) {
      reaped = true
      reapStalePiHost(join(options.dataDir, 'pi-host.pid'))
    }
    let target
    try {
      target = readTarget()
    } catch {
      relayUpdateRequiredFor = undefined
      // A Keychain failure is not "signed out": nothing serves until the store answers again.
      const stopped = await stopRunning()
      if (managerStopped || capturedGeneration !== generation) return 'idle'
      return stopped ? 'credential_store_unavailable' : 'host_not_ready'
    }
    const { session, workspaceId, cortana, key } = target
    if (relayUpdateRequiredFor !== key) relayUpdateRequiredFor = undefined
    if (running?.state === 'store_held') {
      if (!(await stopRunning())) return 'host_not_ready'
      // A timed-out host may exit between reconciles. Retry its stop above, then make sure this
      // reconcile still owns the same scope before it can create a replacement.
      if (!targetIsCurrent(target, capturedGeneration)) return 'idle'
    }
    const isCurrent = async () => {
      if (targetIsCurrent(target, capturedGeneration)) return true
      // The old scope must no longer serve while its replacement waits in the queue.
      await stopRunning()
      return false
    }
    if (!running && options.port === undefined) {
      port = await freeLoopbackPort(PI_HOST_DEFAULT_PORT)
      if (!(await isCurrent())) return 'idle'
    }
    // No account is needed to run the agent: without a signed-in session on a hosted workspace the
    // machine serves its own Pi host on its device-local pairing.
    if (!session || !workspaceId || !UUID.test(workspaceId))
      return startDeviceLocal(target, capturedGeneration)
    if (running?.key === key) {
      // A refreshed credential of the same session: the running rounds present it from now on.
      if (running.liveSession) Object.assign(running.liveSession, session)
      if (now() - running.pairedAt >= PAIRING_RECHECK_MS) {
        try {
          await pairPiDevice({
            cloudOrigin: options.cloudOrigin,
            shellOrigin: options.shellOrigin,
            session,
            workspaceId,
            identity: derivePiDeviceIdentity(loadPiDeviceSeed(options.credentialStore)),
            displayName: options.displayName,
            platform: options.platform,
            softwareVersion: options.softwareVersion,
            fetchImpl: options.fetchImpl,
          })
          if (!(await isCurrent())) return 'idle'
          running.pairedAt = now()
        } catch (error) {
          if (!(await isCurrent())) return 'idle'
          // Adea's own refusals end the hosted pairing, not the agent: the machine carries on
          // with its device-local host. Being offline or a store hiccup leaves it serving and is
          // checked again on the next reconcile.
          if (
            error instanceof PiDevicePairingError &&
            (error.code === 'update_required' || error.code === 'revoked')
          ) {
            relayUpdateRequiredFor = error.code === 'update_required' ? key : undefined
            if (!(await stopRunning())) return 'host_not_ready'
            if (!targetIsCurrent(target, capturedGeneration)) return 'idle'
            return startDeviceLocal(target, capturedGeneration)
          }
        }
      }
      reconcileSync(running)
      return hostStatus(running)
    }
    // Retry hosted pairing without interrupting an unchanged device-local host.
    // Other sessions, scopes or lane tokens must stop before any asynchronous work.
    if (running?.key !== target.localKey) {
      if (!(await stopRunning())) return 'host_not_ready'
      if (!targetIsCurrent(target, capturedGeneration)) return 'idle'
    }
    if (!options.cloudOrigin.startsWith('https://')) return 'insecure_cloud'
    if (!options.bundle || !verifyPiHostBundle(options.bundle)) return 'no_bundle'
    let identity
    try {
      identity = derivePiDeviceIdentity(loadPiDeviceSeed(options.credentialStore))
    } catch {
      return 'credential_store_unavailable'
    }
    let pairing
    try {
      pairing = await pairPiDevice({
        cloudOrigin: options.cloudOrigin,
        shellOrigin: options.shellOrigin,
        session,
        workspaceId,
        identity,
        displayName: options.displayName,
        platform: options.platform,
        softwareVersion: options.softwareVersion,
        fetchImpl: options.fetchImpl,
      })
    } catch (error) {
      if (!(await isCurrent())) return 'idle'
      if (error instanceof PiDevicePairingError) {
        if (error.code === 'update_required') relayUpdateRequiredFor = key
        else if (error.code === 'revoked') relayUpdateRequiredFor = undefined
      }
      // Not reachable, refused or revoked: the agent does not wait on Adea.
      return startDeviceLocal(target, capturedGeneration)
    }
    if (!(await isCurrent())) return 'idle'
    relayUpdateRequiredFor = undefined
    try {
      pairing = pinRelayPrimary(options.credentialStore, pairing)
    } catch {
      // The hosted relay is not trusted, so it is not started; the agent still runs locally.
      await startDeviceLocal(target, capturedGeneration)
      return 'relay_primary_changed'
    }
    if (!(await isCurrent())) return 'idle'
    if (!(await stopRunning())) return 'host_not_ready'
    if (!targetIsCurrent(target, capturedGeneration)) return 'idle'
    let hostState: PiHostState = 'running'
    const host = startHost({
      bundle: options.bundle,
      dataDir: piHostDataDir(options.dataDir, pairing.controlPlaneWorkspaceId),
      port,
      pidFile: join(options.dataDir, 'pi-host.pid'),
      pairing,
      identity,
      // Not the workspace's primary: its host opens the wraps the primary made for it.
      ...(isNonPrimary(pairing)
        ? { contentKeyWrapsFile: hostContentKeyWrapsPath(options.dataDir, pairing) }
        : {}),
      ...(options.machine ? { machine: options.machine } : {}),
      ...(cortana ? { cortana } : {}),
      ...(options.runtime ? { runtime: options.runtime } : {}),
      onSpendAlert: (alert) => {
        if (running?.host === host || running === undefined) spendAlert = alert
      },
      onState: (state) => {
        hostState = state
        if (!running || running.host !== host) return
        running.state = state
        // Readiness changes between reconciles are reported as they happen, once each.
        emitChange(hostStatus(running))
      },
    })
    const relay = startRelay({
      cloudOrigin: options.cloudOrigin,
      pairing,
      identity,
      hostOrigin: `http://127.0.0.1:${port}`,
      hostReady: () => host.ready(),
      recheckHost: () => host.recheck(),
    })
    const liveSession: LiveSession = { ...session }
    const keyringInput = {
      cloudOrigin: options.cloudOrigin,
      shellOrigin: options.shellOrigin,
      session: liveSession,
      workspaceId,
      pairing,
      identity,
      statePath: join(
        options.dataDir,
        'components',
        'pi-relay',
        `${pairing.controlPlaneWorkspaceId}.keyring.json`
      ),
      fetchImpl: options.fetchImpl,
    }
    // Any other machine keeps the content key wraps the primary made for it where its host reads
    // them, now and every membership round, so a rotation reaches the host without a restart.
    const keepWraps = () =>
      void keepHostContentKeyWraps({ ...keyringInput, dataDir: options.dataDir }).catch(
        () => undefined
      )
    const wrapsKeeper = isNonPrimary(pairing)
      ? setInterval(keepWraps, RELAY_MEMBERSHIP_POLL_MS)
      : undefined
    if (wrapsKeeper) keepWraps()
    // The primary device keeps the workspace's sender keyring published; a failure is retried on
    // the next reconcile and never stops this machine's own host.
    void publishKeyring(keyringInput).catch(() => 'refused')
    // It also answers members' sessions asking for the workspace's keys, one prompt at a time.
    const confirm = options.confirmRelaySession
    let answering = false
    // Both sign keyring revisions, so they never run at the same time.
    let revoking = false
    const approvalPoll = createRelayApprovalPoll({
      now,
      blocked: () => revoking,
      ...(options.relayAttended ? { attended: options.relayAttended } : {}),
      run: async () => {
        answering = true
        try {
          return await answerApprovals({ ...keyringInput, confirm: confirm! })
        } finally {
          answering = false
        }
      },
    })
    const approvals =
      confirm && pairing.runtimeNodeRefId === pairing.relay.primaryDeviceId
        ? setInterval(() => {
            void approvalPoll.tick()
          }, RELAY_APPROVAL_POLL_MS)
        : undefined
    const wake = approvals ? () => void approvalPoll.wake() : undefined
    wakeApprovals = wake
    // It also revokes the keys of members who left, which rotates the content key.
    const departures =
      pairing.runtimeNodeRefId === pairing.relay.primaryDeviceId
        ? setInterval(() => {
            if (revoking || answering) return
            revoking = true
            void revokeDepartures(keyringInput)
              .catch(() => 'refused')
              .finally(() => {
                revoking = false
              })
          }, RELAY_MEMBERSHIP_POLL_MS)
        : undefined
    // Any other machine asks the primary device to add its key, until the primary signs it in.
    let enrolling = false
    let pending: RelayDeviceApprovalRequest | undefined
    let stopped = false
    const enrollTick = async (retry = false): Promise<boolean> => {
      if (stopped || enrolling || (retry && !pending?.denied)) return false
      enrolling = true
      try {
        const state = await isEnrolled(keyringInput, retry ? undefined : pending?.requestId)
        if (stopped || !targetIsCurrent(target, capturedGeneration)) return false
        if (state === 'primary' || state === 'enrolled') {
          clearInterval(enrollment)
          pending = undefined
          if (state === 'enrolled') options.onEnrollment?.({ state: 'enrolled' })
          return false
        }
        if (state === 'denied' && pending) {
          pending = { ...pending, denied: true }
          return false
        }
        if (state !== 'not_enrolled') return false
        // Desktops have a Retry action. A headless requester can ask once the receipt expires.
        if (
          pending &&
          !retry &&
          ((pending.denied && options.machine !== 'vps') || Date.parse(pending.expiresAt) > now())
        )
          return false
        const asked = await requestEnrollment({
          ...keyringInput,
          label: options.displayName,
          ...(retry && pending ? { retryRequestId: pending.requestId } : {}),
        })
        if (stopped || !targetIsCurrent(target, capturedGeneration) || typeof asked === 'string')
          return false
        pending = asked
        if (asked.denied) return false
        options.onEnrollment?.({
          state: 'waiting',
          code: asked.fingerprint,
          expiresAt: asked.expiresAt,
        })
        return true
      } catch {
        return false
      } finally {
        enrolling = false
      }
    }
    const enrollment = setInterval(enrollTick, RELAY_ENROLLMENT_POLL_MS)
    void enrollTick()
    let shutdown: Promise<boolean> | undefined
    running = {
      key,
      local: Object.freeze({
        workspaceId,
        hostOrigin: `http://127.0.0.1:${port}`,
        pairing,
        identity,
        ready: () => host.ready(),
        recheck: () => host.recheck(),
      }),
      host,
      state: hostState,
      keyringInput,
      liveSession,
      pairedAt: now(),
      pendingEnrollment: () =>
        !stopped && pending
          ? {
              code: pending.fingerprint,
              expiresAt: pending.expiresAt,
              ...(pending.denied ? { denied: true, deviceId: pairing.runtimeNodeRefId } : {}),
            }
          : undefined,
      retryEnrollment: () => enrollTick(true),
      sync: undefined,
      stop() {
        if (shutdown) return shutdown
        if (!stopped) {
          stopped = true
          clearInterval(enrollment)
          approvalPoll.stop()
          if (wakeApprovals === wake) wakeApprovals = undefined
          if (approvals) clearInterval(approvals)
          if (departures) clearInterval(departures)
          if (wrapsKeeper) clearInterval(wrapsKeeper)
          try {
            this.sync?.handle.stop()
          } catch {
            // A sync cleanup failure must not prevent the host from being signalled and drained.
          }
          this.sync = undefined
          try {
            relay.stop()
          } catch {
            // Relay cleanup is independent of sync and host shutdown.
          }
        }
        try {
          shutdown = Promise.resolve(host.stop()).then(
            (confirmed) => {
              const exited = confirmed === true
              if (!exited) shutdown = undefined
              return exited
            },
            () => {
              shutdown = undefined
              return false
            }
          )
        } catch {
          shutdown = Promise.resolve().then(() => {
            shutdown = undefined
            return false
          })
        }
        return shutdown
      },
    }
    // The synced folder follows the relay: same session, workspace and keys, stopped with it.
    reconcileSync(running)
    return hostStatus(running)
  }

  /**
   * Serves this machine's own Pi host on its device-local pairing: no account, no pairing call, no
   * relay, no keyring and no synced folder. A hosted pairing replaces it when one succeeds.
   */
  async function startDeviceLocal(
    target: ReturnType<typeof readTarget>,
    capturedGeneration: number
  ): Promise<PiDeviceStatus> {
    const { localWorkspaceId, localKey: key, localCortana: cortana } = target
    if (running?.key === key && running.state !== 'store_held') return hostStatus(running)
    if (!(await stopRunning())) return 'host_not_ready'
    if (!targetIsCurrent(target, capturedGeneration)) return 'idle'
    if (!options.bundle || !verifyPiHostBundle(options.bundle)) return 'no_bundle'
    let seed
    let identity
    try {
      seed = loadPiDeviceSeed(options.credentialStore)
      identity = derivePiDeviceIdentity(seed)
    } catch {
      return 'credential_store_unavailable'
    }
    const pairing = deriveLocalPiDevicePairing(seed, identity)
    let hostState: PiHostState = 'running'
    const host = startHost({
      bundle: options.bundle,
      dataDir: piHostDataDir(options.dataDir, pairing.controlPlaneWorkspaceId),
      port,
      pidFile: join(options.dataDir, 'pi-host.pid'),
      pairing,
      identity,
      ...(options.machine ? { machine: options.machine } : {}),
      ...(cortana ? { cortana } : {}),
      ...(options.runtime ? { runtime: options.runtime } : {}),
      onSpendAlert: (alert) => {
        if (running?.host === host || running === undefined) spendAlert = alert
      },
      onState: (state) => {
        hostState = state
        if (!running || running.host !== host) return
        running.state = state
        emitChange(hostStatus(running))
      },
    })
    let shutdown: Promise<boolean> | undefined
    running = {
      key,
      local: Object.freeze({
        workspaceId: localWorkspaceId ?? pairing.controlPlaneWorkspaceId,
        hostOrigin: `http://127.0.0.1:${port}`,
        pairing,
        identity,
        ready: () => host.ready(),
        recheck: () => host.recheck(),
      }),
      host,
      state: hostState,
      keyringInput: undefined,
      liveSession: undefined,
      pairedAt: now(),
      sync: undefined,
      stop() {
        if (shutdown) return shutdown
        shutdown = Promise.resolve(host.stop()).then(
          (confirmed) => {
            const exited = confirmed === true
            if (!exited) shutdown = undefined
            return exited
          },
          () => {
            shutdown = undefined
            return false
          }
        )
        return shutdown
      },
    }
    return hostStatus(running)
  }

  /** Starts, stops or moves the synced folder to match the configured one. */
  function reconcileSync(entry: NonNullable<typeof running>) {
    if (!entry.keyringInput) return
    const target = syncTarget()
    if (entry.sync && entry.sync.root === target?.root) return
    entry.sync?.handle.stop()
    entry.sync = target
      ? {
          root: target.root,
          handle: startSync({
            ...entry.keyringInput,
            dataDir: options.dataDir,
            root: target.root,
            // The host's sessions join the log as session history; read on loopback each round.
            piHost: () => (running === entry ? entry.local : undefined),
            enrollment: () => (running === entry ? entry.pendingEnrollment?.() : undefined),
            ...(options.harnessSessions ? { harness: options.harnessSessions } : {}),
          }),
        }
      : undefined
  }

  function reconcile(): Promise<PiDeviceStatus> {
    if (managerStopped) return Promise.resolve('idle')
    // Serialized: one machine runs one host, so reconciles never overlap.
    const requestedGeneration = generation
    const reconcileCurrent = () =>
      requestedGeneration === generation ? reconcileOnce(requestedGeneration) : 'idle'
    queue = queue.then(reconcileCurrent, reconcileCurrent).then((status) => {
      // A host's readiness may have changed since reconcileOnce answered.
      // A relay pin mismatch stays reported while the device-local host keeps the agent running.
      const current = running && status !== 'relay_primary_changed' ? hostStatus(running) : status
      emit(current)
      return current
    })
    return queue
  }

  /** Start's first step: a host that exited or never became ready is stopped. */
  const clearStopped = async (): Promise<PiDeviceStatus> => {
    if (running && STOPPED_HOST_STATES.has(running.state)) await stopRunning()
    return lastStatus ?? 'idle'
  }

  return {
    reconcile,
    status: () => lastStatus,
    start() {
      if (managerStopped) return Promise.resolve('idle')
      // In the reconcile queue, so the stop never overlaps a reconcile.
      queue = queue.then(clearStopped, clearStopped)
      return reconcile()
    },
    relayAdmission() {
      if (managerStopped) return 'local'
      if (relayUpdateRequiredFor !== undefined) return 'update_required'
      return running?.keyringInput && running.state !== 'store_held' ? 'paired' : 'local'
    },
    localHost: () => running?.local,
    hostPort: () => port,
    deviceSync: () => running?.sync,
    pendingEnrollment(workspaceId) {
      if (
        running?.local.workspaceId !== workspaceId ||
        options.currentWorkspaceId() !== workspaceId
      )
        return undefined
      return running.pendingEnrollment?.()
    },
    retryEnrollment(workspaceId) {
      if (
        running?.local.workspaceId !== workspaceId ||
        options.currentWorkspaceId() !== workspaceId
      )
        return Promise.resolve(false)
      return running.retryEnrollment?.() ?? Promise.resolve(false)
    },
    spendAlert: () => spendAlert,
    async approvedOwnSession(sessionFingerprint) {
      const input = running?.keyringInput
      if (!input) return null
      return ownSession(input, sessionFingerprint).catch(() => null)
    },
    wakeRelayApprovals() {
      wakeApprovals?.()
    },
    stop() {
      managerStopped = true
      generation += 1
      if (managerStopPromise) return managerStopPromise
      managerStopPromise = stopRunning().finally(() => {
        if (managerStopPromise && running) managerStopPromise = undefined
      })
      return managerStopPromise
    },
  }
}

/** Loads the sync engine only when a synced folder is configured, so a machine without one never
 *  loads it. */
const loadPiDeviceSync: typeof startPiDeviceSync = (input) => {
  let handle: PiDeviceSyncHandle | undefined
  let stopped = false
  void import('./sync')
    .then((sync) => {
      if (!stopped) handle = sync.startPiDeviceSync(input)
    })
    .catch(() => 'unavailable')
  return {
    stop() {
      stopped = true
      handle?.stop()
    },
    status: () => handle?.status?.() ?? { state: stopped ? 'stopped' : 'starting', conflicts: 0 },
    usage: async () => handle?.usage?.(),
    syncNow: async () =>
      (await handle?.syncNow?.()) ?? { state: stopped ? 'stopped' : 'starting', conflicts: 0 },
  }
}

/** The bundle this run uses: the pinned packaged component, or in a development build only, a
 *  bundle the developer names with its digest. A release build never takes the override. */
export function resolvePiHostBundle(
  environment: Record<string, string | undefined>,
  packagedPath: string | undefined,
  releaseBuild: boolean
): PiHostBundle | undefined {
  const path = environment.ADEA_PI_HOST_BUNDLE
  const sha256 = environment.ADEA_PI_HOST_BUNDLE_SHA256
  if (!releaseBuild && path && sha256) return { path, sha256 }
  if (packagedPath && PI_HOST_BUNDLE_PIN)
    return {
      path: packagedPath,
      sha256: PI_HOST_BUNDLE_PIN.sha256,
      release: PI_HOST_BUNDLE_PIN.release,
      ...(PI_HOST_BUNDLE_PIN.storeOwnershipProtocol === 1 ? { storeOwnershipProtocol: 1 } : {}),
    }
  return undefined
}
