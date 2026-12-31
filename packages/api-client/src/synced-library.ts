import type { ContentSeal } from '@adea-ai/runtime-gateway-protocol/content-key'
import {
  compareSyncHlc,
  type SyncItemState,
  type SyncItemVersion,
  type SyncNamespace,
  type SyncSnapshot,
  type SyncSnapshotHead,
} from '@adea-ai/runtime-gateway-protocol/device-sync'

import {
  DeviceSyncRequestError,
  syncCopyDeleted,
  syncManagerActCounts,
  syncOutboxCounts,
  type SyncAuthorities,
  type DeviceSyncBase,
  type DeviceSyncObjectRef,
  type DeviceSyncPull,
  type OpenedSyncEntry,
  type PendingSyncWrite,
} from './device-sync.js'
import type { DeviceSyncLogBase, DeviceSyncLogStore } from './device-sync-store.js'

/**
 * What Agent view's Synced section reads (adea-ai/adea#1867): the items the encrypted sync log
 * holds, opened on this device from sealed copies. Nothing here names a key, cipher or keyring;
 * names, sizes and times exist only after this device opened the entry that carries them.
 */
export type SyncedKind = SyncNamespace

export type SyncedItem = Readonly<{
  /** Stable for one version of one item; the losing version of a conflict has its own. */
  id: string
  kind: SyncedKind
  /** The last path segment. */
  name: string
  /** The path's folder, when it has one. */
  folder?: string
  size: number
  contentType?: string
  /** ISO time the author recorded, falling back to its log clock. */
  modifiedAt: string
  /** The signing key of the device or session that wrote this version. */
  authorKeyId: string
  /** The losing version of a file two devices changed at once; both are kept. */
  conflict: boolean
}>

/** An item with what the library that folded it needs to open it; never leaves the library. */
type FoldedItem = SyncedItem & Readonly<{ object: DeviceSyncObjectRef }>

export type SyncedSnapshot = Readonly<{
  /** Newest first. Deleted items are not listed. */
  items: readonly SyncedItem[]
  /** The pull stopped at an entry sealed under a content key this device does not hold yet. */
  waitingForKey: boolean
  /** Entries this device refused to apply. They never appear as items. */
  rejected: number
  /** When each author key last wrote to the log, as an ISO time. */
  lastWrite: Readonly<Record<string, string>>
  /** What each author key is: a machine (with its relay device id) or a browser or phone. */
  authors: Readonly<Record<string, SyncedAuthor>>
  /** The key this session signs with, so the view can say "This browser". */
  selfKeyId?: string
  /** Ciphertext bytes the workspace stores, against its quota, when the server answered. */
  usage?: Readonly<{ usedBytes: number; quotaBytes: number }>
  /**
   * Whether these items are the log as Adea holds it now. `live`: this refresh read it.
   * `offline`: Adea could not be reached. `unauthorized`: Adea refused this session or device
   * (signed out, revoked, not approved). `unavailable`: Adea answered but could not serve the log.
   * Anything but `live` lists what this device kept from earlier reads, possibly nothing.
   * Absent from libraries built before this field existed; read absent as `live`.
   */
  connection?: SyncedConnection
  /** The code behind a connection that is not `live`, for diagnostics; never shown as text. */
  connectionCode?: string
  /** When the log was last read from Adea, as an ISO time; absent before the first read. */
  syncedAt?: string
  /** Writes made on this device that Adea has not appended yet, and those it refused. */
  outbox?: Readonly<{ pending: number; refused: number }>
}>

export type SyncedConnection = 'live' | 'offline' | 'unauthorized' | 'unavailable'

export type SyncedAuthor = Readonly<{ kind: 'device' | 'session'; deviceId?: string }>

export type SyncedContent =
  | Readonly<{ kind: 'text'; text: string; truncated: boolean }>
  | Readonly<{ kind: 'image'; bytes: Uint8Array; contentType: string }>
  | Readonly<{ kind: 'download'; bytes: Uint8Array; contentType: string }>

/** The part of a device's sync client the library reads through. */
export type SyncedSource = Readonly<{
  /** A source that records when it read (an indexed one) answers with that time too. */
  pull(afterSeq: number): Promise<DeviceSyncPull & Readonly<{ syncedAt?: string }>>
  fold(entries: Iterable<OpenedSyncEntry>): Map<string, SyncItemState>
  getObject(ref: DeviceSyncObjectRef): Promise<Uint8Array>
  usage?(): Promise<Readonly<{ usedBytes: number; quotaBytes: number }>>
  /**
   * The entries this device kept from earlier reads, opened; a library starts from them. A source
   * that keeps only what still folds (`compactSyncedEntries`) also answers when each author last
   * wrote (wall-clock ms), since the entries it dropped no longer say.
   */
  restore?(): Promise<
    DeviceSyncPull & Readonly<{ syncedAt?: string; lastWrite?: Readonly<Record<string, number>> }>
  >
  /** Writes queued on this device and not appended yet. */
  pending?(): Promise<readonly PendingSyncWrite[]>
}>

/**
 * How a failed read of the log leaves the view. A rolled-back log or an entry that fails to verify
 * is never a connection state: those throw, so a tampered log is never shown as merely offline.
 */
export function syncedConnectionOf(
  error: unknown
): Readonly<{ connection: Exclude<SyncedConnection, 'live'>; code: string }> | undefined {
  if (error instanceof DeviceSyncRequestError) {
    if (error.status === 401 || error.status === 403)
      return { connection: 'unauthorized', code: error.code }
    return { connection: 'unavailable', code: error.code }
  }
  if (error instanceof Error && error.message === 'RELAY_SESSION_NOT_APPROVED')
    return { connection: 'unauthorized', code: error.message }
  // fetch rejects with a TypeError when the network is down or the request never left.
  if (error instanceof TypeError) return { connection: 'offline', code: 'SYNC_OFFLINE' }
  return undefined
}

/** What the keyring says each author key is: a machine (with its relay device id) or a session. */
export function authorsFromKeyring(
  keyring: Readonly<{
    entries: readonly Readonly<{
      senderKeyId: string
      kind: 'device' | 'session'
      deviceId?: string | undefined
    }>[]
  }>
): Record<string, SyncedAuthor> {
  return Object.fromEntries(
    keyring.entries.map((entry) => [
      entry.senderKeyId,
      {
        kind: entry.kind,
        ...(entry.deviceId === undefined ? {} : { deviceId: entry.deviceId }),
      },
    ])
  )
}

/** What the library cannot read from the log: who the author keys are, and which one is this. */
export type SyncedContext = Readonly<{
  authors(): Promise<Readonly<Record<string, SyncedAuthor>>>
  selfKeyId(): Promise<string>
}>

const TEXT_PREVIEW_BYTES = 256 * 1024
const TEXT_EXTENSIONS = new Set([
  'txt',
  'md',
  'markdown',
  'json',
  'csv',
  'log',
  'yaml',
  'yml',
  'toml',
])
// SVG is not previewed as an image: it can carry script, so it downloads like any other file.
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
const IMAGE_BY_EXTENSION: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
}

function splitPath(path: string): { name: string; folder?: string } {
  // A clean relative path is by far the common case; avoid split/filter/join arrays for it.
  const slash = path.lastIndexOf('/')
  if (slash === -1) return { name: path }
  if (slash > 0 && slash < path.length - 1 && path[0] !== '/' && !path.includes('//'))
    return { name: path.slice(slash + 1), folder: path.slice(0, slash) }
  const parts = path.split('/').filter((part) => part !== '')
  const name = parts.pop() ?? path
  return parts.length ? { name, folder: parts.join('/') } : { name }
}

/** The epoch milliseconds a version's displayed and ordered time comes from. */
function modifiedMs(version: SyncItemVersion): number {
  return version.mtimeMs ?? version.hlc.wallMs
}

function isoOf(version: SyncItemVersion): string {
  const ms = modifiedMs(version)
  return new Date(Number.isFinite(ms) ? ms : 0).toISOString()
}

/**
 * The numeric time `Date.parse(isoOf(version))` yields, computed once per version instead of on
 * every sort comparison. `new Date(ms)` TimeClips toward zero and non-finite values map to zero.
 */
function sortTimeOf(version: SyncItemVersion): number {
  const ms = modifiedMs(version)
  return Number.isFinite(ms) ? Math.trunc(ms) : 0
}

/** "Q3 plan.md" becomes "Q3 plan (conflict 2026-11-01).md", as the desktop folder names its copy. */
function conflictName(name: string, modifiedAt: string): string {
  const dot = name.lastIndexOf('.')
  const day = modifiedAt.slice(0, 10)
  return dot > 0
    ? `${name.slice(0, dot)} (conflict ${day})${name.slice(dot)}`
    : `${name} (conflict ${day})`
}

/** One folded item, its public view without the object reference, and its ordering time. */
type Projection = Readonly<{
  version: SyncItemVersion
  folded: FoldedItem
  item: SyncedItem
  at: number
}>

type ProjectionCache = Map<string, Projection>

type FoldedView = Readonly<{ folded: FoldedItem; at: number }>

function projectFolded(kind: SyncedKind, version: SyncItemVersion, conflict: boolean): FoldedView {
  const { name, folder } = splitPath(version.path)
  const modifiedAt = isoOf(version)
  const folded = Object.freeze({
    id: version.entryId,
    kind,
    name: conflict ? conflictName(name, modifiedAt) : name,
    ...(folder === undefined ? {} : { folder }),
    size: version.size,
    ...(version.contentType === undefined ? {} : { contentType: version.contentType }),
    modifiedAt,
    authorKeyId: version.authorKeyId,
    conflict,
    object: Object.freeze({
      objectId: version.objectId,
      dataKey: version.dataKey,
      plaintextSha256: version.plaintextSha256,
    }),
  })
  return { folded, at: sortTimeOf(version) }
}

function projectView(kind: SyncedKind, version: SyncItemVersion, conflict: boolean): Projection {
  const { folded, at } = projectFolded(kind, version, conflict)
  const { object: _object, ...item } = folded
  return { version, folded, item: Object.freeze(item), at }
}

/** Whether a cached projection still describes this version, field for field. */
function sameView(cached: SyncItemVersion, version: SyncItemVersion): boolean {
  if (
    cached.entryId !== version.entryId ||
    cached.path !== version.path ||
    cached.size !== version.size ||
    cached.contentType !== version.contentType ||
    cached.authorKeyId !== version.authorKeyId ||
    cached.objectId !== version.objectId ||
    cached.plaintextSha256 !== version.plaintextSha256 ||
    sortTimeOf(cached) !== sortTimeOf(version)
  )
    return false
  const left = cached.dataKey
  const right = version.dataKey
  if (left === right) return true
  if (!left || !right) return false
  return (
    left.ckv === right.ckv && left.nonce === right.nonce && left.ciphertext === right.ciphertext
  )
}

function projectionKey(kind: SyncedKind, conflict: boolean, version: SyncItemVersion): string {
  return `${kind}\u0000${conflict ? '1' : '0'}\u0000${version.entryId}`
}

function compareProjections(left: FoldedView, right: FoldedView): number {
  return (
    right.at - left.at ||
    left.folded.name.localeCompare(right.folded.name) ||
    left.folded.id.localeCompare(right.folded.id)
  )
}

function collectProjections(
  states: Iterable<SyncItemState>,
  previous?: ProjectionCache
): Readonly<{ projections: Projection[]; cache: ProjectionCache; unchanged: boolean }> {
  const cache: ProjectionCache = new Map()
  const projections: Projection[] = []
  let unchanged = previous !== undefined
  const add = (kind: SyncedKind, version: SyncItemVersion, conflict: boolean) => {
    const key = projectionKey(kind, conflict, version)
    const known = previous?.get(key)
    const duplicate = cache.has(key)
    if (known && !duplicate && sameView(known.version, version)) {
      cache.set(key, known)
      projections.push(known)
      return
    }
    const projection = projectView(kind, version, conflict)
    if (!duplicate) cache.set(key, projection)
    projections.push(projection)
    unchanged = false
  }
  for (const state of states) {
    if (state.current) add(state.namespace, state.current, false)
    for (const loser of state.conflicts) add(state.namespace, loser, true)
  }
  if (previous !== undefined && cache.size !== previous.size) unchanged = false
  return { projections, cache, unchanged }
}

/** Lists the folded items for a view: current versions and the losing versions beside them. */
export function syncedItemsOf(states: Iterable<SyncItemState>): FoldedItem[] {
  const views: FoldedView[] = []
  for (const state of states) {
    if (state.current) views.push(projectFolded(state.namespace, state.current, false))
    for (const loser of state.conflicts) views.push(projectFolded(state.namespace, loser, true))
  }
  views.sort(compareProjections)
  return views.map((view) => view.folded)
}

/** Raises each author key's newest write time (wall-clock ms) to what `entries` show. */
function noteLastWrites(latest: Map<string, number>, entries: Iterable<OpenedSyncEntry>) {
  for (const entry of entries) {
    const at = entry.hlc.wallMs
    if ((latest.get(entry.authorKeyId) ?? -1) < at) latest.set(entry.authorKeyId, at)
  }
}

function lastWriteTimes(latest: ReadonlyMap<string, number>): Record<string, string> {
  return Object.fromEntries(
    [...latest].map(([key, ms]) => [key, new Date(Number.isFinite(ms) ? ms : 0).toISOString()])
  )
}

/**
 * The fewest of `entries` that fold, now and with any entries read after them, to the same items:
 * each item's heads (writes no other write names as a parent) and, per head object, the newest
 * `rewrap`. A write some other write names never becomes a head again, so dropping it changes no
 * item's current version or conflicts; only `missingParents`, which no view reads, can differ. An
 * item whose writes name more than one namespace is kept whole, since its fold reads the first.
 * Order is kept: the result lists entries in the order given.
 */
export function compactSyncedEntries(entries: Iterable<OpenedSyncEntry>): OpenedSyncEntry[] {
  const all = [...entries]
  const byItem = new Map<string, OpenedSyncEntry[]>()
  for (const entry of all) {
    const list = byItem.get(entry.itemId)
    if (list) list.push(entry)
    else byItem.set(entry.itemId, [entry])
  }
  const kept = new Set<OpenedSyncEntry>()
  for (const list of byItem.values()) {
    const writes = list.filter((entry) => entry.kind !== 'rewrap')
    if (new Set(writes.map((entry) => entry.namespace)).size > 1) {
      for (const entry of list) kept.add(entry)
      continue
    }
    const named = new Set(writes.flatMap((entry) => entry.parents))
    const headObjects = new Set<string>()
    for (const entry of writes) {
      if (named.has(entry.entryId)) continue
      kept.add(entry)
      if (entry.kind === 'put') headObjects.add(entry.objectId)
    }
    // Only a head's object is ever opened, with its newest rewrap; the first seen wins a tie.
    const newest = new Map<string, OpenedSyncEntry & { kind: 'rewrap' }>()
    for (const entry of list) {
      if (entry.kind !== 'rewrap' || !headObjects.has(entry.objectId)) continue
      const known = newest.get(entry.objectId)
      if (!known || compareSyncHlc(entry.hlc, known.hlc) > 0) newest.set(entry.objectId, entry)
    }
    for (const entry of newest.values()) kept.add(entry)
  }
  return all.filter((entry) => kept.has(entry))
}

/** An opened entry with the log seq it was read at, as a checkpoint writer keeps it. */
export type SeqSyncEntry = OpenedSyncEntry & Readonly<{ seq: number }>

/**
 * The items of a checkpoint snapshot (sync-compaction design 2.2) from opened entries that each
 * carry their log seq: per item, the heads `compactSyncedEntries` keeps, each put's data key taken
 * from its object's newest rewrap and then passed through `reseal` (sealed again under the newest
 * content key version). Delete heads are kept while newer than `tombstonesSinceMs`; an item left
 * with only older deletes is absent, which reads as deleted. Only the rewraps of the
 * keyring's managers count, a former manager's only under a version placed before it stopped
 * managing (`syncManagerActCounts`), as in the protocol's fold. Items and heads come out in the
 * snapshot's canonical order.
 */
export async function syncSnapshotItems(
  entries: Iterable<SeqSyncEntry>,
  options: SyncAuthorities &
    Readonly<{
      tombstonesSinceMs: number
      reseal: (objectId: string, dataKey: ContentSeal) => Promise<ContentSeal>
    }>
): Promise<SyncSnapshot['items']> {
  const primary = [...entries].filter(
    (entry) =>
      entry.kind !== 'rewrap' ||
      syncManagerActCounts(
        options.keyring,
        entry.authorKeyId,
        [entry.dataKey.ckv],
        options.contentKeyRevision
      )
  )
  const byItem = new Map<string, SeqSyncEntry[]>()
  for (const entry of compactSyncedEntries(primary) as SeqSyncEntry[]) {
    const list = byItem.get(entry.itemId)
    if (list) list.push(entry)
    else byItem.set(entry.itemId, [entry])
  }
  const items: SyncSnapshot['items'][number][] = []
  for (const [itemId, list] of byItem) {
    const writes = list.filter((entry) => entry.kind !== 'rewrap')
    const namespace = writes[0]?.namespace
    if (namespace === undefined) continue
    const named = new Set(writes.flatMap((entry) => entry.parents))
    const heads = writes.filter(
      (entry) => !named.has(entry.entryId) && entry.namespace === namespace
    )
    if (
      heads.every((head) => head.kind === 'delete' && head.hlc.wallMs < options.tombstonesSinceMs)
    )
      continue
    const newest = new Map<string, Readonly<{ hlc: SeqSyncEntry['hlc']; dataKey: ContentSeal }>>()
    for (const entry of list) {
      if (entry.kind !== 'rewrap') continue
      const known = newest.get(entry.objectId)
      if (!known || compareSyncHlc(entry.hlc, known.hlc) > 0)
        newest.set(entry.objectId, { hlc: entry.hlc, dataKey: entry.dataKey })
    }
    const snapshotHeads: SyncSnapshotHead[] = []
    for (const head of heads.toSorted((left, right) => compareIds(left.entryId, right.entryId))) {
      const common = {
        seq: head.seq,
        entryId: head.entryId,
        authorKeyId: head.authorKeyId,
        hlc: head.hlc,
        parents: [...head.parents],
      }
      if (head.kind === 'delete') {
        snapshotHeads.push({ ...common, kind: 'delete' })
        continue
      }
      if (head.kind !== 'put') continue
      const dataKey = newest.get(head.objectId)?.dataKey ?? head.dataKey
      snapshotHeads.push({
        ...common,
        kind: 'put',
        path: head.path,
        objectId: head.objectId,
        dataKey: await options.reseal(head.objectId, dataKey),
        plaintextSha256: head.plaintextSha256,
        size: head.size,
        ...(head.contentType === undefined ? {} : { contentType: head.contentType }),
        ...(head.mtimeMs === undefined ? {} : { mtimeMs: head.mtimeMs }),
      })
    }
    items.push({ itemId, namespace, heads: snapshotHeads })
  }
  return items.toSorted((left, right) => compareIds(left.itemId, right.itemId))
}

const compareIds = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0)

/** Picks how a file opens from its type and name. Never trusts the type for anything riskier. */
export function previewKind(
  item: Pick<SyncedItem, 'name' | 'contentType'>
): 'text' | 'image' | 'download' {
  const type = item.contentType?.toLowerCase().split(';')[0]?.trim()
  const extension = extensionOf(item.name)
  if (type && IMAGE_TYPES.has(type)) return 'image'
  if (!type && IMAGE_BY_EXTENSION[extension]) return 'image'
  if (type?.startsWith('text/') && type !== 'text/html') return 'text'
  if (type === 'application/json') return 'text'
  if ((!type || type === 'application/octet-stream') && TEXT_EXTENSIONS.has(extension))
    return 'text'
  return 'download'
}

/**
 * A device's or session's library of synced items. It keeps every entry it has opened, so a
 * refresh reads only what is new, and folds them again: the log is the merge point and no device
 * has to be online for this one to read it.
 */
export function createSyncedLibrary(
  source: SyncedSource,
  context?: SyncedContext,
  options: Readonly<{ now?: () => Date }> = {}
) {
  const now = options.now ?? (() => new Date())
  const opened = new Map<string, OpenedSyncEntry>()
  // When each author last wrote, over every entry this library opened or was told of.
  const lastWrites = new Map<string, number>()
  // The items the last refresh listed, with what opens each. The view holds ids, never keys, and
  // what an item is (its name and type) is read here, not taken from the caller.
  let listed = new Map<string, FoldedItem>()
  // The last refresh's frozen projections and public list. Reusing them on an unchanged or
  // incrementally updated log avoids rebuilding, re-sorting and copying every unchanged item; the
  // cache is replaced by the current view's entries on each refresh, so it never grows past it.
  let projections: ProjectionCache = new Map()
  let displayedItems: readonly SyncedItem[] = Object.freeze([])
  const listedItem = (item: Pick<SyncedItem, 'id'>): FoldedItem => {
    const found = listed.get(item.id)
    if (!found) throw new Error('SYNCED_ITEM_UNKNOWN')
    return found
  }
  let cursor = 0
  let rejected = 0
  let waitingForKey = false
  let restored = false
  let lastKept: SyncedSnapshot | undefined
  let syncedAt: string | undefined
  const take = (
    pull: DeviceSyncPull & Readonly<{ lastWrite?: Readonly<Record<string, number>> }>
  ) => {
    // An adopted checkpoint replaces everything read up to it: what was opened becomes its heads,
    // and each author's last write is what the surviving heads show (design Q8). A deleted copy
    // leaves nothing of it.
    if (pull.base || pull.erased) {
      opened.clear()
      lastWrites.clear()
      rejected = 0
      for (const head of pull.base?.heads ?? []) opened.set(head.entryId, head)
      noteLastWrites(lastWrites, pull.base?.heads ?? [])
    }
    for (const entry of pull.entries) opened.set(entry.entryId, entry)
    noteLastWrites(lastWrites, pull.entries)
    for (const [key, at] of Object.entries(pull.lastWrite ?? {}))
      if ((lastWrites.get(key) ?? -1) < at) lastWrites.set(key, at)
    cursor = pull.cursor
    rejected += pull.rejected.length
    waitingForKey = pull.waitingForKey
  }
  return {
    /**
     * Reads the log after what this library already holds and returns the items now in it. On the
     * first refresh it starts from what the device kept. A failed read still throws, as callers
     * expect; when the failure is a connection state, `kept()` then lists what this library holds
     * (kept from earlier runs or read earlier in this one), marked with that state.
     */
    async refresh(): Promise<SyncedSnapshot> {
      if (!restored && source.restore) {
        restored = true
        // A kept index that no longer opens is set aside: the log is read from the start instead.
        const kept = await source.restore().catch(() => undefined)
        if (kept) {
          take(kept)
          syncedAt = kept.syncedAt
        }
      }
      let failure: unknown
      let connection: SyncedConnection = 'live'
      let connectionCode: string | undefined
      try {
        const pulled = await source.pull(cursor)
        take(pulled)
        // One clock for the time shown now and the time kept for the next run.
        syncedAt = pulled.syncedAt ?? now().toISOString()
      } catch (error) {
        const state = syncedConnectionOf(error)
        // A rolled-back or tampered log is never a connection state, and keeps nothing to show.
        if (!state) {
          lastKept = undefined
          throw error
        }
        failure = error
        connection = state.connection
        connectionCode = state.code
      }
      // These are views of the log's state, not part of reading it: a failure leaves them out
      // and never hides the items.
      const live = connection === 'live'
      const [authors, selfKeyId, usage, pending] = await Promise.all([
        context?.authors().catch(() => ({})) ?? {},
        context?.selfKeyId().catch(() => undefined),
        live ? source.usage?.().catch(() => undefined) : undefined,
        source.pending?.().catch(() => undefined),
      ])
      const collected = collectProjections(source.fold(opened.values()).values(), projections)
      projections = collected.cache
      if (!collected.unchanged) {
        collected.projections.sort(compareProjections)
        listed = new Map(
          collected.projections.map((projection) => [projection.folded.id, projection.folded])
        )
        displayedItems = Object.freeze(collected.projections.map((projection) => projection.item))
      }
      const snapshot: SyncedSnapshot = Object.freeze({
        items: displayedItems,
        waitingForKey,
        rejected,
        lastWrite: Object.freeze(lastWriteTimes(lastWrites)),
        authors: Object.freeze(authors),
        ...(selfKeyId === undefined ? {} : { selfKeyId }),
        ...(usage === undefined ? {} : { usage }),
        connection,
        ...(connectionCode === undefined ? {} : { connectionCode }),
        ...(syncedAt === undefined ? {} : { syncedAt }),
        ...(pending === undefined
          ? {}
          : {
              outbox: Object.freeze(syncOutboxCounts(pending)),
            }),
      })
      lastKept = snapshot
      if (failure !== undefined) throw failure
      return snapshot
    },

    /**
     * What this library holds, as of the last refresh, with its `connection` and `syncedAt`. After
     * a refresh failed offline or unauthorized, this lists the items kept from before; an
     * `unauthorized` view should usually not be shown (the key may be revoked).
     */
    kept: (): SyncedSnapshot | undefined => lastKept,

    /** The whole item as bytes, checked against the hash its entry recorded, for saving. */
    async download(item: Pick<SyncedItem, 'id'>): Promise<Uint8Array> {
      return source.getObject(listedItem(item).object)
    },

    /** Downloads and opens one item, checked against the hash its entry recorded. */
    async open(requested: Pick<SyncedItem, 'id'>): Promise<SyncedContent> {
      const item = listedItem(requested)
      const bytes = await source.getObject(item.object)
      const kind = previewKind(item)
      const contentType = item.contentType ?? 'application/octet-stream'
      if (kind === 'text' && bytes.byteLength <= TEXT_PREVIEW_BYTES)
        return { kind: 'text', text: new TextDecoder().decode(bytes), truncated: false }
      if (kind === 'text')
        return {
          kind: 'text',
          text: new TextDecoder().decode(bytes.subarray(0, TEXT_PREVIEW_BYTES)),
          truncated: true,
        }
      if (kind === 'image')
        return {
          kind: 'image',
          bytes,
          contentType: IMAGE_TYPES.has(contentType)
            ? contentType
            : (IMAGE_BY_EXTENSION[extensionOf(item.name)] ?? contentType),
        }
      return { kind: 'download', bytes, contentType }
    },
  }
}

/** `kept` is optional so a library served over a bridge (the desktop shell's) need not keep one. */
export type SyncedLibrary = Omit<ReturnType<typeof createSyncedLibrary>, 'kept'> &
  Partial<Pick<ReturnType<typeof createSyncedLibrary>, 'kept'>>

/** The part of a device's sync client a kept source reads and writes through. */
export type IndexedSyncClient = SyncedSource &
  Readonly<{
    openStored(stored: DeviceSyncPull['sealed']): Promise<DeviceSyncPull>
    clock(): import('@adea-ai/runtime-gateway-protocol/device-sync').SyncHlc | undefined
    /** Opens a checkpoint the index kept; needed once the index holds one. */
    openBase?(
      input: Readonly<{
        checkpoint: DeviceSyncBase['checkpoint']
        parts: readonly Uint8Array[]
        floorSeq: number
        cursor: number
      }>
    ): Promise<DeviceSyncBase>
    /** Tells Adea the index durably holds the log through a seq; best effort, never throws. */
    ack?(appliedSeq: number): Promise<boolean>
  }>

/**
 * A source that keeps what it reads in the device's index (sealed entries only) and starts from it
 * on the next run: items show while Adea is unreachable, a reload reads only what is new, and the
 * kept cursor stays the rollback floor across reloads, so a log served shorter than one this
 * device already read is refused even right after a restart.
 *
 * When a pull adopted a checkpoint (Adea compacted the log), the index is rebased onto it in one
 * step: the checkpoint and its sealed snapshot replace every kept entry below it. When the copy was
 * deleted, everything kept of it is dropped the same way. With
 * `acknowledge`, a store that keeps the cursor durably (IndexedDB, not memory) tells Adea how far
 * it holds the log after each save that moved it, so pruning never strands this reader.
 */
export function createIndexedSyncedSource(
  input: Readonly<{
    sync: IndexedSyncClient
    log: DeviceSyncLogStore
    now?: () => Date
    acknowledge?: boolean
  }>
): SyncedSource {
  const now = input.now ?? (() => new Date())
  const { sync, log } = input

  /** Opens the checkpoint the index kept, as a fresh pull would (offline: no floor known). */
  async function keptBase(base: DeviceSyncLogBase): Promise<DeviceSyncBase> {
    if (!sync.openBase) throw new Error('SYNC_INDEX_UNAVAILABLE')
    return sync.openBase({ checkpoint: base.checkpoint, parts: base.parts, floorSeq: 0, cursor: 0 })
  }

  /** Keeps what a pull read (rebasing onto a checkpoint it adopted), then acknowledges it. */
  async function keep(pulled: DeviceSyncPull, syncedAt: string) {
    const update = {
      cursor: pulled.cursor,
      entries: pulled.sealed,
      syncedAt,
      ...(sync.clock() ? { hlc: sync.clock()! } : {}),
    }
    const before = await log.cursor().catch(() => 0)
    if (pulled.base || pulled.erased)
      await log.rebase({
        ...update,
        ...(pulled.base
          ? { base: { checkpoint: pulled.base.checkpoint, parts: pulled.base.parts } }
          : {}),
      })
    else await log.append(update)
    // Only after the cursor is on disk, and only when it moved.
    if (input.acknowledge && pulled.cursor > before) await sync.ack?.(pulled.cursor)
  }

  return {
    fold: (entries) => sync.fold(entries),
    getObject: (ref) => sync.getObject(ref),
    ...(sync.usage ? { usage: () => sync.usage!() } : {}),
    ...(sync.pending ? { pending: () => sync.pending!() } : {}),
    async restore() {
      const kept = await log.read()
      const base = kept.base ? await keptBase(kept.base) : undefined
      const opened = await sync.openStored(kept.entries)
      const from = base?.throughSeq ?? 0
      // The kept cursor is the floor even when the last kept entries were read but not stored.
      const cursor = opened.waitingForKey
        ? Math.max(opened.cursor, from)
        : Math.max(opened.cursor, kept.cursor, from)
      return {
        ...opened,
        cursor,
        ...(base ? { base } : {}),
        ...(kept.syncedAt ? { syncedAt: kept.syncedAt } : {}),
      }
    },
    async pull(afterSeq) {
      // Never read below what the index already holds: a reader that starts at 0 still gets the
      // rollback check against the kept head.
      const floor = await log.cursor().catch(() => 0)
      if (afterSeq < floor) {
        const kept = await log.read()
        // Another reader of this index already saw that the copy was deleted.
        const erased = syncCopyDeleted(afterSeq, floor) ? { erased: true as const } : {}
        // Below a kept checkpoint, the checkpoint is where the older part starts.
        const base =
          kept.base && afterSeq < kept.base.checkpoint.throughSeq
            ? await keptBase(kept.base)
            : undefined
        const older = await sync.openStored(
          base ? kept.entries : kept.entries.filter((entry) => entry.seq > afterSeq)
        )
        // Still missing a key the kept part needs: nothing after that entry may apply yet.
        if (older.waitingForKey)
          return {
            ...older,
            cursor: Math.max(older.cursor, base?.throughSeq ?? 0),
            ...(base ? { base } : {}),
            ...erased,
          }
        const fresh = await sync.pull(floor)
        const syncedAt = now().toISOString()
        await keep(fresh, syncedAt)
        // Adea compacted past the index too: the checkpoint it adopted replaces all of it.
        if (fresh.base || fresh.erased) return { ...fresh, syncedAt }
        return {
          entries: [...older.entries, ...fresh.entries],
          rejected: [...older.rejected, ...fresh.rejected],
          cursor: fresh.cursor,
          waitingForKey: fresh.waitingForKey,
          sealed: [...older.sealed, ...fresh.sealed],
          ...(base ? { base } : {}),
          ...erased,
          syncedAt,
        }
      }
      const pulled = await sync.pull(afterSeq)
      const syncedAt = now().toISOString()
      await keep(pulled, syncedAt)
      return { ...pulled, syncedAt }
    },
  }
}
