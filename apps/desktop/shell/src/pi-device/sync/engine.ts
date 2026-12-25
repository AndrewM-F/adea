// The desktop end of encrypted device sync for the `files` namespace: one synced folder kept the
// same on every device through the workspace's sealed, signed log (adea-ai/adea#1866). Session
// history and artifacts are written by the publisher (publish.ts), which each round runs after
// the folder and before the closing pull. On the primary device the rewrapper (rewrap.ts) runs
// last, sealing live versions' data keys again under a rotated content key.
//
// A round pulls and folds the log onto the heads this device knows, writes each item's winning
// version into the folder, sends local adds, edits and deletes with the heads they replace as
// parents, and pulls again so its own writes fold in. Concurrent versions keep the winner at the
// path and each losing version beside it as `name (conflict <key>).ext`; the device that wrote a
// losing version turns it into an item of its own and merges the heads, so the conflict ends
// everywhere. Superseded objects are released once they have been history for 30 days.
//
// Errors are logged as codes only: a path, a file name or a byte of content never reaches a log.
import { existsSync, lstatSync, mkdirSync, realpathSync, watch, type FSWatcher } from 'node:fs'
import { basename } from 'node:path'

import {
  DeviceSyncError,
  foldSyncItems,
  MAX_SYNC_OBJECT_BYTES,
  newSyncItemId,
  type SyncHlc,
  type SyncItemVersion,
} from '@adea-ai/runtime-gateway-protocol/device-sync'

import {
  DeviceSyncRequestError,
  syncOutboxCounts,
  type createDeviceSync,
  type DeviceSyncBase,
  type OpenedSyncEntry,
} from '@adea-ai/api-client/device-sync'
import {
  createFolderWrites,
  deviceOf,
  readAndHash,
  readFolderMark,
  hashFile,
  removeStaleTemporaries,
  scanFolder,
  statFile,
  writeFolderMark,
  type FlushedWrites,
  type FolderWrites,
  type LocalFile,
} from './folder'
import { conflictPath, isIgnoredName, PiSyncPathError, resolveInRoot } from './paths'
import {
  createPiSyncStateWriter,
  leaveFolder,
  readPiSyncState,
  trackPiSyncState,
  writePiSyncState,
  type TrackedPiSyncState,
  type PiSyncState,
  type SyncedItem,
  type SyncHead,
} from './state'
import type { PiSyncPublisher } from './publish'
import type { PiSyncRewrapper } from './rewrap'
import { createSyncReconciler, createSyncTrigger } from './reconcile'
import type { PiSyncApproval, PiSyncPhase, PiSyncStatus, PiSyncUsage } from './surface'

export const PI_SYNC_INTERVAL_MS = 60_000
export const PI_SYNC_DEBOUNCE_MS = 2_000
/** The most often the state is saved between the network writes of one step. */
export const PI_SYNC_CHECKPOINT_MS = 1_000
/**
 * How often, at most, a synced round starts a check of the state's serialized items against the
 * items themselves (state.ts verifyPieces), so a change the save tracking missed is written anyway.
 */
export const PI_SYNC_VERIFY_MS = 5 * 60_000
/**
 * A long download flushes its files whenever this many are waiting, or the oldest has waited this
 * long, so they appear in the folder as it goes and few temporary files are ever pending.
 */
export const PI_SYNC_FLUSH_FILES = 1_000
export const PI_SYNC_FLUSH_MS = 2_000
/** How long a replaced or deleted version stays recoverable before its object is released. */
export const PI_SYNC_HISTORY_MS = 30 * 24 * 60 * 60_000

export type PiSyncClient = Pick<
  ReturnType<typeof createDeviceSync>,
  | 'clock'
  | 'putObject'
  | 'deleteItem'
  | 'pull'
  | 'getObject'
  | 'release'
  | 'rewrap'
  | 'contentKeyVersion'
> &
  Partial<
    Pick<
      ReturnType<typeof createDeviceSync>,
      'usage' | 'flush' | 'pending' | 'replayRevoked' | 'ack' | 'fold'
    >
  >

export type PiSyncResult = Readonly<{
  status: 'synced' | 'waiting_for_key' | 'waiting_for_approval' | 'failed' | 'stopped'
  code?: string
}>

export type PiSyncEngineOptions = Readonly<{
  /** The synced folder; made when missing. */
  root: string
  statePath: string
  /** This device's keyring key id: the author of its entries and of its losing versions. */
  keyId: string
  /** The sync client, given the clock reading this device persisted. */
  client: (hlc: SyncHlc | undefined) => PiSyncClient
  now?: () => Date
  intervalMs?: number
  debounceMs?: number
  /** Whether native events trigger sync; on by default. Reconciliation is independent. */
  watch?: boolean
  /** Bounded local metadata fallback; on by default, separate from periodic cloud pulls. */
  reconcile?: boolean
  /** How often the local metadata fallback looks; PI_RECONCILE_LIMITS.intervalMs by default. */
  reconcileIntervalMs?: number
  /** Receives error codes only, never a path or a name. */
  log?: (code: string) => void
  /**
   * Asks the primary device to add this device's key to the keyring, when Adea refuses this device
   * as an author it does not know. Answers the fingerprint the person matches on the primary device.
   */
  requestApproval?: () => Promise<PiSyncApproval | 'manager' | 'refused'>
  /** The writers for session history and artifacts, run after the folder each round. */
  publisher?: Pick<PiSyncPublisher, 'observe' | 'publish'>
  /** Rewraps live versions after a content key rotation, each round; on the coordinator only. */
  rewrapper?: Pick<PiSyncRewrapper, 'observe' | 'rewrap'>
  /**
   * Writes a checkpoint of the log at the end of a round on the coordinator, when its gates
   * allow (checkpoint.ts). Runs after `release`, before the round's final save.
   */
  checkpointer?: Readonly<{
    observe(pulled: PulledLog, from: number): void
    write(sync: PiSyncClient): Promise<unknown>
  }>
}>

/** What a pull answered, as the writers that follow the engine's reads see it. */
export type PulledLog = Pick<
  Awaited<ReturnType<PiSyncClient['pull']>>,
  'entries' | 'sealed' | 'cursor' | 'waitingForKey' | 'base'
>

type Resolution = {
  item: SyncedItem
  winner: SyncItemVersion | undefined
  mine: SyncItemVersion[]
  heads: string[]
}

/**
 * The round running on each state file. Sync turned off and on again (or moved to another folder)
 * starts a new engine while the old one may still be finishing a write.
 */
const rounds = new Map<string, Promise<unknown>>()

export function createPiSyncEngine(options: PiSyncEngineOptions) {
  const now = options.now ?? (() => new Date())
  const sink = options.log ?? ((code: string) => console.warn(`[pi-sync] ${code}`))
  // The codes this round logged, so a refusal caught per file (a full quota) still shows in status.
  const roundCodes = new Set<string>()
  const log = (code: string) => {
    roundCodes.add(code)
    sink(code)
  }
  let outcome: PiSyncPhase = 'starting'
  // Writes Adea refused for good, kept in the queue until the person has seen them.
  let refused = 0
  // A new file's item id while its first write has not landed, so a write Adea refused and the
  // next try of the same file are one item: the queue lists it once, and drops it once it lands.
  const unsent = new Map<string, string>()
  let lastSyncedAt: string | undefined
  let root: string | undefined
  let state: PiSyncState | undefined
  // The state's serialization, tracked per item; dropped with the state.
  let tracked: TrackedPiSyncState | undefined
  let client: PiSyncClient | undefined
  let running: Promise<PiSyncResult> | undefined
  let again = false
  let stopped = false
  let interval: ReturnType<typeof setInterval> | undefined
  let watcher: FSWatcher | undefined
  let reconciler: ReturnType<typeof createSyncReconciler> | undefined
  // The approval this device asked for, kept until it expires so a round never asks twice.
  let approval: PiSyncApproval | undefined
  // The step's folder writes not yet flushed; the state is never saved while it holds any.
  let batch: FolderWrites | undefined
  // The person chose the folder again while it was missing: it is filled from the log.
  let refill = false

  function prepare() {
    const stored = state ?? readPiSyncState(options.statePath)
    if (!root) {
      // Gone since the last run: saved before the folder is made again, so a run that stops in
      // between never leaves an empty folder that reads as every file deleted.
      if (Object.keys(stored.items).length > 0 && !existsSync(options.root)) {
        // Its drive is not connected: nothing is made where it was, and nothing is read as deleted.
        if (!onSameDrive(stored, options.root) && !refill) throw new Error('SYNC_FOLDER_MISSING')
        leaveFolder(stored)
        writePiSyncState(options.statePath, stored)
      }
      mkdirSync(options.root, { recursive: true })
      // Every containment check compares against the real folder, not a link to it.
      root = realpathSync(options.root)
    }
    if (!state) {
      // Another folder than the state's files are in (the person chose one): files missing here
      // were never deleted.
      if (stored.root !== undefined && stored.root !== root) leaveFolder(stored)
      stored.root = root
      state = stored
      tracked = trackPiSyncState(state)
    }
    client ??= options.client(state.hlc)
    return { root, state, client }
  }

  /**
   * Refuses the round while the folder is not the one the state describes: without its mark, and
   * with recorded files missing, it is the empty place of a drive that is not connected. All of its
   * files deleted by the person leave the mark, so that stays a delete everywhere. A mark removed
   * while the files are there is made again.
   */
  function checkFolder(current: PiSyncState, folder: string) {
    if (!existsSync(folder)) throw new Error('SYNC_FOLDER_MISSING')
    const found = readFolderMark(folder)
    if (found !== undefined && found === current.mark) return
    const paths = Object.values(current.items).flatMap((item) => (item.path ? [item.path] : []))
    const isThere = (path: string) => statFile(folder, path) !== undefined
    // Never marked (an older version, or a folder that takes no mark): some may well be deleted.
    const known = current.mark === undefined ? paths.some(isThere) : paths.every(isThere)
    if (paths.length > 0 && !known) {
      if (!refill) throw new Error('SYNC_FOLDER_MISSING')
      leaveFolder(current)
      current.root = folder
    }
    const mark = found ?? writeFolderMark(folder)
    if (mark === undefined) delete current.mark
    else current.mark = mark
  }

  /**
   * Stops a round whose folder went away since it began (a drive pulled out), before anything read
   * from it is saved, sent or written there. The next round reads the state saved before that.
   */
  function stillThere(current: PiSyncState, folder: string) {
    if (existsSync(folder) && readFolderMark(folder) === current.mark) return
    state = undefined
    tracked = undefined
    throw new Error('SYNC_FOLDER_MISSING')
  }

  // Writes the state file off the main thread, newest text last.
  const stateWriter = createPiSyncStateWriter(options.statePath)
  // When the state was last written (monotonic), for checkpoints between network writes.
  let savedAt = Number.NEGATIVE_INFINITY

  // When the last check of the serialized items started (monotonic).
  let verifiedAt = Number.NEGATIVE_INFINITY

  /**
   * Now and then, in the background between turns: items whose serialized form drifted from the
   * item without the tracking seeing it are written by the next save, and reported.
   */
  function verifyState() {
    if (!tracked || performance.now() - verifiedAt < PI_SYNC_VERIFY_MS) return
    verifiedAt = performance.now()
    void tracked
      .verifyPieces()
      .then((drifted) => {
        if (drifted > 0) log('SYNC_STATE_DRIFT')
      })
      .catch(() => undefined)
  }

  /** Writes the state when it differs from what is on disk. */
  function save() {
    if (!state || !tracked) return
    // State naming a file whose bytes may not be on disk yet must never be written: after a power
    // loss it would describe a file that is not there, and the next round would send a delete.
    if (batch && batch.size > 0) throw new Error('SYNC_UNFLUSHED')
    state.hlc = client?.clock() ?? state.hlc
    // Only the items changed since the last save are serialized; nothing at all when none did.
    const chunks = tracked.changedChunks()
    savedAt = performance.now()
    if (chunks === undefined) return
    stateWriter.write(chunks)
  }

  /**
   * Waits until every saved state is on disk. Rounds start and end here, and a step's files are
   * renamed into place only after it: the folded heads they belong to must be on disk first, so a
   * file changed in place by a step that never finished is recognised as the version that landed.
   */
  async function stateSaved() {
    try {
      await stateWriter.idle()
    } catch (error) {
      // Not on disk: the next save writes it again.
      tracked?.invalidate()
      throw error
    }
  }

  /**
   * After a network write that changed what this device sent: saved at most once per
   * PI_SYNC_CHECKPOINT_MS, and in full at the end of the step. A crash in between loses at most
   * that long of `sent` markers, which the next pull restores (a landed write comes back and the
   * file on disk is adopted as its item).
   */
  function checkpoint() {
    if (performance.now() - savedAt >= PI_SYNC_CHECKPOINT_MS) save()
  }

  /** Starts the folder writes of one step. */
  function beginWrites(folder: string): FolderWrites {
    batch = createFolderWrites(folder)
    return batch
  }

  /**
   * Gives up a step whose writes could not all be made durable: its temporary files go, and the
   * state in memory, which records them, is dropped. The next round reads the state saved before
   * the step and fetches those files again (or adopts one already in place with the same bytes).
   */
  function abandon(writes: FolderWrites) {
    writes.discard()
    if (batch === writes) batch = undefined
    state = undefined
    tracked = undefined
  }

  /** Flushes the step's writes, then gives what recorded them their final stat. */
  async function flushWrites(current: PiSyncState, writes: FolderWrites) {
    let flushed: FlushedWrites
    try {
      await stateSaved()
      if (root) stillThere(current, root)
      flushed = await writes.flush()
      // Gone while it was written: what the writes recorded is not in the folder.
      if (root) stillThere(current, root)
    } catch (error) {
      abandon(writes)
      throw error
    }
    if (flushed.size > 0) adoptFlushed(current, flushed)
  }

  /** Runs one step that writes into the folder, flushing its writes before anything is saved. */
  async function withWrites<T>(
    current: PiSyncState,
    folder: string,
    step: (writes: FolderWrites) => Promise<T>
  ): Promise<T> {
    const writes = beginWrites(folder)
    let result: T
    try {
      result = await step(writes)
    } catch (error) {
      abandon(writes)
      throw error
    }
    await flushWrites(current, writes)
    if (batch === writes) batch = undefined
    return result
  }

  function forget(item: SyncedItem) {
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
    delete item.pendingCheckpointDelete
    delete item.removing
    item.deletedAt ??= now().toISOString()
  }

  /**
   * Rebases the state on a checkpoint the pull adopted (sync-compaction design 2.6): each `files`
   * item the snapshot holds takes its heads; replaced objects become history, as `foldIn` makes
   * them. An item the snapshot lacks, and the tail after it does not name, was deleted more than
   * the retention window ago or never had a live head: unchanged here, it is deleted as a pulled
   * delete would be (answered for the step after the save); changed here, it is kept and sent again
   * as a new write with no parents, so local bytes are never lost. Local edits not sent yet keep
   * the heads they were made on as their base, so they go out as concurrent writes.
   */
  async function rebase(
    current: PiSyncState,
    folder: string,
    base: DeviceSyncBase,
    tail: readonly OpenedSyncEntry[]
  ): Promise<SyncedItem[]> {
    const disk = directView(folder)
    const pace = createPacer()
    const at = now().toISOString()
    const snapshot = new Map<string, SyncHead[]>()
    for (const head of base.heads) {
      if (head.namespace !== 'files' || head.kind === 'rewrap') continue
      const list = snapshot.get(head.itemId)
      if (list) list.push(head)
      else snapshot.set(head.itemId, [head])
    }
    const named = new Set(tail.filter((entry) => entry.namespace === 'files').map((e) => e.itemId))
    const gone: SyncedItem[] = []
    const retire = (item: SyncedItem, keep: ReadonlySet<string>) => {
      for (const head of item.heads)
        if (
          head.kind === 'put' &&
          !keep.has(head.objectId) &&
          !current.superseded.some((entry) => entry.objectId === head.objectId)
        )
          current.superseded.push({ objectId: head.objectId, at })
    }
    for (const item of Object.values(current.items)) {
      await pace()
      const heads = snapshot.get(item.itemId)
      if (heads) {
        snapshot.delete(item.itemId)
        retire(item, new Set(heads.flatMap((head) => (head.kind === 'put' ? [head.objectId] : []))))
        if (!item.base && item.heads.length > 0 && (await locallyModified(disk, item)))
          item.base = parentsFor(item)
        if (item.path) item.made = parentsFor(item)
        if (item.sent && heads.some((head) => head.entryId === item.sent)) delete item.sent
        item.heads = heads
        continue
      }
      // Not written yet, or written after the checkpoint: the tail folds it.
      if (item.heads.length === 0 || named.has(item.itemId)) continue
      retire(item, new Set())
      const modified = await locallyModified(disk, item)
      item.heads = []
      delete item.sent
      if (modified && item.path && disk.stat(item.path)) {
        // Sent again as a new item version on nothing, by the next push.
        item.base = []
        delete item.metadata
        delete item.entryId
        delete item.objectId
        delete item.dataKey
      } else if (item.path || item.sha256) {
        item.pendingCheckpointDelete = true
        gone.push(item)
      } else item.deletedAt ??= at
    }
    for (const [itemId, heads] of snapshot) current.items[itemId] = { itemId, heads }
    return gone
  }

  /** Removes the files of items a rebase found deleted, once the rebased state is on disk. */
  async function removeGone(current: PiSyncState, folder: string, gone: readonly SyncedItem[]) {
    if (gone.length === 0) return
    const retained = new Set<SyncedItem>()
    let writesUsed: FolderWrites | undefined
    await withWrites(current, folder, async (writes) => {
      writesUsed = writes
      for (const item of gone) {
        const file = item.path ? writes.stat(item.path) : undefined
        if (!file || !item.path) continue
        if (await locallyModified(writes, item)) retained.add(item)
        else writes.remove(item.path, file.metadata)
      }
    })
    for (const item of gone) {
      if (retained.has(item) || (item.path && writesUsed?.skippedRemovals.has(item.path))) {
        // The user edited the file after checkpoint adoption, including during the batch flush.
        item.base = []
        // A changed identity is kept conservatively even if its bytes still match; force the
        // next scan to publish it as a fresh version rather than leaving an untracked local file.
        delete item.sha256
        delete item.metadata
        delete item.entryId
        delete item.objectId
        delete item.dataKey
        delete item.pendingCheckpointDelete
      } else forget(item)
    }
  }

  /** Folds newly pulled entries onto each item's known heads. */
  async function foldIn(
    current: PiSyncState,
    folder: string,
    entries: readonly OpenedSyncEntry[],
    sync: PiSyncClient
  ) {
    // The client's fold counts a rewrap only from a manager of the keyring it opened the entries
    // with, a former manager's only under a version placed before it stopped managing.
    const fold = sync.fold ?? ((all: Iterable<OpenedSyncEntry>) => foldSyncItems(all))
    const disk = directView(folder)
    const pace = createPacer()
    let supersededIds: Set<string> | undefined
    const byItem = new Map<string, OpenedSyncEntry[]>()
    for (const entry of entries) {
      // Phase 1 syncs the folder only; other namespaces belong to other writers.
      if (entry.namespace !== 'files') continue
      const group = byItem.get(entry.itemId)
      if (group) group.push(entry)
      else byItem.set(entry.itemId, [entry])
    }
    for (const [itemId, list] of byItem) {
      await pace()
      const item: SyncedItem = current.items[itemId] ?? { itemId, heads: [] }
      const writes = [
        ...item.heads,
        ...list.filter((entry): entry is SyncHead => entry.kind !== 'rewrap'),
      ]
      if (writes.length === 0) continue
      const named = new Set(writes.flatMap((entry) => entry.parents))
      const heads = writes.filter((entry) => !named.has(entry.entryId))
      // A rewrap replaces the sealed data key of the version holding its object.
      const folded = fold([...heads, ...list.filter((entry) => entry.kind === 'rewrap')]).get(
        itemId
      )
      const versions = [...(folded?.current ? [folded.current] : []), ...(folded?.conflicts ?? [])]
      const nextHeads = heads.map((head) => {
        const version = versions.find((candidate) => candidate.entryId === head.entryId)
        return head.kind === 'put' && version ? { ...head, dataKey: version.dataKey } : head
      })
      const at = now().toISOString()
      for (const write of writes) {
        if (write.kind !== 'put' || !named.has(write.entryId)) continue
        supersededIds ??= new Set(current.superseded.map((entry) => entry.objectId))
        if (supersededIds.has(write.objectId)) continue
        supersededIds.add(write.objectId)
        current.superseded.push({ objectId: write.objectId, at })
      }
      // A local edit made before this change arrived replaces the heads it was made on: this
      // device's own last write when that is what the person changed or deleted.
      if (!item.base && (item.heads.length > 0 || item.sent) && (await locallyModified(disk, item)))
        item.base = parentsFor(item)
      const made = pastOwnWrites(parentsFor(item), list, options.keyId)
      if (item.base) item.base = made
      if (item.path) item.made = made
      if (item.sent && list.some((entry) => entry.entryId === item.sent)) delete item.sent
      item.heads = nextHeads
      // A new file whose first write landed late: the file there, edited or deleted since, is it.
      const first = nextHeads.length === 1 ? nextHeads[0]! : undefined
      if (
        !item.path &&
        first?.kind === 'put' &&
        first.authorKeyId === options.keyId &&
        unsent.get(first.path) === itemId
      ) {
        item.path = first.path
        item.sha256 = first.plaintextSha256
        unsent.delete(first.path)
      }
      current.items[itemId] = item
    }
  }

  async function applyWinner(
    index: ItemIndex,
    folder: string,
    writes: FolderWrites,
    sync: PiSyncClient,
    item: SyncedItem,
    winner: SyncItemVersion,
    /** The stat identity of the item's file when it was found unchanged. */
    seen: string | undefined
  ) {
    // A remote path is checked like a local one before anything is read or written for it.
    resolveInRoot(folder, winner.path)
    let path = winner.path
    let adopt = false
    const holder = index.holder(path, item)
    // What is on disk at the path matters only when the item is moving there.
    const disk = item.path === path ? undefined : writes.stat(path)
    // The bytes are here already: at the path, or beside it while something else holds the path.
    if (
      item.path &&
      item.sha256 === winner.plaintextSha256 &&
      (item.path === winner.path || holder || disk)
    ) {
      item.entryId = winner.entryId
      item.objectId = winner.objectId
      item.dataKey = winner.dataKey
      delete item.base
      delete item.made
      return
    }
    if (holder || (disk && path !== item.path)) {
      // Something else is at the path: the same bytes (a conflict copy this device already
      // wrote, say) become this item; different bytes keep their place and the version goes beside.
      if (!holder && disk && (await writes.hash(path)) === winner.plaintextSha256) adopt = true
      else {
        const target = await copyTarget(index, folder, writes, winner, item)
        if (!target) throw new PiSyncPathError('SYNC_PATH_INVALID')
        path = target.path
        adopt = target.present
      }
    }
    // Read before the download: a file edited, made or deleted while it runs is left as it is.
    const guard = {
      metadata: item.path === path ? seen : undefined,
      onChanged: keepLocal(index, writes, item, item.path === path),
    }
    const file = adopt
      ? writes.keep(path)
      : await writes.write(path, await sync.getObject(winner), winner.mtimeMs, guard)
    if (item.path && item.path !== path && item.sha256 && writes.stat(item.path))
      writes.removeUnchanged(item.path, {
        metadata: seen,
        // The version is in place at its new path; the edited file stays, as a file of its own.
        onChanged: () => undefined,
      })
    // Deleting from a Set while iterating it is safe; nothing is added here.
    for (const other of index.withCopies) {
      other.copies = other.copies?.filter((copy) => copy.path !== path)
      index.update(other)
    }
    record(item, file, winner.plaintextSha256)
    index.update(item)
    item.entryId = winner.entryId
    item.objectId = winner.objectId
    item.dataKey = winner.dataKey
    delete item.base
    delete item.made
    delete item.removing
    delete item.deletedAt
  }

  /**
   * Puts an item back as it is now, for a step that finds at its flush that the person changed the
   * file meanwhile. With `changed`, the file is the item's own: it is then a change made on the
   * version it came from, and is sent as one, so the version that arrived is kept beside it.
   */
  function keepLocal(index: ItemIndex, writes: FolderWrites, item: SyncedItem, changed: boolean) {
    const { path, sha256, size, mtimeMs, metadata, entryId, objectId, dataKey } = item
    const made = parentsFor(item)
    return () => {
      forget(item)
      delete item.deletedAt
      if (path !== undefined && sha256 !== undefined) {
        Object.assign(item, { path, sha256, size, mtimeMs, metadata, entryId, objectId, dataKey })
        if (changed) item.base = made
        else item.made = made
        writes.restore(path)
      }
      index.update(item)
    }
  }

  /** Writes another device's losing version beside the winner, once. */
  async function keepCopy(
    index: ItemIndex,
    folder: string,
    writes: FolderWrites,
    sync: PiSyncClient,
    item: SyncedItem,
    version: SyncItemVersion
  ) {
    if (item.copies?.some((copy) => copy.entryId === version.entryId)) return
    const target = await copyTarget(index, folder, writes, version)
    if (!target) throw new PiSyncPathError('SYNC_PATH_INVALID')
    const file = target.present
      ? writes.keep(target.path)
      : await writes.write(target.path, await sync.getObject(version), version.mtimeMs)
    item.copies = [
      ...(item.copies ?? []),
      {
        entryId: version.entryId,
        path: target.path,
        sha256: version.plaintextSha256,
        metadata: file.metadata,
      },
    ]
    index.update(item)
  }

  /** Brings the folder to each item's folded state; returns this device's conflicts to resolve. */
  async function materialize(
    current: PiSyncState,
    folder: string,
    writes: FolderWrites,
    sync: PiSyncClient
  ): Promise<Resolution[]> {
    const resolutions: Resolution[] = []
    const index = indexItems(current)
    let flushedAt = performance.now()
    const pace = createPacer()
    for (const item of Object.values(current.items)) {
      await pace()
      if (stopped) break
      // Flushed in batches as it goes; the state is still saved only after the step.
      if (
        writes.size >= PI_SYNC_FLUSH_FILES ||
        (writes.size > 0 && performance.now() - flushedAt >= PI_SYNC_FLUSH_MS)
      ) {
        await flushWrites(current, writes)
        flushedAt = performance.now()
      }
      const folded = foldSyncItems(item.heads).get(item.itemId)
      // Already the winner, with nothing beside it: nothing to read, write or stat. Every round
      // used to stat each file here, and to look for the item at its path among all items.
      if (folded && isSettled(item, folded)) {
        delete item.made
        continue
      }
      if (!folded) continue
      const seen = item.path ? writes.onDisk(item.path) : undefined
      // A local change not sent yet wins the file until it is sent and folded. One made since the
      // fold is based on what the folder held, not on what just arrived.
      const removed = item.removing && !folded.current && seen === undefined
      if (!removed && (await locallyModified(writes, item))) {
        item.base ??= parentsFor(item)
        continue
      }
      try {
        if (folded.current)
          await applyWinner(index, folder, writes, sync, item, folded.current, seen)
        else if (item.path || item.sha256) {
          if (item.path && writes.stat(item.path))
            writes.removeUnchanged(item.path, {
              metadata: seen,
              onChanged: keepLocal(index, writes, item, true),
            })
          forget(item)
          index.update(item)
        } else item.deletedAt ??= now().toISOString()
        const mine: SyncItemVersion[] = []
        for (const version of folded.conflicts) {
          if (version.authorKeyId === options.keyId) {
            if (!item.resolved?.includes(version.entryId)) mine.push(version)
          } else await keepCopy(index, folder, writes, sync, item, version)
        }
        if (mine.length > 0)
          resolutions.push({ item, winner: folded.current, mine, heads: headIds(item) })
      } catch (error) {
        log(codeOf(error))
      }
      // A losing version not in the folder yet (this device's own until it is settled below or in a
      // later round, another's whose download failed): a change of the winner made before it is there
      // must not replace it unseen.
      if (item.path && !item.made) keepUnseen(item, folded.conflicts)
      // A conflict that ended leaves its copy as an ordinary file.
      const live = new Set(folded.conflicts.map((version) => version.entryId))
      item.copies = item.copies?.filter((copy) => live.has(copy.entryId))
      item.resolved = item.resolved?.filter((entryId) => live.has(entryId))
      if (item.copies?.length === 0) delete item.copies
      if (item.resolved?.length === 0) delete item.resolved
      index.update(item)
    }
    return resolutions
  }

  /**
   * This device's losing versions become items of their own at their conflict names, and one
   * write on the original item replaces every head with the winner, so the conflict ends.
   */
  async function resolve(
    current: PiSyncState,
    folder: string,
    sync: PiSyncClient,
    resolutions: readonly Resolution[]
  ) {
    const index = indexItems(current)
    await withWrites(current, folder, async (writes) => {
      for (const { item, winner, mine, heads } of resolutions) {
        for (const version of mine) {
          const target = await copyTarget(index, folder, writes, version)
          if (!target) throw new PiSyncPathError('SYNC_PATH_INVALID')
          const bytes = await sync.getObject(version)
          const file = target.present
            ? writes.keep(target.path)
            : await writes.write(target.path, bytes, version.mtimeMs)
          const itemId = newSyncItemId()
          const copy: SyncedItem = { itemId, heads: [] }
          record(copy, file, version.plaintextSha256)
          current.items[itemId] = copy
          index.update(copy)
          const put = await sync.putObject('files', itemId, bytes, {
            path: target.path,
            parents: [],
            ...(version.mtimeMs === undefined ? {} : { mtimeMs: version.mtimeMs }),
          })
          copy.sent = put.entryId
          item.copies = item.copies?.filter((entry) => entry.path !== target.path)
          index.update(item)
        }
        if (winner) {
          const local =
            item.path === winner.path && item.sha256 === winner.plaintextSha256
              ? await writes.readAndHash(winner.path)
              : undefined
          const bytes =
            local?.sha256 === winner.plaintextSha256 ? local.bytes : await sync.getObject(winner)
          item.sent = (
            await sync.putObject('files', item.itemId, bytes, {
              path: winner.path,
              parents: heads,
              ...(winner.mtimeMs === undefined ? {} : { mtimeMs: winner.mtimeMs }),
            })
          ).entryId
        } else item.sent = (await sync.deleteItem('files', item.itemId, { parents: heads })).entryId
        delete item.made
        item.resolved = [...(item.resolved ?? []), ...mine.map((version) => version.entryId)]
        // A checkpoint names this step's files, so they are flushed first.
        if (performance.now() - savedAt >= PI_SYNC_CHECKPOINT_MS) {
          await flushWrites(current, writes)
          save()
        }
      }
    })
    save()
  }

  /** Sends local adds, edits and deletes; true when anything was sent. */
  async function pushLocal(
    current: PiSyncState,
    folder: string,
    sync: PiSyncClient
  ): Promise<boolean> {
    const temporaries: string[] = []
    const files = await scanFolder(folder, temporaries)
    stillThere(current, folder)
    // Without a mark an empty folder says nothing: its drive may be the one that is missing.
    if (files.size === 0 && !current.mark && Object.values(current.items).some((item) => item.path))
      throw new Error('SYNC_FOLDER_MISSING')
    // Left by a step that crashed before its flush; every step of this engine has flushed by now.
    await removeStaleTemporaries(temporaries)
    const handled = new Set<string>()
    let sent = false
    const pace = createPacer()
    for (const item of Object.values(current.items)) {
      await pace()
      if (stopped) break
      for (const copy of item.copies ?? []) {
        const file = files.get(copy.path)
        // An untouched copy stays local; an edited one becomes an item below; a removed one is gone.
        // Its stat identity is compared first, so an untouched copy is not read and hashed again.
        if (
          file &&
          (file.metadata === copy.metadata || (await hashFile(folder, copy.path)) === copy.sha256)
        ) {
          handled.add(copy.path)
          copy.metadata = file.metadata
        } else item.copies = item.copies?.filter((entry) => entry !== copy)
      }
      if (!item.path) continue
      handled.add(item.path)
      const file = files.get(item.path)
      try {
        if (!file) {
          const parents = parentsFor(item)
          // A delete names what it replaces; an item whose first write has not come back waits.
          if (parents.length === 0) continue
          item.sent = (await sync.deleteItem('files', item.itemId, { parents })).entryId
          forget(item)
          sent = true
        } else if (file.metadata !== item.metadata) {
          if (file.size > MAX_SYNC_OBJECT_BYTES) throw new DeviceSyncError('SYNC_BLOB_TOO_LARGE')
          const { bytes, sha256 } = await readAndHash(folder, item.path, file.size)
          // The edit is already the item's winning version: a queued write of it landed after
          // a lost answer or a restart. Sending it again on the old base would fork the item.
          const folded = foldSyncItems(item.heads).get(item.itemId)
          const landed = folded?.current
          if (
            sha256 !== item.sha256 &&
            landed?.plaintextSha256 === sha256 &&
            landed.path === item.path
          ) {
            item.entryId = landed.entryId
            item.objectId = landed.objectId
            item.dataKey = landed.dataKey
            delete item.base
            delete item.made
            // A version it landed beside is not in the folder before the next pull.
            keepUnseen(item, folded!.conflicts)
          } else if (sha256 !== item.sha256) {
            item.sent = (
              await sync.putObject('files', item.itemId, bytes, {
                path: item.path,
                parents: parentsFor(item),
                mtimeMs: Math.floor(file.mtimeMs),
              })
            ).entryId
            delete item.base
            delete item.made
            sent = true
          }
          // Saved again unchanged, the file still came from what `made` names.
          record(item, file, sha256)
        }
      } catch (error) {
        log(codeOf(error))
      }
      checkpoint()
    }
    for (const file of files.values()) {
      await pace()
      if (stopped) break
      if (handled.has(file.path)) continue
      try {
        if (file.size > MAX_SYNC_OBJECT_BYTES) throw new DeviceSyncError('SYNC_BLOB_TOO_LARGE')
        const { bytes, sha256 } = await readAndHash(folder, file.path, file.size)
        const itemId = unsent.get(file.path) ?? newSyncItemId()
        unsent.set(file.path, itemId)
        const put = await sync.putObject('files', itemId, bytes, {
          path: file.path,
          parents: [],
          mtimeMs: Math.floor(file.mtimeMs),
        })
        const item: SyncedItem = { itemId, heads: [], sent: put.entryId }
        record(item, file, sha256)
        current.items[itemId] = item
        unsent.delete(file.path)
        sent = true
      } catch (error) {
        log(codeOf(error))
      }
      checkpoint()
    }
    save()
    return sent
  }

  /** Pulls, folds and applies; true when the pull stopped at a content key not held yet. */
  async function pullRound(
    current: PiSyncState,
    folder: string,
    sync: PiSyncClient,
    resolveConflicts: boolean
  ): Promise<boolean> {
    // A saved checkpoint may have advanced the cursor before its local removals completed.
    // Finish those first, including after a restart, before reading past that checkpoint.
    const pending = Object.values(current.items).filter((item) => item.pendingCheckpointDelete)
    if (pending.length > 0) {
      await removeGone(current, folder, pending)
      save()
      await stateSaved()
    }
    const pulled = await sync.pull(current.cursor)
    for (const rejected of pulled.rejected) log(rejected.code)
    // The writers record what came back before the cursor moves past it.
    await options.publisher?.observe([...(pulled.base?.heads ?? []), ...pulled.entries])
    options.rewrapper?.observe(pulled.entries, current.cursor, pulled.cursor, pulled.base)
    options.checkpointer?.observe(pulled, current.cursor)
    let gone: SyncedItem[] = []
    if (pulled.base) {
      log('SYNC_LOG_COMPACTED_ADOPTED')
      gone = await rebase(current, folder, pulled.base, pulled.entries)
    }
    await foldIn(current, folder, pulled.entries, sync)
    // The folded heads and the cursor are saved before any file is written: a file changed in
    // place by a step that never finished is then recognised as the version that landed.
    stillThere(current, folder)
    current.cursor = pulled.cursor
    noteRemovals(current)
    // A turn first: a save after a large fold serializes every item it changed.
    await nextTurn()
    save()
    await removeGone(current, folder, gone)
    // Each file the step writes is recorded in the state only once the whole batch is flushed;
    // a failed flush saves nothing of it, and the next round writes those files again.
    const settled = await withWrites(current, folder, (writes) =>
      materialize(current, folder, writes, sync)
    )
    // An item a person changed while the step ran is settled once their change is sent.
    const resolutions = settled.filter(({ item }) => !item.base)
    await nextTurn()
    save()
    // With part of the log unread, this device's view is behind: write nothing on top of it.
    if (pulled.waitingForKey) return true
    if (stopped) return false
    if (resolveConflicts && resolutions.length > 0) {
      await resolve(current, folder, sync, resolutions)
      return pullRound(current, folder, sync, false)
    }
    return false
  }

  async function release(current: PiSyncState, sync: PiSyncClient) {
    const at = now().getTime()
    const referenced = new Set(
      Object.values(current.items).flatMap((item) =>
        item.heads.flatMap((head) => (head.kind === 'put' ? [head.objectId] : []))
      )
    )
    const due = current.superseded.filter(
      (entry) => !referenced.has(entry.objectId) && at - Date.parse(entry.at) >= PI_SYNC_HISTORY_MS
    )
    if (due.length > 0) {
      await sync.release(due.map((entry) => entry.objectId))
      const released = new Set(due.map((entry) => entry.objectId))
      current.superseded = current.superseded.filter((entry) => !released.has(entry.objectId))
    }
    // A deletion past the history window needs no heads kept: nothing can be restored from it.
    for (const item of Object.values(current.items))
      if (
        !item.path &&
        item.deletedAt &&
        at - Date.parse(item.deletedAt) >= PI_SYNC_HISTORY_MS &&
        item.heads.every((head) => head.kind === 'delete')
      )
        delete current.items[item.itemId]
    save()
  }

  /** Ends a round sync was turned off in, with what it did so far saved. */
  async function stoppedRound(): Promise<PiSyncResult> {
    save()
    await stateSaved()
    return { status: 'stopped' }
  }

  async function round(): Promise<PiSyncResult> {
    roundCodes.clear()
    try {
      // A state dropped by a failed step is read again from disk, so the last save must be there.
      await stateSaved()
      const { root: folder, state: current, client: sync } = prepare()
      checkFolder(current, folder)
      refill = false
      // The pull goes first: it shows which content key versions exist, and with part of the log
      // unread this device's keys are behind, so its queue holds rather than send under them.
      if (await pullRound(current, folder, sync, true)) {
        log('SYNC_WAITING_FOR_KEY')
        return { status: 'waiting_for_key' }
      }
      if (stopped) return await stoppedRound()
      // Writes a past round queued but never saw appended go next, as the same entries, so a lost
      // answer lands once. Until they are delivered nothing new is written on top of them, and once
      // they are, the view reads them back so the folder is not sent again as a second version.
      if ((await deliverQueued(sync)) && (await pullRound(current, folder, sync, true))) {
        log('SYNC_WAITING_FOR_KEY')
        return { status: 'waiting_for_key' }
      }
      const pushed = !stopped && (await pushLocal(current, folder, sync))
      if (stopped) return await stoppedRound()
      const published = (await options.publisher?.publish(sync)) ?? false
      if ((pushed || published) && (await pullRound(current, folder, sync, true))) {
        log('SYNC_WAITING_FOR_KEY')
        return { status: 'waiting_for_key' }
      }
      // After the writers, so this round's own puts are in the view and rewrapped with the rest.
      const rewrapped = (await options.rewrapper?.rewrap(sync)) ?? false
      if (rewrapped && (await pullRound(current, folder, sync, true))) {
        log('SYNC_WAITING_FOR_KEY')
        return { status: 'waiting_for_key' }
      }
      // A write a writer could not deliver (it logged the code and went on) is still queued:
      // the round is not synced until the queue is empty, and this throws why it is not.
      await deliverQueued(sync)
      await release(current, sync)
      // The primary's checkpoint, when its gates allow; it never fails the round.
      await options.checkpointer?.write(sync).catch((error: unknown) => log(codeOf(error)))
      await stateSaved()
      // The cursor is on disk: tell Adea how far this device read, so pruning never strands it.
      // Best effort and quiet against a Control Plane from before compaction.
      await sync.ack?.(current.cursor)
      approval = undefined
      verifyState()
      return { status: 'synced' }
    } catch (error) {
      await stateSaved().catch(() => undefined)
      const code = isOffline(error) ? 'SYNC_OFFLINE' : codeOf(error)
      log(code)
      // The keys this device could read are not current: nothing was sealed or sent under them.
      if (code === 'SYNC_HOLD_FOR_KEYS') return { status: 'waiting_for_key', code }
      if (code === 'SYNC_AUTHOR_UNKNOWN' && (await askForApproval()))
        return { status: 'waiting_for_approval', code }
      return { status: 'failed', code }
    }
  }

  /** Delivers the queue; true when it appended anything. */
  async function deliverQueued(sync: PiSyncClient): Promise<boolean> {
    if (!sync.flush) return false
    try {
      // Writes refused under a key since revoked go out again as new writes once this device
      // signs with an approved key; none is ever resent under the revoked one.
      await sync.replayRevoked?.()
      // A refused write (a revoked key, an oversized entry) is reported and kept, listed for the
      // person, until they have seen it or the same change lands again as a new write.
      const flushed = await sync.flush()
      for (const write of flushed.refused) log(write.code)
      return flushed.delivered.length > 0
    } finally {
      if (sync.pending) refused = syncOutboxCounts(await sync.pending().catch(() => [])).refused
    }
  }

  /** Whether an approval of this device is pending on the manager devices, asking for one if not. */
  async function askForApproval(): Promise<boolean> {
    if (!options.requestApproval) return false
    if (approval && Date.parse(approval.expiresAt) > now().getTime()) return true
    approval = undefined
    const asked = await options.requestApproval().catch(() => 'refused' as const)
    if (typeof asked === 'string') {
      log(asked === 'manager' ? 'SYNC_MANAGER_KEY_UNKNOWN' : 'SYNC_APPROVAL_REFUSED')
      return false
    }
    approval = asked
    return true
  }

  /** What a finished round means for the person. */
  function settle(result: PiSyncResult) {
    if (result.status === 'stopped') outcome = 'stopped'
    else if (result.status === 'waiting_for_key') outcome = 'waiting_for_key'
    else if (result.status === 'waiting_for_approval') outcome = 'waiting_for_approval'
    else if (result.code === 'SYNC_OFFLINE') outcome = 'offline'
    else if (result.code === 'SYNC_FOLDER_MISSING') outcome = 'folder_missing'
    else if (roundCodes.has('SYNC_QUOTA_EXCEEDED')) outcome = 'storage_full'
    else if (result.status === 'failed') outcome = 'failed'
    else {
      outcome = 'synced'
      lastSyncedAt = now().toISOString()
    }
  }

  function syncOnce(): Promise<PiSyncResult> {
    if (stopped) return Promise.resolve({ status: 'stopped' })
    // Never two rounds at once: a request during a round runs one more round after it.
    if (running) {
      again = true
      return running
    }
    const before = rounds.get(options.statePath)
    const started = (async () => {
      let result: PiSyncResult
      if (before) {
        // An engine stopped mid-round: what it still sent is read from its state, not sent again.
        await before
        state = undefined
        tracked = undefined
        client = undefined
      }
      for (;;) {
        again = false
        result = stopped ? { status: 'stopped' } : await round()
        settle(result)
        if (!again || stopped) break
      }
      running = undefined
      return result
    })()
    running = started
    rounds.set(options.statePath, started)
    void started.finally(() => {
      if (rounds.get(options.statePath) === started) rounds.delete(options.statePath)
    })
    return started
  }

  const trigger = createSyncTrigger(
    () => void syncOnce(),
    options.debounceMs ?? PI_SYNC_DEBOUNCE_MS
  )
  const schedule = () => trigger.notify()

  return {
    start() {
      if (interval || stopped) return
      interval = setInterval(() => void syncOnce(), options.intervalMs ?? PI_SYNC_INTERVAL_MS)
      if (options.watch !== false) {
        try {
          const { root: folder } = prepare()
          watcher = watch(folder, { recursive: true }, (_event, name) => {
            // The engine's own temporary files and machine noise never start a round.
            if (name && isIgnoredName(basename(String(name)))) return
            // Late native callbacks can describe edits the metadata observer has
            // already synced. Verify the hint before spending a cloud request.
            if (options.reconcile === false || !reconciler) schedule()
            else reconciler.notifyNativeEvent()
          })
          watcher.on('error', () => {
            log('SYNC_WATCH_FAILED')
            watcher?.close()
            watcher = undefined
          })
        } catch (error) {
          log(codeOf(error))
        }
      }
      if (options.reconcile !== false) {
        try {
          const { root: folder } = prepare()
          const identity = lstatSync(folder, { bigint: true })
          reconciler = createSyncReconciler({
            root: folder,
            identity,
            onChange: schedule,
            onError: log,
            ...(options.reconcileIntervalMs === undefined
              ? {}
              : { intervalMs: options.reconcileIntervalMs }),
          })
          reconciler.start()
        } catch {
          log('SYNC_RECONCILE_UNAVAILABLE')
        }
      }
      void syncOnce()
    },
    /** Fills the folder again from the log if it is missing (PiDeviceSyncHandle.chooseAgain). */
    chooseAgain() {
      if (outcome !== 'folder_missing') return
      refill = true
      void syncOnce()
    },
    stop() {
      stopped = true
      if (interval) clearInterval(interval)
      trigger.stop()
      watcher?.close()
      reconciler?.stop()
      reconciler = undefined
      interval = undefined
      watcher = undefined
    },
    syncOnce,
    status(): PiSyncStatus {
      const conflicts = Object.values(state?.items ?? {}).reduce(
        (total, item) => total + (item.copies?.length ?? 0),
        0
      )
      const phase = stopped ? 'stopped' : running ? 'syncing' : outcome
      return {
        state: phase,
        conflicts,
        ...(refused > 0 ? { refused } : {}),
        ...(lastSyncedAt ? { lastSyncedAt } : {}),
        ...(phase === 'waiting_for_approval' && approval ? { approval } : {}),
      }
    },
    /** The workspace's stored bytes and quota, when the client can ask. */
    async usage(): Promise<PiSyncUsage | undefined> {
      const { client: sync } = prepare()
      return sync.usage ? sync.usage() : undefined
    },
  }
}

/** A request that never reached Adea: a fetch-level TypeError, or a socket failure Bun names. */
export function isOffline(error: unknown): boolean {
  if (error instanceof DeviceSyncRequestError) return false
  if (error instanceof TypeError && /fetch|network/i.test(error.message)) return true
  const code = (error as { code?: unknown } | null)?.code
  return (
    typeof code === 'string' &&
    /^(?:ConnectionRefused|ConnectionClosed|FailedToOpenSocket|ECONNREFUSED|ECONNRESET|ENOTFOUND|ENETUNREACH|EAI_AGAIN|ETIMEDOUT)$/.test(
      code
    )
  )
}

/** How long a loop over every item may run before it lets the shell answer. */
const PACE_SLICE_MS = 8

const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve))

/**
 * For loops over every item or file of the folder: resolves at once until PACE_SLICE_MS have
 * passed since the last yield, then yields one turn of the event loop. A 10,000-item fold or idle
 * pass ran 80-130 ms in one piece. Rounds never overlap, so nothing else changes the state while
 * a loop waits.
 */
function createPacer() {
  let sliceStart = performance.now()
  return async () => {
    if (performance.now() - sliceStart < PACE_SLICE_MS) return
    await nextTurn()
    sliceStart = performance.now()
  }
}

const headIds = (item: SyncedItem) => item.heads.map((head) => head.entryId)

/**
 * With losing versions that are not in the folder yet, records the other heads as what the file
 * came from, so a change made before they are there does not replace them unseen.
 */
function keepUnseen(item: SyncedItem, conflicts: readonly SyncItemVersion[]) {
  const placed = new Set([
    ...(item.copies ?? []).map((copy) => copy.entryId),
    ...(item.resolved ?? []),
  ])
  const unseen = new Set(conflicts.flatMap(({ entryId }) => (placed.has(entryId) ? [] : [entryId])))
  if (unseen.size > 0) item.made = headIds(item).filter((entryId) => !unseen.has(entryId))
}

/**
 * Notes on each unchanged file whose item is deleted in the log that the next step removes it. The
 * note is on disk before the file goes, so after a crash in between a missing file is that removal,
 * not a delete by the person, which would also replace an edit still to come back as a copy.
 */
function noteRemovals(current: PiSyncState) {
  for (const item of Object.values(current.items)) {
    if (!item.path || !item.heads.some((head) => head.kind === 'delete')) continue
    if (item.base || foldSyncItems(item.heads).get(item.itemId)?.current) delete item.removing
    else item.removing = true
  }
}

/** Whether `path`, or what is left of the way to it, is on the drive the items' files were on. */
function onSameDrive(state: PiSyncState, path: string): boolean {
  const placed = Object.values(state.items).find((item) => item.path && item.metadata)
  return !placed || placed.metadata!.split(':')[0] === deviceOf(path)
}

/** The heads a local change replaces: what the file it was made on came from. */
const parentsFor = (item: SyncedItem) =>
  item.base ??
  item.made ??
  (item.sent && !item.heads.some((head) => head.entryId === item.sent)
    ? [item.sent]
    : headIds(item))

/**
 * The heads a local change was made on, moved past this device's own writes among `entries`: each
 * was read from the file as it was then, so what is in the folder now came after it. Without this,
 * a file edited or deleted again while its last write was still on its way would be sent beside
 * that write instead of after it, and the older version would come back as a conflict copy.
 */
function pastOwnWrites(base: string[], entries: readonly OpenedSyncEntry[], keyId: string) {
  for (const entry of entries) {
    if (entry.kind === 'rewrap' || entry.authorKeyId !== keyId) continue
    const { parents } = entry
    // A write that also replaced a version the person had not seen (a settled conflict) is not one
    // their change was made on: it stays beside the change.
    if (base.length === 0 ? parents.length > 0 : parents.length === 0) continue
    if (!parents.every((id) => base.includes(id))) continue
    base = [...base.filter((id) => !parents.includes(id)), entry.entryId]
  }
  return base
}

/**
 * Reads of the folder: directly, or through a step's pending writes. Hashing never holds the loop:
 * a file over 4 MiB is read off the main thread a slice at a time (folder.ts hashFileAt).
 */
type FolderView = Pick<FolderWrites, 'stat' | 'hash'>

const directView = (folder: string): FolderView => ({
  stat: (path) => statFile(folder, path),
  hash: (path) => hashFile(folder, path),
})

/** Whether the file differs from what the log last gave or took for this item. */
async function locallyModified(view: FolderView, item: SyncedItem): Promise<boolean> {
  if (!item.path || !item.sha256) return false
  const file = view.stat(item.path)
  if (!file) return true
  if (file.metadata === item.metadata) return false
  return (await view.hash(item.path)) !== item.sha256
}

/**
 * After a flush: each item and conflict copy recorded from one of the step's writes takes the
 * file's final stat (the rename into place changed its ctime), so it is not taken for a local edit.
 */
function adoptFlushed(current: PiSyncState, flushed: FlushedWrites) {
  for (const item of Object.values(current.items)) {
    const own = item.path === undefined ? undefined : flushed.get(item.path)
    if (own && item.metadata === own.provisionalMetadata) {
      item.size = own.file.size
      item.mtimeMs = own.file.mtimeMs
      item.metadata = own.file.metadata
    }
    for (const copy of item.copies ?? []) {
      const kept = flushed.get(copy.path)
      if (kept && copy.metadata === kept.provisionalMetadata) copy.metadata = kept.file.metadata
    }
  }
}

function record(item: SyncedItem, file: LocalFile, sha256: string) {
  item.path = file.path
  item.sha256 = sha256
  item.size = file.size
  item.mtimeMs = file.mtimeMs
  item.metadata = file.metadata
}

/**
 * A path for a conflict copy that no other item holds, or the one already holding the version's
 * bytes. `self` is the item being placed, whose own file never blocks it.
 */
async function copyTarget(
  index: ItemIndex,
  folder: string,
  view: FolderView,
  version: SyncItemVersion,
  self?: SyncedItem
): Promise<Readonly<{ path: string; present: boolean }> | undefined> {
  for (let attempt = 1; attempt <= 8; attempt += 1) {
    const path = conflictPath(version.path, version.authorKeyId, attempt)
    resolveInRoot(folder, path)
    const held = index.holder(path, self) !== undefined
    const disk = view.stat(path)
    if (!held && !disk) return { path, present: false }
    if (!held && disk && (await view.hash(path)) === version.plaintextSha256)
      return { path, present: true }
  }
  return undefined
}

/**
 * Whether the item is its folded winner exactly, with no conflict, copy or resolved version: what
 * applying the winner would leave as it is.
 */
function isSettled(
  item: SyncedItem,
  folded: Readonly<{ current?: SyncItemVersion; conflicts: readonly SyncItemVersion[] }>
): boolean {
  const winner = folded.current
  return (
    winner !== undefined &&
    folded.conflicts.length === 0 &&
    item.copies === undefined &&
    item.resolved === undefined &&
    item.path === winner.path &&
    item.sha256 === winner.plaintextSha256 &&
    item.entryId === winner.entryId &&
    item.objectId === winner.objectId &&
    item.dataKey === winner.dataKey
  )
}

type ItemIndex = ReturnType<typeof indexItems>

/**
 * The items at each path and the items keeping conflict copies, for one step over the state.
 * Finding the item at a path was a scan of every item, once or more per applied version: quadratic
 * in the folder's size. The step calls `update` after it changes an item's path or copies.
 */
function indexItems(current: PiSyncState) {
  const byPath = new Map<string, Set<SyncedItem>>()
  const pathOf = new Map<SyncedItem, string>()
  const withCopies = new Set<SyncedItem>()
  function update(item: SyncedItem) {
    const before = pathOf.get(item)
    if (before !== item.path) {
      if (before !== undefined) {
        const holders = byPath.get(before)!
        holders.delete(item)
        if (holders.size === 0) byPath.delete(before)
        pathOf.delete(item)
      }
      if (item.path !== undefined) {
        let holders = byPath.get(item.path)
        if (!holders) byPath.set(item.path, (holders = new Set()))
        holders.add(item)
        pathOf.set(item, item.path)
      }
    }
    if (item.copies?.length) withCopies.add(item)
    else withCopies.delete(item)
  }
  for (const item of Object.values(current.items)) update(item)
  return {
    update,
    withCopies: withCopies as ReadonlySet<SyncedItem>,
    /** An item other than `self` at `path`. */
    holder(path: string, self?: SyncedItem): SyncedItem | undefined {
      for (const item of byPath.get(path) ?? []) if (item !== self) return item
      return undefined
    },
  }
}

/** A code for a log line: the sync codes, a file system errno, or a generic failure. */
export function codeOf(error: unknown): string {
  if (
    error instanceof DeviceSyncError ||
    error instanceof DeviceSyncRequestError ||
    error instanceof PiSyncPathError
  )
    return error.code
  const errno = (error as { code?: unknown } | null)?.code
  if (typeof errno === 'string' && /^E[A-Z]+$/.test(errno)) return `SYNC_FS_${errno}`
  // This package's own errors carry a code as their message, never data.
  if (error instanceof Error && /^(?:SYNC|PI)_[A-Z_]+$/.test(error.message)) return error.message
  return 'SYNC_FAILED'
}
