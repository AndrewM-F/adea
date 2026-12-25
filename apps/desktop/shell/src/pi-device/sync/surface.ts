// What the shell reads about cloud sync without loading the sync engine (whose protocol module the
// shell loads only once sync is on): what can be synced and the shape of the engine's status.
import type { SyncedLibrary } from '@adea-ai/api-client/synced-library'

/** What a person can turn on, each on its own: Octy chats, coding agents' sessions, artifacts. */
export const PI_SYNC_KINDS = ['chats', 'agents', 'artifacts'] as const
export type PiSyncKind = (typeof PI_SYNC_KINDS)[number]
export type PiSyncKinds = Readonly<Record<PiSyncKind, boolean>>

/** Whether two choices send the same things. */
export function samePiSyncKinds(one: PiSyncKinds, other: PiSyncKinds): boolean {
  return PI_SYNC_KINDS.every((kind) => one[kind] === other[kind])
}

/**
 * Where a running engine stands: `starting` until its first round ends, `syncing` during a round,
 * then the last round's outcome. `storage_full` and `offline` are failures the person can act on.
 */
export type PiSyncPhase =
  | 'starting'
  | 'syncing'
  | 'synced'
  | 'waiting_for_key'
  | 'waiting_for_approval'
  | 'storage_full'
  | 'offline'
  | 'failed'
  | 'stopped'

/** An approval of this device that waits on a manager device. */
export type PiSyncApproval = Readonly<{
  /** Shown on both devices, so the person approves the device they mean. */
  fingerprint: string
  expiresAt: string
}>

export type PiSyncStatus = Readonly<{
  state: PiSyncPhase
  /** Set while `waiting_for_approval`. */
  approval?: PiSyncApproval
  /** When a round last finished in step with the log. */
  lastSyncedAt?: string
  /**
   * Changes Adea refused for good (a revoked key, an oversized file). They stay listed until the
   * person has seen them or the same change lands again; never dropped silently.
   */
  refused?: number
}>

export type PiSyncUsage = Readonly<{ usedBytes: number; quotaBytes: number }>

/** How asking Adea to delete the workspace's copy went; anything else throws. */
export type PiSyncErased = 'deleted' | 'not_manager'

/**
 * What to do here once another device deleted the copy: `off` when sync was turned off, `restart`
 * when the person turned it on after the copy was deleted, so a new one starts. `first` when sync
 * had not finished a round since it started.
 */
export type PiSyncCopyDeleted = (
  found: Readonly<{ first: boolean }>
) => Promise<'off' | 'restart'> | 'off' | 'restart'

/** Started sync, as the Pi device manager and Settings hold it. */
export type PiDeviceSyncHandle = Readonly<{
  stop(): void
  /** Where the engine stands; `starting` until it exists. */
  status?(): PiSyncStatus
  /** The workspace's encrypted storage and quota; undefined until the engine exists. */
  usage?(): Promise<PiSyncUsage | undefined>
  /** The person is back at the app: Adea is asked for news soon, and often again for a while. */
  wake?(): void
  /** Runs a round now. */
  syncNow?(): Promise<PiSyncStatus>
  /**
   * This machine's reader of the encrypted sync log (Agent view's Synced section): artifacts
   * and session history, opened with this device's own key. Undefined until the engine exists.
   */
  synced?(): SyncedLibrary | undefined
}>
