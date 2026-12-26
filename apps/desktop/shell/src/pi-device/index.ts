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
import { existsSync } from 'node:fs'
import { createServer } from 'node:net'
import { dirname, join } from 'node:path'

import {
  piRelayKeyFingerprint,
  relayKeyAccess,
  type PiRelayApprover,
} from '../../../../../packages/types/src/pi-device-relay'

import {
  keyringGenesis,
  relaySigningKeyPairFromSeed,
  type AuthorizedSenderKey,
} from '@adea-ai/runtime-gateway-protocol/device-relay'

import {
  accountControlPeerId,
  controllerLabel,
  createAccountControlGate,
  isOwnWindowEntry,
} from './account-control-gate'
import { nameControlGrants } from './control-grant-names'
import { controlGrantsPath, createControlGrantStore } from './control-grants'
import { createDirectDevHandler, type PeerDevHost } from './direct-dev'
import {
  PEER_DEV_OCTY_RELAY_SCHEMA_VERSION,
  PEER_DEV_RELAY_SCHEMA_VERSION,
} from '../../../../../packages/types/src/peer-dev'
import {
  createOctyGate,
  octyAccess,
  octyTurnedOff,
  type OctyAccessPrompt,
  type OctyHost,
} from './octy-gate'
import { createOctyIdentityStore, octyIdentityPath } from './octy-identity'
import {
  createOctyMachines,
  startOctyMachinesBridge,
  type OctyMachineAccess,
  type OctyMachines,
} from './octy-machines'
import { cloudFetch } from '../cloud-fetch'
import { createRelayApprovalPoll } from './relay-approval-poll'

import type {
  DesktopSessionCredential,
  DesktopSessionLoader,
} from '../dev-runtime/channel/identity'
import type { CortanaWorkspaceAccess } from '../cortana-add-on/host'
import { readSettledCredential } from '../desktop-auth-store'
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
import type { OctySpendCapUsd } from '../../../../../packages/types/src/octy-spend-cap'
import { writeFileDurably } from '../durable-file'
import { hostContentKeyWrapsPath, keepHostContentKeyWraps } from './host-content-keys'
import { keptSyncContentKeys, syncContentKeys } from './sync/content-keys'
import { reapStalePiHost } from './stale-host'
import {
  deriveOctyIdentityKey,
  derivePiDeviceIdentity,
  deriveResultRefKey,
  loadPiDeviceSeed,
} from './identity'
import type { PiDeviceLocalHost } from './local-credentials'
import { deriveLocalPiDevicePairing } from './local-pairing'
import { pairPiDevice, PiDevicePairingError, type PiDevicePairing } from './pairing'
import piHostPin from './pi-host-pin.json'
import { startPiDeviceRelay } from './relay-client'
import { createRoamRelay, type RoamRelay } from './roam-relay'
import type { RoamTurns } from '../local-agent/roam-turns'
import {
  answerRelaySessionApprovals,
  approvedOwnSessionManager,
  chooseRelayManagers,
  publishManagedRelayKeyring,
  relayDeviceName,
  relayOctyHost,
  relayManagerChoice,
  relayApprovers,
  relayDeviceEnrolled,
  relayKeyringMembers,
  requestRelayDeviceApproval,
  desktopHeaders,
  workspaceRuntimeNodes,
  revokeRelaySessionKey,
  setRelayDeviceManager,
  storedRelayKeyring,
  verifiedRelayKeyring,
  workspaceSealsNames,
  keyringHeadPath,
  seedPairingKeyringHead,
  type KeyringInput,
  type RelayManagerCandidate,
  type RelayOutdatedDevice,
  type RelayManagerChangeRefusal,
  type RelayApprovalDecision,
  type RelayDeviceApprovalRequest,
  deviceSigningKey,
  revokeDepartedMembers,
  type RelaySessionApprovalPrompt,
} from './relay-keyring'
import {
  createRelayRecoveryKey,
  relayRecoveryKeyStatus,
  useRelayRecoveryKey,
  type RelayRecoveryKeyCreation,
  type RelayRecoveryKeyStatus,
  type RelayRecoveryKeyUse,
} from './relay-recovery-key'
import { parsePiRuntime } from './pi-runtime'
import { pinRelayPrimary, PiDeviceRelayPinStoreError } from './relay-pin'
import type { erasePiDeviceSync, startPiDeviceSync } from './sync'
import type { RoamHistoryAccess } from './roam-history'
import type { HarnessSessionAccess } from './sync/harness-sessions'
import {
  samePiSyncKinds,
  type PiDeviceSyncHandle,
  type PiSyncCopyDeleted,
  type PiSyncErased,
  type PiSyncKinds,
} from './sync/surface'
import {
  createPiHostWorkspaceFoldersKeeper,
  piHostWorkspaceFoldersPath,
  type PiHostWorkspaceFolder,
} from './workspace-folders'

/**
 * The pi-host bundle this app version runs, pinned (pi-host-pin.json) by the Control Plane release
 * it was attached to and its sha256; the desktop build stages exactly that file into the app. Null
 * until the first release carrying the bundle is pinned; a development run may name a bundle and
 * digest with ADEA_PI_HOST_BUNDLE and ADEA_PI_HOST_BUNDLE_SHA256.
 */
export const PI_HOST_BUNDLE_PIN = readPiHostBundlePin(piHostPin)

/** The pin, only when it names a workspace release and a sha256; anything else pins nothing. */
export function readPiHostBundlePin(value: unknown): Readonly<{
  release: string
  sha256: string
  storeOwnershipProtocol?: 1
  octyMachines?: 1
  piRuntime?: string
}> | null {
  const { release, sha256, storeOwnershipProtocol, octyMachines, piRuntime } = (value ?? {}) as {
    release?: unknown
    sha256?: unknown
    storeOwnershipProtocol?: unknown
    octyMachines?: unknown
    piRuntime?: unknown
  }
  if (
    typeof release !== 'string' ||
    !/^workspace-v\d+\.\d+\.\d+$/.test(release) ||
    typeof sha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(sha256) ||
    (storeOwnershipProtocol !== undefined && storeOwnershipProtocol !== 1) ||
    (octyMachines !== undefined && octyMachines !== 1) ||
    (piRuntime !== undefined && !parsePiRuntime(piRuntime))
  )
    return null
  return Object.freeze({
    release,
    sha256,
    ...(storeOwnershipProtocol === 1 ? { storeOwnershipProtocol: 1 as const } : {}),
    ...(octyMachines === 1 ? { octyMachines: 1 as const } : {}),
    ...(typeof piRuntime === 'string' ? { piRuntime } : {}),
  })
}

/** The first Control Plane release whose host asks before Octy changes a machine (adea#448). */
const OCTY_APPROVALS_SINCE = [10, 19, 0] as const

/** The first Control Plane release whose host can run with its Pi engine off (adea#460). */
const ENGINE_SWITCH_SINCE = [10, 29, 0] as const

/** Whether a workspace release asks before Octy changes a machine; an unreadable one does not. */
export function releaseAsksForOcty(release: string | undefined): boolean {
  return releaseSince(release, OCTY_APPROVALS_SINCE)
}

/** Whether a workspace release can leave its Pi engine off; an unreadable one cannot. */
export function releaseHasEngineSwitch(release: string | undefined): boolean {
  return releaseSince(release, ENGINE_SWITCH_SINCE)
}

function releaseSince(release: string | undefined, since: readonly number[]): boolean {
  const parts = /^workspace-v(\d+)\.(\d+)\.(\d+)$/
    .exec(release ?? '')
    ?.slice(1)
    .map(Number)
  if (!parts) return false
  for (const [index, least] of since.entries())
    if (parts[index] !== least) return parts[index]! > least
  return true
}

export const PI_HOST_DEFAULT_PORT = 3210

/** Where this machine keeps the relay keyring it accepted for a pairing's workspace. */
const relayKeyringStatePath = (dataDir: string, pairing: PiDevicePairing): string =>
  join(dataDir, 'components', 'pi-relay', `${pairing.controlPlaneWorkspaceId}.keyring.json`)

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

export type PiDeviceRelayAdmission = 'local' | 'paired' | 'update_required' | 'revoked'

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
  /** The credential store could not read this workspace's relay pin. The key did not change. */
  | 'relay_pin_unreadable'
  /** The credential store did not keep the relay pin of a first pairing. The key did not change. */
  | 'relay_pin_not_saved'
  /** The person turned the Pi host off on this machine (Settings › Machines › Octy). */
  | 'disabled'
  | `pairing_${PiDevicePairingError['code']}`

/** The hosted relay was not started because of its pin; the device-local host may still run. */
const RELAY_PIN_STATUSES: ReadonlySet<PiDeviceStatus> = new Set<PiDeviceStatus>([
  'relay_primary_changed',
  'relay_pin_unreadable',
  'relay_pin_not_saved',
])

/** How often a manager device looks for sessions waiting on its approval. */
export const RELAY_APPROVAL_POLL_MS = 5_000
/** How often a machine not yet on the keyring checks, and asks the manager devices to add it. */
export const RELAY_ENROLLMENT_POLL_MS = 10_000
/** How often a manager device checks for members who left, to revoke their keys. */
export const RELAY_MEMBERSHIP_POLL_MS = 60_000
/**
 * How often a running machine asks Adea again whether it may still pair. A machine that was
 * current when it started stops serving once the minimum version passes it, or once it is revoked,
 * without waiting for a restart. An unreachable answer never stops it.
 */
export const PAIRING_RECHECK_MS = 60 * 60_000
/**
 * When Adea refuses or closes the relay socket, the machine asks again about its pairing now, at
 * most this often, so a revoke is seen at once and a network outage does not hammer Adea.
 */
export const PAIRING_REFUSED_RECHECK_MS = 60_000
/** How long a machine Adea has no name for is not asked about again, for the grants list. */
const UNNAMED_DEVICE_RETRY_MS = 15 * 60_000
/**
 * A signed-in machine whose hosted pairing failed (Adea unreachable, or refused for now) serves
 * on its device-local pairing and pairs again on its own: first after this long, then twice as
 * long each time up to `HOSTED_PAIRING_RETRY_MAX_MS`. Without it the workspace showed "No machines
 * are available" until something else (a relaunch, a workspace switch) asked again.
 */
export const HOSTED_PAIRING_RETRY_MS = 15_000
export const HOSTED_PAIRING_RETRY_MAX_MS = 10 * 60_000
/** How long the workspace's Octy host choice is trusted before Adea is asked again. */
export const OCTY_HOST_TTL_MS = 30_000
/** How long one of Octy's Dev requests waits for its machine's answer through Adea. */
const OCTY_MACHINES_RELAY_TIMEOUT_MS = 30_000

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** Host states Start replaces with a fresh host: it exited, or it never became ready. */
const STOPPED_HOST_STATES: ReadonlySet<PiHostState> = new Set(['exited', 'not_ready', 'unverified'])

export type PiDevicePendingEnrollment = Readonly<{
  code: string
  expiresAt: string
  /** The devices that can approve it now, by the names the person gave them. */
  approvers: readonly PiRelayApprover[]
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
    /**
     * Resolves once no write of the session is on its way to the store. A read meanwhile throws,
     * and that is neither a failed store nor a sign-out, so the running host is kept for it.
     */
    sessionSettled?: () => Promise<void>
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
    /** The first wait before a failed hosted pairing is tried again; tests shorten it. */
    hostedPairingRetryMs?: number
    /**
     * Whether a turn is under way on the host with this node id. A hosted pairing retried for an
     * unchanged session waits for it: the device-local host it replaces would take the turn along.
     */
    turnUnderWay?: (runtimeNodeRefId: string) => boolean
    /**
     * A hosted pairing failed and the machine serves on its device-local pairing until the retry
     * pairs it: `code` says why (unreachable, refused, malformed), never a credential.
     */
    onHostedPairingFailed?: (code: string) => void
    /** A hosted pairing succeeded: this machine now serves the signed-in workspace. */
    onHostedPaired?: (workspaceId: string) => void
    /**
     * A reconcile left this machine on its device-local pairing without trying the hosted one:
     * nobody is signed in, or the shell's identity names no signed-in workspace.
     */
    onServingLocally?: (reason: 'signed_out' | 'no_signed_in_workspace') => void
    /**
     * What an approval round came back with: it answered sessions (or found none), this machine
     * does not manage the workspace's keyring, or Adea refused the round.
     */
    onApprovalRound?: (
      outcome: 'answered' | 'not_manager' | 'refused' | 'failed',
      /** The step that refused it, such as `list_http_403` (relay-keyring.ts `onRefused`). */
      step?: string
    ) => void
    /**
     * The Cortana add-on's lane for a workspace while the add-on runs. The host is pointed at it
     * and given its agent token; a change of either restarts the host on the next reconcile.
     */
    cortanaLane?: (workspaceId: string) => CortanaWorkspaceAccess | undefined
    /**
     * The workspace's spend cap in dollars (Settings › Octy › Who pays, spend-cap.ts). Read on
     * every reconcile; a change restarts the host with the new cap, as a new Cortana lane does.
     */
    spendCapUsd?: (workspaceId: string) => OctySpendCapUsd | undefined
    /**
     * Whether the Pi host leaves its Pi engine off and serves only automations, standing rules and
     * keys. Read on every reconcile; a change restarts the host. Absent, the engine runs.
     */
    engineOff?: () => boolean
    /** The executable that runs the pi-host bundle; this process's own Bun when not named. */
    runtime?: string
    /**
     * Each reconcile's status, and each later change of the running host's readiness. For
     * `host_not_ready`, `reason` is the code the host named for not starting, when it named one.
     */
    onStatus?: (status: PiDeviceStatus, reason?: string) => void
    /**
     * Whether the person lets the Pi host run on this machine (Settings › Machines › Octy). Read on
     * every reconcile: off stops the host and its relay, and nothing starts until it is on again.
     */
    enabled?: () => boolean
    /**
     * Asks this machine's person whether to let a browser or phone session send commands, after
     * comparing both fingerprints. Without it this machine approves nothing.
     */
    confirmRelaySession?: (
      prompt: RelaySessionApprovalPrompt,
      /** Aborts when the question no longer waits: answered elsewhere, or this relay stopped. */
      withdrawn: AbortSignal
    ) => Promise<RelayApprovalDecision>
    /**
     * Whether this app's own window named the session key with this fingerprint as its own
     * (self-relay-sessions.ts). That window is not asked about before it controls this machine.
     */
    isOwnWindow?: (sessionFingerprint: string) => boolean
    /**
     * Whether the person is at the app window, where they answer those prompts. While they are not,
     * an idle approval round waits longer (relay-approval-poll.ts); `wakeRelayApprovals` runs one
     * at once when they come back. Always, when there is no window.
     */
    relayAttended?: () => boolean
    /** This app's own window is waiting to be approved: approval rounds run at the active pace. */
    relayEager?: () => boolean
    /**
     * Encrypted cloud sync (adea-ai/adea#1866): what the person turned on, and off without it. A
     * function is read on every reconcile, so turning a part of sync on or off takes effect on the
     * next reconcile without restarting the host or the relay.
     */
    deviceSync?: PiSyncKinds | (() => PiSyncKinds | undefined)
    /** Another device deleted the synced copy: turns what `deviceSync` answers off, usually. */
    onSyncedCopyDeleted?: PiSyncCopyDeleted
    /** The Dev runtime's harness sessions, which sync adds to session history when turned on. */
    harnessSessions?: () => HarnessSessionAccess | undefined
    /** This machine's Pi Roam chats, once Roam was set up; they join the history the same way. */
    roamHistory?: () => RoamHistoryAccess | undefined
    /**
     * This app's Dev Runtime, for Dev work another of the person's machines asks of it through the
     * relay (adea#315). Read on each request; while it is undefined such requests are refused as
     * `PEER_DEV_HOST_OFFLINE`, and without the option they reach the host, which refuses them.
     */
    peerDevHost?: () => PeerDevHost | undefined
    /** This computer's Pi Roam for the turns of signed-in chats and groups (roam-relay.ts), by ADEA
     * workspace. */
    roamGroups?: Readonly<{
      on: (workspaceId: string) => boolean
      /** The open workspace is shared, so its groups' agents only answer. */
      closed: () => boolean
      /** The workspace pays for its chats. */
      paid: (workspaceId: string) => boolean
      turns: (workspaceId: string) => RoamTurns
      started: (workspaceId: string, relay: RoamRelay) => void
    }>
    /**
     * The workspace's project folders, which the host's researcher children may read (read-only).
     * Read every few seconds while the manager runs; without it the host shares no folders.
     */
    workspaceFolders?: () => readonly PiHostWorkspaceFolder[]
    /**
     * A machine that is not on the keyring yet asks the manager devices to add its key. While it
     * waits this names the code the person matches on any of them, and those devices by name
     * (`waiting`); it says `enrolled` once a manager signed the key in.
     */
    onEnrollment?: (
      enrollment:
        | Readonly<{
            state: 'waiting'
            code: string
            expiresAt: string
            approvers: readonly PiRelayApprover[]
          }>
        | Readonly<{ state: 'enrolled' }>
    ) => void
    fetchImpl?: typeof fetch
    start?: Readonly<{
      host?: typeof startPiHost
      relay?: typeof startPiDeviceRelay
      keyring?: typeof publishManagedRelayKeyring
      approvals?: typeof answerRelaySessionApprovals
      ownSession?: typeof approvedOwnSessionManager
      departures?: typeof revokeDepartedMembers
      enrolled?: typeof relayDeviceEnrolled
      requestEnrollment?: typeof requestRelayDeviceApproval
      approvers?: typeof relayApprovers
      setManager?: typeof setRelayDeviceManager
      sync?: typeof startPiDeviceSync
      eraseSync?: typeof erasePiDeviceSync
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
  /** The signed-in workspace's machines, for its agents, while this machine is paired with it. */
  octyMachines(workspaceId: string): OctyMachines | undefined
  /** This machine's public signing key, also while no host runs; undefined when it cannot be read. */
  signingPublicKey(): string | undefined
  /** The loopback port this machine's Pi host runs on, or will start on. */
  hostPort(): number
  /** Cloud sync running with the relay, with what it sends. */
  deviceSync(): Readonly<{ kinds: PiSyncKinds; handle: PiDeviceSyncHandle }> | undefined
  /**
   * Stops cloud sync here and deletes the workspace's copy from Adea's servers. Throws when Adea did
   * not delete it. `not_running` without a signed-in host.
   */
  eraseDeviceSync(): Promise<PiSyncErased | 'not_running'>
  /** The active hosted workspace’s unconfirmed device enrollment request. */
  pendingEnrollment(workspaceId: string): PiDevicePendingEnrollment | undefined
  /**
   * This machine as the workspace's machine list names it: its runtime node id and relay device
   * id, from its pairing. Undefined while it is not paired for that workspace.
   */
  thisDevice(workspaceId: string): Readonly<{ runtimeNodeId: string; deviceId: string }> | undefined
  retryEnrollment(workspaceId: string): Promise<boolean>
  /**
   * On a machine that manages the workspace: makes another of the owner's machines a manager, or
   * stops one managing (this one included; never the last). A string says why it was not done.
   */
  setDeviceManager(
    workspaceId: string,
    deviceId: string,
    manage: boolean
  ): Promise<Readonly<{ changed: boolean }> | RelayManagerChangeRefusal | 'not_running'>
  /** On a machine that manages the workspace: revokes another machine's key in the keyring. */
  revokeDevice(
    workspaceId: string,
    deviceId: string
  ): Promise<Readonly<{ revoked: number }> | 'not_manager' | 'refused' | 'not_running'>
  /**
   * On the genesis device, once: which of the owner's machines may manage beside it
   * (relay-keyring.ts relayManagerChoice). Null when there is nothing to ask.
   */
  managerChoice(workspaceId: string): Promise<Readonly<{
    candidates: readonly RelayManagerCandidate[]
    outdated: readonly RelayOutdatedDevice[]
  }> | null>
  /** The person's answer to `managerChoice`. A string says why it was not done. */
  chooseManagers(
    workspaceId: string,
    deviceIds: readonly string[]
  ): Promise<
    Readonly<{ changed: boolean }> | 'not_manager' | 'refused' | 'outdated' | 'not_running'
  >
  /**
   * Whether the workspace has a recovery key, and whether this machine can make one
   * (relay-recovery-key.ts). Null when no keyring can be read.
   */
  recoveryKeyStatus(workspaceId: string): Promise<RelayRecoveryKeyStatus | null>
  /** On a manager machine of the owner: a new recovery key's code, to show once. */
  createRecoveryKey(workspaceId: string): Promise<RelayRecoveryKeyCreation | 'not_running'>
  /** On a machine waiting for approval: approves it with the recovery key its person typed. */
  useRecoveryKey(workspaceId: string, code: string): Promise<RelayRecoveryKeyUse | 'not_running'>
  /** The latest time the running host reported its spend reaching the alert line, if it has. */
  spendAlert(): PiHostSpendAlert | undefined
  /**
   * On a manager device, the workspace key's fingerprint when its keyring already approved the
   * person's own session with that fingerprint (relay-keyring.ts approvedOwnSessionManager); null
   * otherwise, or while no relay runs.
   */
  approvedOwnSession(sessionFingerprint: string): Promise<string | null>
  /** The running host's process, for a quit that has to end one that does not stop. */
  hostPid(): number | undefined
  /** The person came back to the app window: a manager device looks for waiting sessions now. */
  wakeRelayApprovals(): void
  stop(): Promise<boolean>
} {
  // The preferred port is taken by something else (another app's dev server, or a host a crashed
  // shell left behind): the host then runs on a free loopback port instead of never starting.
  let port = options.port ?? PI_HOST_DEFAULT_PORT
  const now = options.now ?? Date.now
  const startHost = options.start?.host ?? startPiHost
  const startRelay = options.start?.relay ?? startPiDeviceRelay
  const publishKeyring = options.start?.keyring ?? publishManagedRelayKeyring
  const answerApprovals = options.start?.approvals ?? answerRelaySessionApprovals
  const ownSession = options.start?.ownSession ?? approvedOwnSessionManager
  const revokeDepartures = options.start?.departures ?? revokeDepartedMembers
  const isEnrolled = options.start?.enrolled ?? relayDeviceEnrolled
  const requestEnrollment = options.start?.requestEnrollment ?? requestRelayDeviceApproval
  const listApprovers = options.start?.approvers ?? relayApprovers
  const setManager = options.start?.setManager ?? setRelayDeviceManager
  const startSync = options.start?.sync ?? loadPiDeviceSync
  const eraseSync =
    options.start?.eraseSync ?? (async (input) => (await import('./sync')).erasePiDeviceSync(input))
  const foldersKeeper = options.workspaceFolders
    ? createPiHostWorkspaceFoldersKeeper({
        path: piHostWorkspaceFoldersPath(options.dataDir),
        folders: options.workspaceFolders,
      })
    : undefined
  /** The folders file, written before each host starts and kept current while the manager runs. */
  const workspaceFoldersFile = () => {
    if (!foldersKeeper) return {}
    foldersKeeper.start()
    return { workspaceFoldersFile: piHostWorkspaceFoldersPath(options.dataDir) }
  }
  const syncTarget = () =>
    typeof options.deviceSync === 'function' ? options.deviceSync() : options.deviceSync
  let running:
    | {
        key: string
        local: PiDeviceLocalHost
        host: PiHostHandle
        state: PiHostState
        /** Absent for a device-local host, which has no relay and so no sync. */
        keyringInput: Omit<Parameters<typeof startPiDeviceSync>[0], 'dataDir' | 'kinds'> | undefined
        /**
         * The session the relay, keyring and sync rounds present (keyringInput.session, shared by
         * every copy of it). A refresh rotates its credential in place: the scope is the session,
         * not its credential, so a refresh never restarts the host and its turns.
         */
        liveSession: LiveSession | undefined
        pairedAt: number
        pendingEnrollment?: () => PiDevicePendingEnrollment | undefined
        retryEnrollment?: () => Promise<boolean>
        /** Reads the keyring again now, ending a pending enrollment once it lists this machine. */
        checkEnrollment?: () => Promise<boolean>
        sync: { kinds: PiSyncKinds; handle: PiDeviceSyncHandle } | undefined
        /** Absent for a device-local host, which has no relay to reach a machine through. */
        octyMachines?: () => OctyMachines | undefined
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
  /** The session key Adea revoked this machine under: it serves only itself until that changes. */
  let relayRevokedFor: string | undefined
  /** Adea refused or closed the relay: the next reconcile asks about the pairing at once. */
  let pairingRecheckDue = false
  let refusedRecheckAt = -Infinity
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
  let hostedRetry: ReturnType<typeof setTimeout> | undefined
  let hostedFailures = 0
  const clearHostedRetry = () => {
    if (hostedRetry) clearTimeout(hostedRetry)
    hostedRetry = undefined
  }
  const scheduleHostedRetry = (failed = true) => {
    if (managerStopped || hostedRetry) return
    const first = options.hostedPairingRetryMs ?? HOSTED_PAIRING_RETRY_MS
    const wait = failed ? Math.min(first * 2 ** hostedFailures, HOSTED_PAIRING_RETRY_MAX_MS) : first
    if (failed) hostedFailures += 1
    hostedRetry = setTimeout(() => {
      hostedRetry = undefined
      void reconcile().catch(() => undefined)
    }, wait)
    ;(hostedRetry as { unref?: () => void }).unref?.()
  }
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
    const spendCapUsd = workspaceId ? options.spendCapUsd?.(workspaceId) : undefined
    const localSpendCapUsd = localWorkspaceId ? options.spendCapUsd?.(localWorkspaceId) : undefined
    const engineOff = options.engineOff?.() === true
    // The session's id, not its credential: a refresh rotates the credential of the same session.
    const scope = [session?.sessionId, workspaceId, localWorkspaceId]
    const key = JSON.stringify([
      ...scope,
      cortana?.contextEndpoint,
      cortana?.agentToken,
      spendCapUsd,
      engineOff,
    ])
    const localKey = JSON.stringify([
      'device-local',
      ...scope,
      localCortana?.contextEndpoint,
      localCortana?.agentToken,
      localSpendCapUsd,
      engineOff,
    ])
    return {
      session,
      workspaceId,
      localWorkspaceId,
      cortana,
      localCortana,
      spendCapUsd,
      localSpendCapUsd,
      engineOff,
      key,
      localKey,
    }
  }

  /** The target once the session's pending writes settled; a store that failed still throws. */
  const readSettledTarget = (settled: () => Promise<void>) =>
    readSettledCredential(settled, readTarget)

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
    if (options.enabled && !options.enabled()) {
      relayUpdateRequiredFor = undefined
      relayRevokedFor = undefined
      const stopped = await stopRunning()
      return stopped ? 'disabled' : 'host_not_ready'
    }
    let target
    try {
      target = options.sessionSettled
        ? await readSettledTarget(options.sessionSettled)
        : readTarget()
    } catch {
      relayUpdateRequiredFor = undefined
      relayRevokedFor = undefined
      // A Keychain failure is not "signed out": nothing serves until the store answers again.
      const stopped = await stopRunning()
      if (managerStopped || capturedGeneration !== generation) return 'idle'
      return stopped ? 'credential_store_unavailable' : 'host_not_ready'
    }
    const { session, workspaceId, cortana, spendCapUsd, engineOff, key } = target
    if (relayUpdateRequiredFor !== key) relayUpdateRequiredFor = undefined
    if (relayRevokedFor !== key) relayRevokedFor = undefined
    if (running?.state === 'store_held') {
      if (!(await stopRunning())) return 'host_not_ready'
      // A timed-out host may exit between reconciles. Retry its stop above, then make sure this
      // reconcile still owns the same scope before it can create a replacement.
      if (!targetIsCurrent(target, capturedGeneration)) return 'idle'
    }
    const isCurrent = async () => {
      // A refresh may be saving the same session right now. Wait for it, so that a pending write is
      // not taken for another scope; a failed store or another session still stops the host below.
      if (options.sessionSettled)
        await readSettledTarget(options.sessionSettled).catch(() => undefined)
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
    if (!session || !workspaceId || !UUID.test(workspaceId)) {
      hostedFailures = 0
      clearHostedRetry()
      options.onServingLocally?.(session ? 'no_signed_in_workspace' : 'signed_out')
      return startDeviceLocal(target, capturedGeneration)
    }
    if (running?.key === key) {
      // A refreshed credential of the same session: the running rounds present it from now on.
      if (running.liveSession) Object.assign(running.liveSession, session)
      if (pairingRecheckDue || now() - running.pairedAt >= PAIRING_RECHECK_MS) {
        pairingRecheckDue = false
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
            install: options.machine === 'vps' ? 'server' : 'desktop',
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
            relayRevokedFor = error.code === 'revoked' ? key : undefined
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
    if (
      running &&
      !STOPPED_HOST_STATES.has(running.state) &&
      options.turnUnderWay?.(running.local.pairing.runtimeNodeRefId)
    ) {
      scheduleHostedRetry(false)
      return hostStatus(running)
    }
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
        install: options.machine === 'vps' ? 'server' : 'desktop',
        fetchImpl: options.fetchImpl,
      })
    } catch (error) {
      if (!(await isCurrent())) return 'idle'
      const code = error instanceof PiDevicePairingError ? error.code : 'unreachable'
      if (code === 'update_required') relayUpdateRequiredFor = key
      else if (code === 'revoked') {
        relayUpdateRequiredFor = undefined
        relayRevokedFor = key
      } else {
        // Offline or refused for now: pair again on its own, so a signed-in workspace gets this
        // machine as soon as Adea takes it, not at the next relaunch.
        scheduleHostedRetry()
      }
      options.onHostedPairingFailed?.(code)
      // Not reachable, refused or revoked: the agent does not wait on Adea.
      return startDeviceLocal(target, capturedGeneration)
    }
    if (!(await isCurrent())) return 'idle'
    hostedFailures = 0
    clearHostedRetry()
    relayUpdateRequiredFor = undefined
    relayRevokedFor = undefined
    options.onHostedPaired?.(workspaceId)
    try {
      pairing = pinRelayPrimary(options.credentialStore, pairing)
    } catch (error) {
      // The hosted relay is not trusted, so it is not started; the agent still runs locally.
      await startDeviceLocal(target, capturedGeneration)
      if (error instanceof PiDeviceRelayPinStoreError) {
        // The key did not change; the store could not answer. Try again, like an offline pairing.
        scheduleHostedRetry()
        return error.action === 'read' ? 'relay_pin_unreadable' : 'relay_pin_not_saved'
      }
      return 'relay_primary_changed'
    }
    if (!(await isCurrent())) return 'idle'
    if (!(await stopRunning())) return 'host_not_ready'
    if (!targetIsCurrent(target, capturedGeneration)) return 'idle'
    let hostState: PiHostState = 'running'
    const keyringStatePath = relayKeyringStatePath(options.dataDir, pairing)
    // The host's first relay keyring extends the head this machine paired with (CP190-F45).
    try {
      seedPairingKeyringHead(keyringStatePath, pairing)
    } catch {
      // Not written: the host still refuses a keyring older than one it or this desktop accepted.
    }
    // Octy's machines tool (octy-machines.ts): the bridge listens before the host starts, so the
    // host is launched with its address; it answers 503 until the sender below is set.
    let octyMachines: OctyMachines | undefined
    const octyBridge =
      options.bundle.octyMachines === 1
        ? startOctyMachinesBridge({ machines: () => octyMachines })
        : undefined
    const host = startHost({
      bundle: options.bundle,
      ...(octyBridge ? { octyMachines: { url: octyBridge.url, token: octyBridge.token } } : {}),
      dataDir: piHostDataDir(options.dataDir, pairing.controlPlaneWorkspaceId),
      port,
      pidFile: join(options.dataDir, 'pi-host.pid'),
      pairing,
      identity,
      // Every host opens the wraps a manager made for this machine: any manager may start a version.
      contentKeyWrapsFile: hostContentKeyWrapsPath(options.dataDir, pairing),
      keyringHeadFile: keyringHeadPath(keyringStatePath),
      ...workspaceFoldersFile(),
      ...(options.machine ? { machine: options.machine } : {}),
      ...(cortana ? { cortana } : {}),
      ...(spendCapUsd ? { spendCapUsd } : {}),
      ...(engineOff ? { engineOff } : {}),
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
    const ownKeys = relaySigningKeyPairFromSeed('device', identity.relaySecrets.signingSeed).then(
      (signing) => new Set([signing.keyId])
    )
    // One store for the gate and for Dev requests, so a grant answered at the prompt counts for both.
    const controlGrants = createControlGrantStore({ path: controlGrantsPath(options.dataDir) })
    const peerDevHost = options.peerDevHost
    // Octy is a controller of its own (adea#313): its Dev requests carry its key, and its grant
    // here decides them. Only the machine the workspace names as Octy's now may send them; the
    // choice is read again after a short while, so a move is followed within a minute.
    let octyHostRead: { at: number; host: Promise<OctyHost> } | undefined
    const octyHost = (): Promise<OctyHost> => {
      if (octyHostRead && now() - octyHostRead.at < OCTY_HOST_TTL_MS) return octyHostRead.host
      const chosen = (async (): Promise<OctyHost> => {
        const choice = await relayOctyHost(keyringInput)
        if (!choice) return undefined
        if (choice.host === 'off') return 'off'
        if (choice.host !== null) return { deviceId: choice.host }
        const keyring = await storedRelayKeyring(keyringStatePath, pairing)
        return keyring ? { deviceId: keyringGenesis(keyring).deviceId } : undefined
      })()
      octyHostRead = { at: now(), host: chosen }
      // An answer that could not be read is asked again next time.
      void chosen.then((read) => {
        if (read === undefined && octyHostRead?.host === chosen) octyHostRead = undefined
      })
      return chosen
    }
    // Whatever this relay still asks its person is withdrawn when it stops.
    const relayStopped = new AbortController()
    const octyGate = createOctyGate({
      store: controlGrants,
      workspaceId,
      relayWorkspaceId: pairing.controlPlaneWorkspaceId,
      host: octyHost,
      ...(options.confirmRelaySession
        ? {
            ask: async (prompt: OctyAccessPrompt) =>
              options.confirmRelaySession!(
                await octyControlPrompt(keyringInput, prompt),
                relayStopped.signal
              ),
          }
        : {}),
    })
    const peerDev = peerDevHost
      ? createDirectDevHandler({
          keyring: async () => {
            const keyring = await storedRelayKeyring(keyringStatePath, pairing)
            if (!keyring) throw new Error('PI_RELAY_KEYRING_UNAVAILABLE')
            return keyring
          },
          workspaceId: pairing.controlPlaneWorkspaceId,
          deviceId: pairing.runtimeNodeRefId,
          principalId: pairing.relay.principalId,
          relaySecrets: identity.relaySecrets,
          grants: controlGrants,
          peerId: accountControlPeerId,
          payloadSchemaVersion: PEER_DEV_RELAY_SCHEMA_VERSION,
          octy: { payloadSchemaVersion: PEER_DEV_OCTY_RELAY_SCHEMA_VERSION, gate: octyGate },
          host: (request, caller) => {
            const runtime = peerDevHost()
            if (!runtime)
              return Promise.resolve({ status: 503, body: { code: 'PEER_DEV_HOST_OFFLINE' } })
            return runtime(request, caller)
          },
        })
      : undefined
    const contentKeysInput = async () => ({
      ...keyringInput,
      recipientKeyId: [...(await ownKeys)][0]!,
      keyringStatePath,
      headers: () => desktopHeaders(keyringInput),
      wrapsPath: hostContentKeyWrapsPath(options.dataDir, pairing),
    })
    // The content keys this machine kept from its wraps, newest first.
    const contentKeys = async () => (await keptSyncContentKeys(await contentKeysInput())?.()) ?? []
    const { roamGroups } = options
    const roam = roamGroups
      ? createRoamRelay({
          dir: join(options.dataDir, 'roam-relay', pairing.controlPlaneWorkspaceId),
          turns: roamGroups.turns(workspaceId),
          on: () => roamGroups.on(workspaceId),
          closed: roamGroups.closed,
          paid: () => roamGroups.paid(workspaceId),
          workspaceId: pairing.controlPlaneWorkspaceId,
          deviceId: pairing.runtimeNodeRefId,
          principalId: pairing.relay.principalId,
          relaySecrets: identity.relaySecrets,
          keyring: () => storedRelayKeyring(keyringStatePath, pairing),
          contentKeys,
        })
      : undefined
    if (roam) roamGroups?.started(workspaceId, roam)
    const relay = startRelay({
      cloudOrigin: options.cloudOrigin,
      pairing,
      identity,
      hostOrigin: `http://127.0.0.1:${port}`,
      hostReady: () => host.ready(),
      recheckHost: () => host.recheck(),
      // Adea refused the socket, or closed it on a revoke: ask about the pairing now.
      onRefused: () => {
        if (now() - refusedRecheckAt < PAIRING_REFUSED_RECHECK_MS) return
        refusedRecheckAt = now()
        pairingRecheckDue = true
        void reconcile().catch(() => undefined)
      },
      // This machine's own say over who may command it, on top of the keyring the host verifies.
      ...(peerDev ? { peerDev } : {}),
      ...(roam ? { roam } : {}),
      gate: createAccountControlGate({
        store: controlGrants,
        workspaceId: pairing.controlPlaneWorkspaceId,
        deviceId: pairing.runtimeNodeRefId,
        deviceSigningKeyId: () => deviceSigningKey(identity).then(({ keyId }) => keyId),
        keyring: () => storedRelayKeyring(keyringStatePath, pairing),
        own: () => ownKeys,
        ownWindow: (entry: AuthorizedSenderKey) =>
          isOwnWindowEntry(entry, {
            principalId: pairing.relay.principalId,
            ...(options.isOwnWindow ? { isOwnWindow: options.isOwnWindow } : {}),
          }),
        // A key the keyring lists asks this machine's person before it first controls it.
        ...(options.confirmRelaySession
          ? {
              ask: async (entry: AuthorizedSenderKey) =>
                options.confirmRelaySession!(
                  await controlPrompt(keyringInput, entry),
                  relayStopped.signal
                ),
            }
          : {}),
      }),
    })
    const liveSession: LiveSession = { ...session }
    const keyringInput = {
      cloudOrigin: options.cloudOrigin,
      shellOrigin: options.shellOrigin,
      session: liveSession,
      workspaceId,
      pairing,
      identity,
      statePath: keyringStatePath,
      fetchImpl: options.fetchImpl,
    }
    // Once a workspace seals its names it keeps doing so, also after a restart.
    const sealsNamesPath = `${keyringStatePath}.seals-names`
    const sealsNames = async () => {
      if (existsSync(sealsNamesPath)) return true
      if (!(await workspaceSealsNames(keyringInput))) return false
      writeFileDurably(sealsNamesPath, '')
      return true
    }
    if (octyBridge)
      octyMachines = createOctyMachines({
        workspaceId,
        relayWorkspaceId: pairing.controlPlaneWorkspaceId,
        deviceId: pairing.runtimeNodeRefId,
        relaySecrets: identity.relaySecrets,
        // The bundle's digest is verified before each start, so its release is what is running.
        asksBeforeChanges: options.bundle.octyApprovals === 1,
        octyKeys: createOctyIdentityStore({
          path: octyIdentityPath(options.dataDir),
          key: () => deriveOctyIdentityKey(loadPiDeviceSeed(options.credentialStore)),
        }),
        octyHost,
        keyring: () => storedRelayKeyring(keyringStatePath, pairing),
        nodes: () => workspaceRuntimeNodes(keyringInput),
        post: (runtimeNodeId, envelope) =>
          cloudFetch(options.fetchImpl)(
            `${options.cloudOrigin}/api/v1/workspaces/${encodeURIComponent(workspaceId)}/runtime-nodes/${encodeURIComponent(runtimeNodeId)}/relay`,
            {
              method: 'POST',
              headers: desktopHeaders(keyringInput),
              body: envelope,
              redirect: 'manual',
              signal: AbortSignal.timeout(OCTY_MACHINES_RELAY_TIMEOUT_MS),
            }
          ),
        octyHere: (): OctyMachineAccess => {
          try {
            return octyAccess(controlGrants, workspaceId).access
          } catch {
            return 'unknown'
          }
        },
        octyOffHere: () => octyTurnedOff(controlGrants, workspaceId),
        resultSeal: async () => {
          if (!(await sealsNames())) return undefined
          // The newest version, read now: the kept ones only open, and may be from before someone left.
          const [contentKey] = await syncContentKeys(await contentKeysInput())()
          if (!contentKey) throw new Error('RELAY_CONTENT_KEY_UNAVAILABLE')
          return {
            contentKey,
            workspaceId: pairing.controlPlaneWorkspaceId,
            refKey: deriveResultRefKey(loadPiDeviceSeed(options.credentialStore)),
          }
        },
        // Octy's finished deliverables become workspace artifacts for Results (adea#447).
        createArtifact: (artifact) =>
          cloudFetch(options.fetchImpl)(
            `${options.cloudOrigin}/api/v1/workspaces/${encodeURIComponent(workspaceId)}/artifacts`,
            {
              method: 'POST',
              headers: desktopHeaders(keyringInput),
              body: JSON.stringify(artifact),
              redirect: 'manual',
              signal: AbortSignal.timeout(OCTY_MACHINES_RELAY_TIMEOUT_MS),
            }
          ),
      })
    // Every machine keeps the content key wraps the managers made for it where its host reads
    // them, now and every membership round, so a rotation reaches the host without a restart.
    // The keyring is read first, so wraps from a manager added since are accepted.
    // Grants listed under a key's code take the machine's name, or say whose session it is.
    // A machine Adea lists under no name is asked about again only after a while: this runs every
    // minute, and each ask reads the workspace's machines.
    const unnamedAt = new Map<string, number>()
    const grantDeviceName = async (deviceId: string) => {
      if (now() - (unnamedAt.get(deviceId) ?? -Infinity) < UNNAMED_DEVICE_RETRY_MS) return undefined
      const name = await relayDeviceName(keyringInput, deviceId)
      if (name?.trim()) unnamedAt.delete(deviceId)
      else unnamedAt.set(deviceId, now())
      return name
    }
    const nameGrants = () =>
      storedRelayKeyring(keyringStatePath, pairing).then((keyring) =>
        keyring
          ? nameControlGrants({
              store: controlGrants,
              workspaceId: pairing.controlPlaneWorkspaceId,
              keyring,
              principalId: pairing.relay.principalId,
              deviceName: grantDeviceName,
            })
          : 0
      )
    // The two minute loops below read the keyring at the same moment; one read from Adea answers
    // both (`RELAY_KEYRING_SHARE_MS`, adea#292), and brings this machine's content key wraps.
    const loopKeyringInput = ownKeys.then(([contentKeyRecipient]) => ({
      ...keyringInput,
      shareKeyringReads: true,
      ...(contentKeyRecipient ? { contentKeyRecipient } : {}),
    }))
    const keepWraps = () =>
      void loopKeyringInput
        .then(verifiedRelayKeyring)
        .catch(() => undefined)
        .then(async () =>
          keepHostContentKeyWraps({ ...(await loopKeyringInput), dataDir: options.dataDir })
        )
        .catch(() => undefined)
        .then(nameGrants)
        .catch(() => undefined)
    const wrapsKeeper = setInterval(() => {
      relay.tick?.()
      keepWraps()
    }, RELAY_MEMBERSHIP_POLL_MS)
    // A manager device keeps the workspace's sender keyring published, and wraps the content key,
    // before this machine's host reads its own wraps; a failure is retried on the next reconcile
    // and never stops this machine's own host. Any other machine does nothing there.
    void publishKeyring(keyringInput)
      .catch(() => 'refused')
      .finally(keepWraps)
    // It also answers members' sessions asking for the workspace's keys, one prompt at a time.
    const confirm = options.confirmRelaySession
    let answering = false
    // Both sign keyring revisions, so they never run at the same time.
    let revoking = false
    const approvalPoll = createRelayApprovalPoll({
      now,
      blocked: () => revoking,
      ...(options.relayAttended ? { attended: options.relayAttended } : {}),
      ...(options.relayEager ? { eager: options.relayEager } : {}),
      run: async () => {
        answering = true
        let refusedStep: string | undefined
        try {
          const result = await answerApprovals({
            ...keyringInput,
            confirm: confirm!,
            signal: relayStopped.signal,
            onRefused: (step) => {
              refusedStep ??= step
            },
          }).catch((error: unknown) => {
            options.onApprovalRound?.('failed')
            throw error
          })
          options.onApprovalRound?.(
            typeof result === 'object' ? 'answered' : result,
            result === 'refused' ? refusedStep : undefined
          )
          return result
        } finally {
          answering = false
        }
      },
    })
    // Every machine asks; one that does not manage the keyring hears `not_manager` and waits.
    const approvals = confirm
      ? setInterval(() => {
          relay.tick?.()
          void approvalPoll.tick()
        }, RELAY_APPROVAL_POLL_MS)
      : undefined
    const wake = approvals ? () => void approvalPoll.wake() : undefined
    wakeApprovals = wake
    // A manager also revokes the keys of members who left, which rotates the content key. Two
    // managers that do so at once sign one revision each; Adea keeps the first, and the other
    // signs again on top of it.
    const departures = setInterval(() => {
      if (revoking || answering) return
      revoking = true
      void loopKeyringInput
        .then(revokeDepartures)
        .catch(() => 'refused')
        .finally(() => {
          revoking = false
        })
    }, RELAY_MEMBERSHIP_POLL_MS)
    // A machine not on the keyring asks the manager devices to add its key, until one signs it in.
    let enrolling = false
    let pending:
      | (RelayDeviceApprovalRequest & { approvers?: readonly PiRelayApprover[] })
      | undefined
    let stopped = false
    const enrollTick = async (retry = false): Promise<boolean> => {
      if (stopped || enrolling || (retry && !pending?.denied)) return false
      enrolling = true
      try {
        const state = await isEnrolled(keyringInput, retry ? undefined : pending?.requestId)
        if (stopped || !targetIsCurrent(target, capturedGeneration)) return false
        if (state === 'manager' || state === 'enrolled') {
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
        const approvers = await listApprovers(keyringInput).catch(() => [])
        if (stopped || !targetIsCurrent(target, capturedGeneration)) return false
        pending = { ...asked, approvers }
        options.onEnrollment?.({
          state: 'waiting',
          code: asked.fingerprint,
          expiresAt: asked.expiresAt,
          approvers,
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
        signedIn: Object.freeze({
          sessionId: session.sessionId,
          contentKeys,
        }),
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
              approvers: pending.approvers ?? [],
              ...(pending.denied ? { denied: true, deviceId: pairing.runtimeNodeRefId } : {}),
            }
          : undefined,
      retryEnrollment: () => enrollTick(true),
      checkEnrollment: () => enrollTick(),
      sync: undefined,
      octyMachines: () => octyMachines,
      stop() {
        if (shutdown) return shutdown
        if (!stopped) {
          stopped = true
          relayStopped.abort()
          clearInterval(enrollment)
          approvalPoll.stop()
          if (wakeApprovals === wake) wakeApprovals = undefined
          if (approvals) clearInterval(approvals)
          clearInterval(departures)
          clearInterval(wrapsKeeper)
          octyMachines = undefined
          octyBridge?.stop()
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
    // Sync follows the relay: same session, workspace and keys, stopped with it.
    reconcileSync(running)
    return hostStatus(running)
  }

  /**
   * Serves this machine's own Pi host on its device-local pairing: no account, no pairing call, no
   * relay, no keyring and no sync. A hosted pairing replaces it when one succeeds.
   */
  async function startDeviceLocal(
    target: ReturnType<typeof readTarget>,
    capturedGeneration: number
  ): Promise<PiDeviceStatus> {
    const {
      localWorkspaceId,
      localKey: key,
      localCortana: cortana,
      localSpendCapUsd: spendCapUsd,
      engineOff,
    } = target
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
      // The local session installs a keyring on this host too (host-session.ts). A host that names
      // no head file refuses every keyring (pi-host 10.3.7 and later), so without it each local call
      // failed with LOCAL_HOST_KEYRING_REFUSED. No desktop keyring backs a device-local pairing, so
      // the file stays absent and the host anchors its first keyring to this machine's own key.
      keyringHeadFile: keyringHeadPath(relayKeyringStatePath(options.dataDir, pairing)),
      ...workspaceFoldersFile(),
      ...(options.machine ? { machine: options.machine } : {}),
      ...(cortana ? { cortana } : {}),
      ...(spendCapUsd ? { spendCapUsd } : {}),
      ...(engineOff ? { engineOff } : {}),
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

  /** Starts or stops sync, or starts it again with other parts, to match the person's choice. */
  function reconcileSync(entry: NonNullable<typeof running>) {
    if (!entry.keyringInput) return
    const kinds = syncTarget()
    if (
      entry.sync &&
      kinds &&
      samePiSyncKinds(entry.sync.kinds, kinds) &&
      // Sync ends by itself when the copy is deleted elsewhere; turned on again, it starts anew.
      entry.sync.handle.status?.().state !== 'stopped'
    )
      return
    entry.sync?.handle.stop()
    entry.sync = kinds
      ? {
          kinds,
          handle: startSync({
            ...entry.keyringInput,
            dataDir: options.dataDir,
            kinds,
            // The host's sessions join the log as session history; read on loopback each round.
            piHost: () => (running === entry ? entry.local : undefined),
            enrollment: () => (running === entry ? entry.pendingEnrollment?.() : undefined),
            ...(options.harnessSessions ? { harness: options.harnessSessions } : {}),
            ...(options.roamHistory ? { roam: options.roamHistory } : {}),
            ...(options.onSyncedCopyDeleted ? { onCopyDeleted: options.onSyncedCopyDeleted } : {}),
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
      // A relay pin refusal stays reported while the device-local host keeps the agent running.
      const current = running && !RELAY_PIN_STATUSES.has(status) ? hostStatus(running) : status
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
      if (relayRevokedFor !== undefined) return 'revoked'
      return running?.keyringInput && running.state !== 'store_held' ? 'paired' : 'local'
    },
    localHost: () => running?.local,
    octyMachines: (workspaceId) =>
      running?.local.workspaceId === workspaceId ? running.octyMachines?.() : undefined,
    hostPid: () => running?.host.pid?.(),
    signingPublicKey() {
      try {
        return derivePiDeviceIdentity(loadPiDeviceSeed(options.credentialStore)).signingPublicKey
      } catch {
        return undefined
      }
    },
    hostPort: () => port,
    deviceSync: () => running?.sync,
    async eraseDeviceSync() {
      const entry = running
      if (!entry?.keyringInput) return 'not_running'
      entry.sync?.handle.stop()
      entry.sync = undefined
      return eraseSync({ ...entry.keyringInput, dataDir: options.dataDir })
    },
    thisDevice(workspaceId) {
      if (running?.local.workspaceId !== workspaceId) return undefined
      const { runtimeNodeId, runtimeNodeRefId } = running.local.pairing
      return { runtimeNodeId, deviceId: runtimeNodeRefId }
    },
    pendingEnrollment(workspaceId) {
      if (
        running?.local.workspaceId !== workspaceId ||
        options.currentWorkspaceId() !== workspaceId
      )
        return undefined
      return running.pendingEnrollment?.()
    },
    async setDeviceManager(workspaceId, deviceId, manage) {
      const input = running?.local.workspaceId === workspaceId ? running.keyringInput : undefined
      if (!input) return 'not_running'
      return setManager({ ...input, deviceId, manage }).catch(() => 'refused' as const)
    },
    async managerChoice(workspaceId) {
      const input = running?.local.workspaceId === workspaceId ? running.keyringInput : undefined
      if (!input) return null
      return relayManagerChoice(input).catch(() => null)
    },
    async chooseManagers(workspaceId, deviceIds) {
      const input = running?.local.workspaceId === workspaceId ? running.keyringInput : undefined
      if (!input) return 'not_running'
      return chooseRelayManagers({ ...input, deviceIds }).catch(() => 'refused' as const)
    },
    async revokeDevice(workspaceId, deviceId) {
      const input = running?.local.workspaceId === workspaceId ? running.keyringInput : undefined
      if (!input) return 'not_running'
      const members = await relayKeyringMembers(input).catch(() => null)
      const member = members?.find(
        (entry) => entry.kind === 'device' && entry.deviceId === deviceId
      )
      if (!member) return 'refused'
      return revokeRelaySessionKey({ ...input, senderKeyId: member.senderKeyId }).catch(
        () => 'refused' as const
      )
    },
    async recoveryKeyStatus(workspaceId) {
      const input = running?.local.workspaceId === workspaceId ? running.keyringInput : undefined
      if (!input) return null
      return relayRecoveryKeyStatus(input).catch(() => null)
    },
    async createRecoveryKey(workspaceId) {
      const input = running?.local.workspaceId === workspaceId ? running.keyringInput : undefined
      if (!input) return 'not_running'
      return createRelayRecoveryKey(input).catch(() => 'refused' as const)
    },
    async useRecoveryKey(workspaceId, code) {
      const entry = running?.local.workspaceId === workspaceId ? running : undefined
      const input = entry?.keyringInput
      if (!entry || !input) return 'not_running'
      const used = await useRelayRecoveryKey({ ...input, code }).catch(() => 'refused' as const)
      // The enrollment poll sees the new keyring and stops asking.
      if (used === 'approved' || used === 'manager') void entry.checkEnrollment?.()
      return used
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
      running?.sync?.handle.wake?.()
    },
    stop() {
      managerStopped = true
      clearHostedRetry()
      foldersKeeper?.stop()
      generation += 1
      if (managerStopPromise) return managerStopPromise
      managerStopPromise = stopRunning().finally(() => {
        if (managerStopPromise && running) managerStopPromise = undefined
      })
      return managerStopPromise
    },
  }
}

/** Loads the sync engine only once sync is on, so a machine without it never loads it. */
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
    status: () => handle?.status?.() ?? { state: stopped ? 'stopped' : 'starting' },
    wake: () => handle?.wake?.(),
    synced: () => handle?.synced?.(),
    usage: async () => handle?.usage?.(),
    syncNow: async () => (await handle?.syncNow?.()) ?? { state: stopped ? 'stopped' : 'starting' },
  }
}

/**
 * Where a packaged app ships its staged Pi host bundle (electrobun.config.ts copies it under
 * `Resources/app`), relative to the app's bundled Bun: `Contents/MacOS/bun` on macOS,
 * `app/bin/bun(.exe)` on Linux and Windows, so `../Resources/app` from either. Undefined when the
 * shell is not packaged (no macOS bundle found and not a release build) or the file is missing, so
 * a repo run never picks up a stray bundle. Before this, only a macOS `.app` counted as packaged
 * and the installed Windows and Linux apps never started their Pi host (`no_bundle`).
 */
export function packagedPiHostBundlePath(
  execPath: string,
  packaged: boolean,
  exists: (path: string) => boolean = existsSync
): string | undefined {
  if (!packaged) return undefined
  const path = join(dirname(execPath), '..', 'Resources', 'app', 'pi-host', 'pi-host.js')
  return exists(path) ? path : undefined
}

/**
 * The pinned bundle the live runner staged for the developer app (scripts/desktop/live-pi-host.ts),
 * for a developer build that is not laid out as a package (Linux). Its digest is checked against
 * the pin like any other; a release build never looks at it.
 */
export function developerPiHostBundlePath(
  environment: Record<string, string | undefined>,
  developerApp: boolean,
  exists: (path: string) => boolean = existsSync
): string | undefined {
  const path = environment.ADEA_LIVE_PI_HOST_BUNDLE
  return developerApp && path && exists(path) ? path : undefined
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
  // A development bundle built from a Control Plane that takes Octy's machines bridge says so.
  if (!releaseBuild && path && sha256)
    return {
      path,
      sha256,
      ...(environment.ADEA_PI_HOST_BUNDLE_OCTY_MACHINES === '1' ? { octyMachines: 1 } : {}),
      // The pinned file named by hand asks as the pin does; any other build has to say that it does.
      ...(environment.ADEA_PI_HOST_BUNDLE_OCTY_APPROVALS === '1' ||
      (sha256 === PI_HOST_BUNDLE_PIN?.sha256 && releaseAsksForOcty(PI_HOST_BUNDLE_PIN.release))
        ? { octyApprovals: 1 }
        : {}),
      ...(environment.ADEA_PI_HOST_BUNDLE_ENGINE_SWITCH === '1' ||
      (sha256 === PI_HOST_BUNDLE_PIN?.sha256 && releaseHasEngineSwitch(PI_HOST_BUNDLE_PIN.release))
        ? { engineSwitch: 1 }
        : {}),
    }
  if (packagedPath && PI_HOST_BUNDLE_PIN)
    return {
      path: packagedPath,
      sha256: PI_HOST_BUNDLE_PIN.sha256,
      release: PI_HOST_BUNDLE_PIN.release,
      ...(PI_HOST_BUNDLE_PIN.storeOwnershipProtocol === 1 ? { storeOwnershipProtocol: 1 } : {}),
      ...(PI_HOST_BUNDLE_PIN.octyMachines === 1 ? { octyMachines: 1 } : {}),
      ...(releaseAsksForOcty(PI_HOST_BUNDLE_PIN.release) ? { octyApprovals: 1 } : {}),
      ...(releaseHasEngineSwitch(PI_HOST_BUNDLE_PIN.release) ? { engineSwitch: 1 } : {}),
      ...(PI_HOST_BUNDLE_PIN.piRuntime ? { piRuntime: PI_HOST_BUNDLE_PIN.piRuntime } : {}),
    }
  return undefined
}

/**
 * The prompt when Octy first sends this machine work (octy-gate.ts): the same control prompt any
 * other controller raises, named Octy, with Octy's key's code to compare.
 */
async function octyControlPrompt(
  input: KeyringInput,
  prompt: OctyAccessPrompt
): Promise<RelaySessionApprovalPrompt> {
  return {
    workspaceId: input.workspaceId,
    requestId: `control:octy:${input.workspaceId}`,
    kind: 'control',
    memberName: 'Octy',
    isSelf: true,
    access: prompt.access === 'full' ? 'commands' : 'content',
    label: 'Octy',
    sessionFingerprint: prompt.code,
    deviceFingerprint: await piRelayKeyFingerprint(input.pairing.relay.primarySigningPublicKey),
    requestedAt: (input.now?.() ?? new Date()).toISOString(),
  }
}

/**
 * The question this machine's person answers before a key the keyring lists first controls it: the
 * machine by the name it was given, else what kind of session asks and whose it is, and its access.
 */
async function controlPrompt(
  input: KeyringInput,
  entry: AuthorizedSenderKey
): Promise<RelaySessionApprovalPrompt> {
  const isSelf = entry.principalId === input.pairing.relay.principalId
  const name =
    entry.kind === 'device' && entry.deviceId !== undefined
      ? await relayDeviceName(input, entry.deviceId).catch(() => undefined)
      : undefined
  return {
    workspaceId: input.workspaceId,
    requestId: `control:${entry.senderKeyId}`,
    kind: 'control',
    memberName: isSelf ? 'You' : 'A workspace member',
    isSelf,
    access: relayKeyAccess(entry.scope),
    label: controllerLabel({ kind: entry.kind, isSelf, ...(name ? { name } : {}) }),
    sessionFingerprint: await piRelayKeyFingerprint(entry.signingPublicKey),
    deviceFingerprint: await piRelayKeyFingerprint(input.pairing.relay.primarySigningPublicKey),
    requestedAt: (input.now?.() ?? new Date()).toISOString(),
  }
}
