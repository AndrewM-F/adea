// Where this device is in the workspace's sync log, kept in the app data dir
// (components/pi-sync/<cpWorkspaceId>.json): the log cursor (also the rollback floor) and the clock.
// Also the file helpers the writers and readers of the log keep their own state with.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { SyncHlc } from '@adea-ai/runtime-gateway-protocol/device-sync'

import { writeFileDurablyAsync } from '../../durable-file'
import { isNewerFormat, readSaved, setAsideUnusable } from '../../set-aside'

export type PiSyncState = {
  version: 1
  /** The highest log seq read; a log head below it is a rollback. */
  cursor: number
  hlc?: SyncHlc
}

export function piSyncStatePath(dataDir: string, controlPlaneWorkspaceId: string): string {
  return join(dataDir, 'components', 'pi-sync', `${controlPlaneWorkspaceId}.json`)
}

/** The stored state, a fresh one when none exists. A damaged file throws rather than resync. */
export function readPiSyncState(path: string): PiSyncState {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, cursor: 0 }
    throw error
  }
  const value = JSON.parse(text) as PiSyncState
  if (value?.version !== 1 || !Number.isSafeInteger(value.cursor))
    throw new Error('SYNC_STATE_INVALID')
  return { version: 1, cursor: value.cursor, ...(value.hlc ? { hlc: value.hlc } : {}) }
}

/**
 * The state file's text. `items` and `superseded` held the synced folder of earlier versions; they
 * stay, empty, so such a version still opens the file.
 */
export function serializePiSyncState(state: PiSyncState): string {
  return `${JSON.stringify({ ...state, items: {}, superseded: [] })}\n`
}

/**
 * A view that only repeats what the log says, a fresh one when none exists. A damaged file is set
 * aside and the log is read again, so it never stops sync; one from a newer version still throws.
 */
export function readLogView<View extends { version: 1 }>(
  path: string,
  whole: (value: View) => boolean,
  empty: () => View,
  log: (code: string) => void
): View {
  const text = readSaved(path)
  if (text === undefined) return empty()
  let value: View | undefined
  try {
    value = JSON.parse(text) as View
  } catch {
    // Damaged: set aside below.
  }
  if (value?.version === 1 && whole(value)) return value
  if (isNewerFormat(value?.version, 1)) throw new Error('SYNC_STATE_INVALID')
  setAsideUnusable(path)
  log('SYNC_VIEW_SET_ASIDE')
  return empty()
}

/** A whole state file: its text, whole or in chunks. */
export type StateBytes = string | readonly string[]

/**
 * Writes the state off the main thread. A state file can be several MB, and
 * writing it with a synchronous write, fsync, rename and directory fsync blocked the
 * shell for 12-22 ms (more under load) on every save. `write` queues the text and returns at once;
 * the writes run one after another, each through a temporary file, fsync, rename and directory
 * fsync, so a crash leaves the old state or a complete new one. Texts queued while one is being
 * written collapse into the newest: every write is a whole state, so the ones in between add
 * nothing. A failed write is answered by the next `idle` (and the text is not considered saved).
 */
export function createPiSyncStateWriter(
  path: string,
  writeFile: (path: string, text: StateBytes) => Promise<void> = writeFileDurablyAsync
) {
  let queued: StateBytes | undefined
  let draining: Promise<void> | undefined
  let failure: { error: unknown } | undefined

  async function drain() {
    try {
      while (queued !== undefined) {
        const text = queued
        queued = undefined
        try {
          await writeFile(path, text)
        } catch (error) {
          failure ??= { error }
        }
      }
    } finally {
      draining = undefined
    }
  }

  return {
    /** Queues `text` (or its bytes, in chunks) as the state to write; returns before it is on disk. */
    write(text: StateBytes): void {
      queued = text
      draining ??= drain()
    },
    /**
     * Resolves once every queued text is on disk; throws the first write that failed since the
     * last call, once.
     */
    async idle(): Promise<void> {
      // A write queued while waiting starts a new drain; wait for that one too.
      for (let current = draining; current; current = draining) await current
      if (failure) {
        const { error } = failure
        failure = undefined
        throw error
      }
    },
    /** Whether a write is queued or running. */
    get busy(): boolean {
      return draining !== undefined
    },
  }
}
