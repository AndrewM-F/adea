// What the shell reads about the synced folder without loading the sync engine (whose protocol
// module the shell loads only once a folder is configured): where the folder lives by default and
// the shape of the engine's status.
import type { SyncedLibrary } from '@adea-ai/api-client/synced-library'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Where the synced folder lives unless the person picks another. */
export function defaultPiSyncRoot(home = homedir()): string {
  return join(home, 'Adea', 'Synced')
}

/**
 * Where a running engine stands: `starting` until its first round ends, `syncing` during a round,
 * then the last round's outcome. `storage_full`, `folder_missing` (its drive is not connected, say)
 * and `offline` are failures the person can act on.
 */
export type PiSyncPhase =
  | 'starting'
  | 'syncing'
  | 'synced'
  | 'waiting_for_key'
  | 'waiting_for_approval'
  | 'storage_full'
  | 'folder_missing'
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
  /** Other devices' versions kept beside a file because both changed it at once. */
  conflicts: number
  /**
   * Changes Adea refused for good (a revoked key, an oversized file). They stay listed until the
   * person has seen them or the same change lands again; never dropped silently.
   */
  refused?: number
}>

export type PiSyncUsage = Readonly<{ usedBytes: number; quotaBytes: number }>

/** A started synced folder, as the Pi device manager and Settings hold it. */
export type PiDeviceSyncHandle = Readonly<{
  stop(): void
  /** Where the engine stands; `starting` until it exists. */
  status?(): PiSyncStatus
  /**
   * The person chose the folder it already syncs: while that is `folder_missing`, it is filled again
   * from the log, as a newly chosen one is. Nothing is deleted on the other machines.
   */
  chooseAgain?(): void
  /** The workspace's encrypted storage and quota; undefined until the engine exists. */
  usage?(): Promise<PiSyncUsage | undefined>
  /** Runs a round now. */
  syncNow?(): Promise<PiSyncStatus>
  /**
   * This machine's reader of the encrypted sync log (Agent view's Synced section): files, artifacts
   * and session history, opened with this device's own key. Undefined until the engine exists.
   */
  synced?(): SyncedLibrary | undefined
}>
