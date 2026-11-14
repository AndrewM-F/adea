// What this device knows about the synced folder, kept in the app data dir
// (components/pi-sync/<cpWorkspaceId>.json): the log cursor (also the rollback floor), the clock,
// and per item the opened head entries plus what the file on disk last matched. It holds paths, so
// it stays on this machine with owner-only permissions; nothing in it is ever sent anywhere.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { ContentSeal } from '@adea-ai/runtime-gateway-protocol/content-key'
import type { SyncHlc } from '@adea-ai/runtime-gateway-protocol/device-sync'

import type { OpenedSyncEntry } from '@adea-ai/api-client/device-sync'

import { writeFileDurably } from '../../durable-file'

/** A put or delete entry that no other known entry of its item replaces. */
export type SyncHead = Exclude<OpenedSyncEntry, { kind: 'rewrap' }>

export type SyncedItem = {
  itemId: string
  /** Where the item's file is in this folder; absent once it is deleted here. */
  path?: string
  /** The plaintext sha256 of the file on disk when it last matched the log. */
  sha256?: string
  size?: number
  mtimeMs?: number
  /** Local-only stat identity. Missing on older state, which is verified by hashing once. */
  metadata?: string
  /** The item's current heads; folding new entries onto them gives its next state. */
  heads: SyncHead[]
  /** The winning version's entry, object and sealed data key, once applied. */
  entryId?: string
  objectId?: string
  dataKey?: ContentSeal
  /** This device's last write for the item, until it comes back in a pull. */
  sent?: string
  /** The heads a local edit was based on, kept when a remote change arrived before it was sent. */
  base?: string[]
  /**
   * Copies of other devices' losing concurrent versions this device wrote. `metadata` is the
   * copy's local stat identity when it last matched `sha256`, so an untouched copy is not re-hashed.
   */
  copies?: { entryId: string; path: string; sha256: string; metadata?: string }[]
  /** This device's losing versions it already turned into their own item. */
  resolved?: string[]
  deletedAt?: string
}

export type PiSyncState = {
  version: 1
  /** The highest log seq applied; a log head below it is a rollback. */
  cursor: number
  hlc?: SyncHlc
  items: Record<string, SyncedItem>
  /** Objects whose version stopped being a head, and when; released after the history window. */
  superseded: { objectId: string; at: string }[]
}

export const emptyPiSyncState = (): PiSyncState => ({
  version: 1,
  cursor: 0,
  items: {},
  superseded: [],
})

export function piSyncStatePath(dataDir: string, controlPlaneWorkspaceId: string): string {
  return join(dataDir, 'components', 'pi-sync', `${controlPlaneWorkspaceId}.json`)
}

/** The stored state, a fresh one when none exists. A damaged file throws rather than resync. */
export function readPiSyncState(path: string): PiSyncState {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyPiSyncState()
    throw error
  }
  const value = JSON.parse(text) as PiSyncState
  if (
    value?.version !== 1 ||
    !Number.isSafeInteger(value.cursor) ||
    typeof value.items !== 'object' ||
    !Array.isArray(value.superseded)
  )
    throw new Error('SYNC_STATE_INVALID')
  return value
}

/** The state file's text. */
export function serializePiSyncState(state: PiSyncState): string {
  return `${JSON.stringify(state)}\n`
}

/** Written to a temporary file and renamed, so a crash leaves the old state or the new one. */
export function writePiSyncState(
  path: string,
  state: PiSyncState,
  text: string = serializePiSyncState(state)
): void {
  writeFileDurably(path, text)
}
