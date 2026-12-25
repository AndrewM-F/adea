// What this device knows about the synced folder, kept in the app data dir
// (components/pi-sync/<cpWorkspaceId>.json): the log cursor (also the rollback floor), the clock,
// and per item the opened head entries plus what the file on disk last matched. It holds paths, so
// it stays on this machine with owner-only permissions; nothing in it is ever sent anywhere.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { ContentSeal } from '@adea-ai/runtime-gateway-protocol/content-key'
import type { SyncHlc } from '@adea-ai/runtime-gateway-protocol/device-sync'

import type { OpenedSyncEntry } from '@adea-ai/api-client/device-sync'

import { writeFileDurably, writeFileDurablyAsync } from '../../durable-file'
import { isNewerFormat, readSaved, setAsideUnusable } from '../../set-aside'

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
   * The heads the file in the folder came from, while a version pulled since is not in place yet (its
   * download failed, say): a change made meanwhile replaces these, never the version not seen.
   */
  made?: string[]
  /**
   * Copies of other devices' losing concurrent versions this device wrote. `metadata` is the
   * copy's local stat identity when it last matched `sha256`, so an untouched copy is not re-hashed.
   */
  copies?: { entryId: string; path: string; sha256: string; metadata?: string }[]
  /** This device's losing versions it already turned into their own item. */
  resolved?: string[]
  deletedAt?: string
  /** A checkpoint-deleted local file still awaiting its durable removal. */
  pendingCheckpointDelete?: boolean
  /** The log deleted the item and the next step removes its file; set before the file goes. */
  removing?: boolean
}

export type PiSyncState = {
  version: 1
  /** The real folder the items' files are in. Missing on older state, and once it was left. */
  root?: string
  /** The id in the folder's own mark (folder.ts readFolderMark). Missing until one was written. */
  mark?: string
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

/**
 * Forgets where each item's file was, for a folder that is gone or no longer the synced one. What
 * the log says of the items stays, so the next round brings every file into the new folder, takes
 * those already there as they are, and sends no delete for the others.
 */
export function leaveFolder(state: PiSyncState): void {
  delete state.root
  delete state.mark
  for (const item of Object.values(state.items)) {
    delete item.path
    delete item.sha256
    delete item.size
    delete item.mtimeMs
    delete item.metadata
    delete item.entryId
    delete item.objectId
    delete item.dataKey
    delete item.base
    delete item.made
    delete item.copies
  }
}

/** The state file's text. */
export function serializePiSyncState(state: PiSyncState): string {
  return `${JSON.stringify(state)}\n`
}

/** A save that changes at least this many items, and half of them, stringifies the items whole. */
const WHOLE_MIN_ITEMS = 1_000
/** How long the making of pieces runs before it lets the loop turn. */
const FILL_SLICE_MS = 4

/** Where the items go among the state's other keys; no key's JSON starts with it. */
const ITEMS = '\u0000'

/** One item's own fields as last serialized, and its conflict copies' fields. */
type ItemSnapshot = Readonly<{
  item: SyncedItem
  fields: readonly unknown[]
  copies: readonly (readonly unknown[])[] | undefined
  /** `"<id>":<item JSON>`; undefined until made, after a save that wrote the items whole. */
  piece: string | undefined
}>

const pieceOf = (itemId: string, item: SyncedItem) =>
  `${JSON.stringify(itemId)}:${JSON.stringify(item)}`

/** An object's own keys and values, in order, for a shallow comparison. */
function fieldsOf(value: object): unknown[] {
  const fields: unknown[] = []
  for (const key of Object.keys(value)) fields.push(key, (value as Record<string, unknown>)[key])
  return fields
}

function sameFields(value: object, fields: readonly unknown[]): boolean {
  const keys = Object.keys(value)
  if (keys.length * 2 !== fields.length) return false
  for (let index = 0; index < keys.length; index += 1) {
    const key = keys[index]!
    if (key !== fields[index * 2]) return false
    if (!Object.is((value as Record<string, unknown>)[key], fields[index * 2 + 1])) return false
  }
  return true
}

/**
 * Serializes the state for a save, encoding again only the items that changed since the last
 * call, and nothing at all when none did. The state text for a 10,000-file folder is about
 * 6.5 MB, and stringifying and encoding it whole on every save held the shell for 11-35 ms, idle
 * rounds included.
 *
 * An item counts as changed when it is another object, when one of its own fields holds another
 * value (or object), or when one of its conflict copies' fields does. The engine replaces what an
 * item holds (heads, data keys, id lists) rather than changing it in place; conflict copies are
 * the one thing it changes in place (their stat identity), so they are compared one level deeper.
 * Under tests every result is checked against `JSON.stringify` of the whole state, so a change
 * made in place anywhere else fails there rather than going unsaved.
 */
export function trackPiSyncState(raw: PiSyncState) {
  const snapshots = new Map<string, ItemSnapshot>()
  let order: string[] = []
  let lastTop: string | undefined
  let last: readonly string[] | undefined
  const verify = process.env.NODE_ENV === 'test'
  /** The items' chunks as last built. */
  let items: string[] | undefined

  function unchanged(snapshot: ItemSnapshot | undefined, item: SyncedItem): boolean {
    if (!snapshot || snapshot.item !== item || !sameFields(item, snapshot.fields)) return false
    const copies = item.copies
    if (!copies) return snapshot.copies === undefined
    if (!snapshot.copies || snapshot.copies.length !== copies.length) return false
    return copies.every((copy, index) => sameFields(copy, snapshot.copies![index]!))
  }

  /**
   * After a save that changed most items in one go (a first download), their pieces are made a
   * slice at a time between turns, for the next save that changes only a few. A piece is made only
   * while its item still matches its snapshot, so it holds what the snapshot does.
   */
  let filling = false
  async function fillPieces() {
    if (filling) return
    filling = true
    try {
      let sliceStart = performance.now()
      for (const [itemId, snapshot] of snapshots) {
        if (performance.now() - sliceStart >= FILL_SLICE_MS) {
          await new Promise<void>((resolve) => setImmediate(resolve))
          sliceStart = performance.now()
        }
        const item = raw.items[itemId]
        if (snapshot.piece !== undefined || !item || !unchanged(snapshot, item)) continue
        snapshots.set(itemId, { ...snapshot, piece: pieceOf(itemId, item) })
      }
    } finally {
      filling = false
    }
  }

  /** The items object's text, in chunks; undefined when unchanged. */
  function itemChunks(): string[] | undefined {
    const ids = Object.keys(raw.items)
    let changed = items === undefined || ids.length !== order.length
    const stale: number[] = []
    for (let index = 0; index < ids.length; index += 1) {
      const itemId = ids[index]!
      if (itemId !== order[index]) changed = true
      const item = raw.items[itemId]!
      const snapshot = snapshots.get(itemId)
      if (!unchanged(snapshot, item)) stale.push(index)
    }
    if (stale.length > 0) changed = true
    if (snapshots.size > ids.length) {
      const live = new Set(ids)
      for (const itemId of snapshots.keys()) if (!live.has(itemId)) snapshots.delete(itemId)
    }
    order = ids
    if (!changed) return undefined
    const restamp = (index: number, piece: string | undefined) => {
      const itemId = ids[index]!
      const item = raw.items[itemId]!
      snapshots.set(itemId, {
        item,
        fields: fieldsOf(item),
        copies: item.copies?.map(fieldsOf),
        piece,
      })
    }
    // Most items changed: one stringify of them all, as a whole-file save did; pieces follow later.
    if (stale.length >= WHOLE_MIN_ITEMS && stale.length * 2 >= ids.length) {
      for (const index of stale) restamp(index, undefined)
      void fillPieces()
      return [JSON.stringify(raw.items)]
    }
    for (const index of stale) restamp(index, pieceOf(ids[index]!, raw.items[ids[index]!]!))
    const chunks: string[] = ['{']
    for (let index = 0; index < ids.length; index += 1) {
      const itemId = ids[index]!
      const snapshot = snapshots.get(itemId)!
      let piece = snapshot.piece
      if (piece === undefined) {
        // Unchanged since its snapshot, but its piece was not made yet.
        piece = pieceOf(itemId, raw.items[itemId]!)
        snapshots.set(itemId, { ...snapshot, piece })
      }
      if (index > 0) chunks.push(',')
      chunks.push(piece)
    }
    chunks.push('}')
    return chunks
  }

  return {
    /**
     * The state file's text, in chunks, when the state changed since the last call (or since
     * `invalidate`), else undefined. Together they are exactly `serializePiSyncState` of the state.
     * The writer encodes them a group at a time, between its writes: a save costs only the items
     * that changed.
     */
    changedChunks(): readonly string[] | undefined {
      const fresh = itemChunks()
      if (fresh) items = fresh
      const top: string[] = []
      for (const key of Object.keys(raw) as (keyof PiSyncState)[]) {
        if (key === 'items') {
          top.push(ITEMS)
          continue
        }
        const json = JSON.stringify(raw[key])
        if (json !== undefined) top.push(`${JSON.stringify(key)}:${json}`)
      }
      const topText = top.join(',')
      let chunks: readonly string[] | undefined
      if (fresh || topText !== lastTop || last === undefined) {
        const at = top.indexOf(ITEMS)
        chunks = [
          `{${top
            .slice(0, at)
            .map((part) => `${part},`)
            .join('')}"items":`,
          ...items!,
          `${top
            .slice(at + 1)
            .map((part) => `,${part}`)
            .join('')}}\n`,
        ]
        lastTop = topText
        last = chunks
      }
      if (verify && (chunks ?? last!).join('') !== serializePiSyncState(raw))
        throw new Error('SYNC_STATE_TRACKING')
      return chunks
    },
    /** The next `changedChunks` returns the bytes whether or not they changed: the last write failed. */
    invalidate() {
      last = undefined
    },
    /**
     * The production net for a change the snapshots cannot see (something inside an item changed
     * in place): checks every item that its snapshot says is unchanged against its JSON, a few ms
     * at a time between turns, and forgets the snapshot of each one that drifted, so the next save
     * serializes and writes it. Returns how many drifted; a non-zero count is a bug to report. A
     * full pass costs about one whole stringify, spread out; the engine runs one every few minutes.
     */
    async verifyPieces(): Promise<number> {
      let drifted = 0
      let sliceStart = performance.now()
      for (const [itemId, snapshot] of snapshots) {
        if (performance.now() - sliceStart >= FILL_SLICE_MS) {
          await new Promise<void>((resolve) => setImmediate(resolve))
          sliceStart = performance.now()
        }
        const item = raw.items[itemId]
        // Changed since (the next save serializes it anyway), gone, or not made yet: nothing to check.
        if (snapshot.piece === undefined || !item || snapshots.get(itemId) !== snapshot) continue
        if (!unchanged(snapshot, item)) continue
        if (pieceOf(itemId, item) === snapshot.piece) continue
        snapshots.delete(itemId)
        drifted += 1
      }
      return drifted
    },
  }
}

export type TrackedPiSyncState = ReturnType<typeof trackPiSyncState>

/** A whole state file: its text, whole or in chunks. */
export type StateBytes = string | readonly string[]

/** Written to a temporary file and renamed, so a crash leaves the old state or the new one. */
export function writePiSyncState(
  path: string,
  state: PiSyncState,
  text: string = serializePiSyncState(state)
): void {
  writeFileDurably(path, text)
}

/**
 * Writes the state off the main thread. A whole state file for a 10,000-file folder is about
 * 6.5 MB, and writing it with a synchronous write, fsync, rename and directory fsync blocked the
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
