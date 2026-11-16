import type {
  SignedSyncEntry,
  StoredSyncEntry,
  SyncHlc,
  SyncNamespace,
  SyncRegisteredCheckpoint,
} from '@adea-ai/runtime-gateway-protocol/device-sync'

/**
 * Where a device keeps its end of encrypted device sync between runs (adea-ai/adea#1865): the log
 * it has read and the writes it has not delivered yet. Everything kept here is ciphertext as Adea
 * already holds it or will hold it: sealed, signed log entries and sealed object blobs. No path,
 * name, content key, data key or plaintext byte is ever handed to a store, so a store needs no
 * encryption of its own and a lost or copied store discloses nothing Adea could not.
 */

/** Where a queued write has got to. Each step is idempotent, so a retry resumes at its stage. */
export type QueuedSyncWriteStage = 'sealed' | 'uploaded' | 'committed'

/**
 * One write this device made and has not seen appended yet. `entry` is the exact signed entry a
 * retry resends, so an append whose answer was lost lands once, never twice.
 */
export type QueuedSyncWrite = Readonly<{
  entryId: string
  kind: 'put' | 'delete'
  namespace: SyncNamespace
  itemId: string
  entry: SignedSyncEntry
  /** A put's sealed object: its id, its sealed bytes and their checksum. */
  object?: Readonly<{ objectId: string; blob: Uint8Array; ciphertextSha256: string }>
  stage: QueuedSyncWriteStage
  /** Set once an append of `entry` was attempted: from then on it is only ever resent as is. */
  appendAttempted: boolean
  /** ISO time it was queued. */
  queuedAt: string
  attempts: number
  /** The last code a delivery attempt stopped at. */
  lastCode?: string
  /**
   * Set when Adea refused the write for good (a revoked key, say). It is kept, never sent, until
   * the person has seen it or the same change lands again as a new write.
   */
  refused?: string
  /**
   * A refused write queued again as a new entry (after re-approval): the replay's entry id. It
   * stops a second replay, but does not make this row discardable; only `landedAs` does.
   */
  replayedAs?: string
  /** Set with `landedSeq` only once Adea appended the replay `replayedAs` and answered its seq. */
  landedAs?: string
  landedSeq?: number
}>

/** The writes a device has queued, in the order it made them. */
export interface DeviceSyncOutboxStore {
  list(): Promise<readonly QueuedSyncWrite[]>
  /** Inserts or replaces by `entryId`, keeping the write's place in the queue. */
  save(write: QueuedSyncWrite): Promise<void>
  /** Drops a write and any linked originals together in one durable step. */
  drop(entryId: string, relatedEntryIds?: readonly string[]): Promise<void>
  /**
   * In one durable step: drops the delivered write `entryId` and saves `original` (already queued)
   * as given. A replay lands this way, so the replay row never leaves without its original
   * recording where it landed, and the original never says landed while its replay is queued.
   */
  land(entryId: string, original: QueuedSyncWrite): Promise<void>
}

/**
 * A checkpoint the device adopted after Adea compacted its log (sync-compaction design 2.6): the
 * registered checkpoint entry and its snapshot parts, sealed, exactly as Adea served them. The
 * kept entries are the tail after its `throughSeq`.
 */
export type DeviceSyncLogBase = Readonly<{
  checkpoint: SyncRegisteredCheckpoint
  parts: readonly Uint8Array[]
}>

/** The log a device has read, as Adea served it: sealed entries up to `cursor`. */
export type DeviceSyncLogSnapshot = Readonly<{
  /** The highest seq read: where the next pull starts, and the floor below which a head is a rollback. */
  cursor: number
  hlc?: SyncHlc
  /** The checkpoint the entries continue from, once the device adopted one. */
  base?: DeviceSyncLogBase
  entries: readonly StoredSyncEntry[]
  /** When this device last finished a pull, as an ISO time. */
  syncedAt?: string
}>

export interface DeviceSyncLogStore {
  read(): Promise<DeviceSyncLogSnapshot>
  /** The stored cursor alone: the rollback floor a pull checks, without reading every entry. */
  cursor(): Promise<number>
  /** Adds the entries a pull read and moves the cursor; a cursor below the stored one is refused. */
  append(update: DeviceSyncLogSnapshot): Promise<void>
  /**
   * In one durable step: forgets every kept entry, keeps `base` and the entries after its
   * `throughSeq` up to `cursor`, and moves the cursor. A cursor below the stored one is refused,
   * as `append` refuses it.
   */
  rebase(update: DeviceSyncLogSnapshot & Readonly<{ base: DeviceSyncLogBase }>): Promise<void>
}

/** A device's sync index: the log it read and the writes it queued. */
export type DeviceSyncIndex = Readonly<{
  log: DeviceSyncLogStore
  outbox: DeviceSyncOutboxStore
  /** Forgets everything, for sign-out or removing the account from this device. */
  clear(): Promise<void>
}>

export class DeviceSyncIndexError extends Error {
  constructor(readonly code: 'SYNC_INDEX_ROLLED_BACK' | 'SYNC_INDEX_UNAVAILABLE') {
    super(code)
    this.name = 'DeviceSyncIndexError'
  }
}

const copyBytes = (bytes: Uint8Array): Uint8Array => new Uint8Array(bytes)

/** A rebase as the stored log it leaves: the base and the entries after it, up to the cursor. */
function rebasedSyncLog(
  stored: DeviceSyncLogSnapshot,
  update: DeviceSyncLogSnapshot & Readonly<{ base: DeviceSyncLogBase }>
): DeviceSyncLogSnapshot {
  if (update.cursor < stored.cursor) throw new DeviceSyncIndexError('SYNC_INDEX_ROLLED_BACK')
  const from = update.base.checkpoint.throughSeq
  return mergeSyncLog(
    { cursor: from, base: update.base, entries: [] },
    {
      ...update,
      ...((update.hlc ?? stored.hlc) ? { hlc: update.hlc ?? stored.hlc } : {}),
      ...((update.syncedAt ?? stored.syncedAt)
        ? { syncedAt: update.syncedAt ?? stored.syncedAt }
        : {}),
    }
  )
}

function copyWrite(write: QueuedSyncWrite): QueuedSyncWrite {
  return structuredClone({
    ...write,
    ...(write.object ? { object: { ...write.object, blob: copyBytes(write.object.blob) } } : {}),
  })
}

/** Merges a pull into a stored log: entries above the old cursor, in seq order, no duplicates. */
export function mergeSyncLog(
  stored: DeviceSyncLogSnapshot,
  update: DeviceSyncLogSnapshot
): DeviceSyncLogSnapshot {
  if (update.cursor < stored.cursor) throw new DeviceSyncIndexError('SYNC_INDEX_ROLLED_BACK')
  // Stored entries all sit at or below the stored cursor, so only the update can repeat a seq.
  // The first copy of each is kept, as the IndexedDB index keys entries by seq.
  const added = update.entries
    .filter((entry) => entry.seq > stored.cursor && entry.seq <= update.cursor)
    .toSorted((left, right) => left.seq - right.seq)
    .filter((entry, index, sorted) => index === 0 || sorted[index - 1]!.seq !== entry.seq)
  return {
    cursor: update.cursor,
    ...(stored.base ? { base: stored.base } : {}),
    entries: [...stored.entries, ...added],
    ...((update.hlc ?? stored.hlc) ? { hlc: update.hlc ?? stored.hlc } : {}),
    ...((update.syncedAt ?? stored.syncedAt)
      ? { syncedAt: update.syncedAt ?? stored.syncedAt }
      : {}),
  }
}

/** An index held in memory: the default, and what tests use. It forgets everything on reload. */
export function createMemorySyncIndex(): DeviceSyncIndex {
  let log: DeviceSyncLogSnapshot = { cursor: 0, entries: [] }
  let writes: QueuedSyncWrite[] = []
  return {
    log: {
      read: async () => structuredClone(log),
      cursor: async () => log.cursor,
      async append(update) {
        log = mergeSyncLog(log, structuredClone(update))
      },
      async rebase(update) {
        log = rebasedSyncLog(log, structuredClone(update))
      },
    },
    outbox: {
      list: async () => writes.map(copyWrite),
      async save(write) {
        const index = writes.findIndex((candidate) => candidate.entryId === write.entryId)
        if (index < 0) writes = [...writes, copyWrite(write)]
        else writes = writes.with(index, copyWrite(write))
      },
      async drop(entryId, relatedEntryIds = []) {
        const ids = new Set([entryId, ...relatedEntryIds])
        writes = writes.filter((write) => !ids.has(write.entryId))
      },
      async land(entryId, original) {
        writes = writes.flatMap((write) =>
          write.entryId === entryId
            ? []
            : write.entryId === original.entryId
              ? [copyWrite(original)]
              : [write]
        )
      },
    },
    async clear() {
      log = { cursor: 0, entries: [] }
      writes = []
    },
  }
}

const LOG_STORE = 'log'
const META_STORE = 'meta'
const OUTBOX_STORE = 'outbox'
/** One row, the adopted checkpoint (`DeviceSyncLogBase`); added in version 2. */
const BASE_STORE = 'base'
/**
 * 2: the `base` store (sync-compaction design 2.6). Raising it is one way: a build from before it
 * fails to open the index (`VersionError`) and reads the log from Adea instead.
 */
const INDEX_DB_VERSION = 2

/** The IndexedDB database name for one workspace's sync index. */
export const syncIndexDatabaseName = (controlPlaneWorkspaceId: string) =>
  `adea-device-sync:${controlPlaneWorkspaceId}`

function done<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.addEventListener('success', () => resolve(request.result))
    request.addEventListener('error', () =>
      reject(request.error ?? new DeviceSyncIndexError('SYNC_INDEX_UNAVAILABLE'))
    )
  })
}

function finished(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.addEventListener('complete', () => resolve())
    const failed = () =>
      reject(transaction.error ?? new DeviceSyncIndexError('SYNC_INDEX_UNAVAILABLE'))
    transaction.addEventListener('abort', failed)
    transaction.addEventListener('error', failed)
  })
}

type OutboxRow = QueuedSyncWrite & { order: number }
type MetaRow = { key: 'log'; cursor: number; hlc?: SyncHlc; syncedAt?: string; nextOrder: number }
type BaseRow = {
  key: 'base'
  checkpoint: SyncRegisteredCheckpoint
  parts: readonly Uint8Array[]
}

async function meta(transaction: IDBTransaction): Promise<MetaRow> {
  const row = (await done(transaction.objectStore(META_STORE).get('log'))) as MetaRow | undefined
  return row ?? { key: 'log', cursor: 0, nextOrder: 1 }
}
/**
 * The browser's and phone's index, in IndexedDB (one database per Control Plane workspace). It holds
 * only the ciphertext described above. `indexedDB` is the factory to use, the page's by default.
 */
export function createIndexedDbSyncIndex(
  options: Readonly<{ controlPlaneWorkspaceId: string; indexedDB?: IDBFactory }>
): DeviceSyncIndex {
  const factory = options.indexedDB ?? globalThis.indexedDB
  const name = syncIndexDatabaseName(options.controlPlaneWorkspaceId)
  let opening: Promise<IDBDatabase> | undefined
  const database = () => {
    if (!factory) return Promise.reject(new DeviceSyncIndexError('SYNC_INDEX_UNAVAILABLE'))
    opening ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = factory.open(name, INDEX_DB_VERSION)
      request.addEventListener('upgradeneeded', () => {
        const db = request.result
        if (!db.objectStoreNames.contains(LOG_STORE))
          db.createObjectStore(LOG_STORE, { keyPath: 'seq' })
        if (!db.objectStoreNames.contains(META_STORE))
          db.createObjectStore(META_STORE, { keyPath: 'key' })
        if (!db.objectStoreNames.contains(OUTBOX_STORE)) {
          const outbox = db.createObjectStore(OUTBOX_STORE, { keyPath: 'entryId' })
          outbox.createIndex('order', 'order')
        }
        if (!db.objectStoreNames.contains(BASE_STORE))
          db.createObjectStore(BASE_STORE, { keyPath: 'key' })
      })
      request.addEventListener('success', () => {
        const db = request.result
        // Let a deletion (account removal) or a newer schema in another tab proceed; the next
        // call opens the database again.
        db.onversionchange = () => {
          db.close()
          opening = undefined
        }
        resolve(db)
      })
      request.addEventListener('error', () => {
        opening = undefined
        reject(request.error ?? new DeviceSyncIndexError('SYNC_INDEX_UNAVAILABLE'))
      })
    })
    return opening
  }

  return {
    log: {
      async cursor() {
        const db = await database()
        return (await meta(db.transaction(META_STORE, 'readonly'))).cursor
      },
      async read() {
        const db = await database()
        const transaction = db.transaction([LOG_STORE, META_STORE, BASE_STORE], 'readonly')
        const [row, entries, base] = await Promise.all([
          meta(transaction),
          done(transaction.objectStore(LOG_STORE).getAll()) as Promise<StoredSyncEntry[]>,
          done(transaction.objectStore(BASE_STORE).get('base')) as Promise<BaseRow | undefined>,
        ])
        return {
          cursor: row.cursor,
          ...(base ? { base: { checkpoint: base.checkpoint, parts: base.parts } } : {}),
          entries: entries.filter(
            (entry) => entry.seq <= row.cursor && (!base || entry.seq > base.checkpoint.throughSeq)
          ),
          ...(row.hlc ? { hlc: row.hlc } : {}),
          ...(row.syncedAt ? { syncedAt: row.syncedAt } : {}),
        }
      },
      async append(update) {
        const db = await database()
        const transaction = db.transaction([LOG_STORE, META_STORE], 'readwrite')
        const commit = finished(transaction)
        let refused = false
        // Requests chain in callbacks: an await between them would let the transaction close.
        const read = transaction.objectStore(META_STORE).get('log')
        read.addEventListener('success', () => {
          const row: MetaRow = (read.result as MetaRow | undefined) ?? {
            key: 'log',
            cursor: 0,
            nextOrder: 1,
          }
          if (update.cursor < row.cursor) {
            refused = true
            transaction.abort()
            return
          }
          const store = transaction.objectStore(LOG_STORE)
          for (const entry of update.entries)
            if (entry.seq > row.cursor && entry.seq <= update.cursor) store.put(entry)
          transaction.objectStore(META_STORE).put({
            ...row,
            cursor: update.cursor,
            ...((update.hlc ?? row.hlc) ? { hlc: update.hlc ?? row.hlc } : {}),
            ...((update.syncedAt ?? row.syncedAt)
              ? { syncedAt: update.syncedAt ?? row.syncedAt }
              : {}),
          } satisfies MetaRow)
        })
        try {
          await commit
        } catch (error) {
          if (refused) throw new DeviceSyncIndexError('SYNC_INDEX_ROLLED_BACK')
          throw error
        }
      },
      async rebase(update) {
        const db = await database()
        const transaction = db.transaction([LOG_STORE, META_STORE, BASE_STORE], 'readwrite')
        const commit = finished(transaction)
        let refused = false
        const read = transaction.objectStore(META_STORE).get('log')
        read.addEventListener('success', () => {
          const row: MetaRow = (read.result as MetaRow | undefined) ?? {
            key: 'log',
            cursor: 0,
            nextOrder: 1,
          }
          if (update.cursor < row.cursor) {
            refused = true
            transaction.abort()
            return
          }
          const from = update.base.checkpoint.throughSeq
          const store = transaction.objectStore(LOG_STORE)
          store.clear()
          for (const entry of update.entries)
            if (entry.seq > from && entry.seq <= update.cursor) store.put(entry)
          transaction.objectStore(BASE_STORE).put({
            key: 'base',
            checkpoint: update.base.checkpoint,
            parts: update.base.parts.map(copyBytes),
          } satisfies BaseRow)
          transaction.objectStore(META_STORE).put({
            ...row,
            cursor: update.cursor,
            ...((update.hlc ?? row.hlc) ? { hlc: update.hlc ?? row.hlc } : {}),
            ...((update.syncedAt ?? row.syncedAt)
              ? { syncedAt: update.syncedAt ?? row.syncedAt }
              : {}),
          } satisfies MetaRow)
        })
        try {
          await commit
        } catch (error) {
          if (refused) throw new DeviceSyncIndexError('SYNC_INDEX_ROLLED_BACK')
          throw error
        }
      },
    },
    outbox: {
      async list() {
        const db = await database()
        const transaction = db.transaction(OUTBOX_STORE, 'readonly')
        const rows = (await done(
          transaction.objectStore(OUTBOX_STORE).index('order').getAll()
        )) as OutboxRow[]
        return rows.map(({ order: _order, ...write }) => write)
      },
      async save(write) {
        const db = await database()
        const transaction = db.transaction([OUTBOX_STORE, META_STORE], 'readwrite')
        const commit = finished(transaction)
        const store = transaction.objectStore(OUTBOX_STORE)
        const existing = store.get(write.entryId)
        existing.addEventListener('success', () => {
          const known = existing.result as OutboxRow | undefined
          if (known) {
            store.put({ ...copyWrite(write), order: known.order } satisfies OutboxRow)
            return
          }
          const metaStore = transaction.objectStore(META_STORE)
          const read = metaStore.get('log')
          read.onsuccess = () => {
            const row: MetaRow = (read.result as MetaRow | undefined) ?? {
              key: 'log',
              cursor: 0,
              nextOrder: 1,
            }
            metaStore.put({ ...row, nextOrder: row.nextOrder + 1 } satisfies MetaRow)
            store.put({ ...copyWrite(write), order: row.nextOrder } satisfies OutboxRow)
          }
        })
        await commit
      },
      async drop(entryId, relatedEntryIds = []) {
        const db = await database()
        const transaction = db.transaction(OUTBOX_STORE, 'readwrite')
        const commit = finished(transaction)
        const store = transaction.objectStore(OUTBOX_STORE)
        for (const id of [entryId, ...relatedEntryIds]) store.delete(id)
        await commit
      },
      async land(entryId, original) {
        const db = await database()
        const transaction = db.transaction(OUTBOX_STORE, 'readwrite')
        const commit = finished(transaction)
        const store = transaction.objectStore(OUTBOX_STORE)
        const existing = store.get(original.entryId)
        existing.addEventListener('success', () => {
          const known = existing.result as OutboxRow | undefined
          // An original the person already dismissed has nothing to record on.
          if (known) store.put({ ...copyWrite(original), order: known.order } satisfies OutboxRow)
          store.delete(entryId)
        })
        await commit
      },
    },
    async clear() {
      const db = await database()
      const stores = [LOG_STORE, META_STORE, OUTBOX_STORE, BASE_STORE]
      const transaction = db.transaction(stores, 'readwrite')
      const commit = finished(transaction)
      for (const store of stores) transaction.objectStore(store).clear()
      await commit
    },
  }
}

/** Deletes a workspace's browser index outright, for removing the account from this browser. */
export async function deleteIndexedDbSyncIndex(
  options: Readonly<{ controlPlaneWorkspaceId: string; indexedDB?: IDBFactory }>
): Promise<void> {
  const factory = options.indexedDB ?? globalThis.indexedDB
  if (!factory) return
  await done(factory.deleteDatabase(syncIndexDatabaseName(options.controlPlaneWorkspaceId)))
}
