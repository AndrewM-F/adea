import type {
  SyncItemState,
  SyncItemVersion,
  SyncNamespace,
} from '@adea-ai/runtime-gateway-protocol/device-sync'

import type { DeviceSyncObjectRef, DeviceSyncPull, OpenedSyncEntry } from './device-sync.js'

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
}>

export type SyncedAuthor = Readonly<{ kind: 'device' | 'session'; deviceId?: string }>

export type SyncedContent =
  | Readonly<{ kind: 'text'; text: string; truncated: boolean }>
  | Readonly<{ kind: 'image'; bytes: Uint8Array; contentType: string }>
  | Readonly<{ kind: 'download'; bytes: Uint8Array; contentType: string }>

/** The part of a device's sync client the library reads through. */
export type SyncedSource = Readonly<{
  pull(afterSeq: number): Promise<DeviceSyncPull>
  fold(entries: Iterable<OpenedSyncEntry>): Map<string, SyncItemState>
  getObject(ref: DeviceSyncObjectRef): Promise<Uint8Array>
  usage?(): Promise<Readonly<{ usedBytes: number; quotaBytes: number }>>
}>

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
  const parts = path.split('/').filter((part) => part !== '')
  const name = parts.pop() ?? path
  return parts.length ? { name, folder: parts.join('/') } : { name }
}

function isoOf(version: SyncItemVersion): string {
  const ms = version.mtimeMs ?? version.hlc.wallMs
  return new Date(Number.isFinite(ms) ? ms : 0).toISOString()
}

/** "Q3 plan.md" becomes "Q3 plan (conflict 2026-11-01).md", as the desktop folder names its copy. */
function conflictName(name: string, modifiedAt: string): string {
  const dot = name.lastIndexOf('.')
  const day = modifiedAt.slice(0, 10)
  return dot > 0
    ? `${name.slice(0, dot)} (conflict ${day})${name.slice(dot)}`
    : `${name} (conflict ${day})`
}

function viewOf(
  kind: SyncedKind,
  version: SyncItemVersion,
  state: Readonly<{ conflict: boolean }>
): FoldedItem {
  const { name, folder } = splitPath(version.path)
  const modifiedAt = isoOf(version)
  return Object.freeze({
    id: version.entryId,
    kind,
    name: state.conflict ? conflictName(name, modifiedAt) : name,
    ...(folder === undefined ? {} : { folder }),
    size: version.size,
    ...(version.contentType === undefined ? {} : { contentType: version.contentType }),
    modifiedAt,
    authorKeyId: version.authorKeyId,
    conflict: state.conflict,
    object: Object.freeze({
      objectId: version.objectId,
      dataKey: version.dataKey,
      plaintextSha256: version.plaintextSha256,
    }),
  })
}

/** Lists the folded items for a view: current versions and the losing versions beside them. */
export function syncedItemsOf(states: Iterable<SyncItemState>): FoldedItem[] {
  const items: FoldedItem[] = []
  for (const state of states) {
    if (state.current) items.push(viewOf(state.namespace, state.current, { conflict: false }))
    for (const loser of state.conflicts)
      items.push(viewOf(state.namespace, loser, { conflict: true }))
  }
  return items.toSorted(
    (left, right) =>
      Date.parse(right.modifiedAt) - Date.parse(left.modifiedAt) ||
      left.name.localeCompare(right.name) ||
      left.id.localeCompare(right.id)
  )
}

/** The newest time each author key wrote to the log. */
export function lastWriteByAuthor(entries: Iterable<OpenedSyncEntry>): Record<string, string> {
  const latest = new Map<string, number>()
  for (const entry of entries) {
    const at = entry.hlc.wallMs
    if ((latest.get(entry.authorKeyId) ?? -1) < at) latest.set(entry.authorKeyId, at)
  }
  return Object.fromEntries(
    [...latest].map(([key, ms]) => [key, new Date(Number.isFinite(ms) ? ms : 0).toISOString()])
  )
}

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
export function createSyncedLibrary(source: SyncedSource, context?: SyncedContext) {
  const opened = new Map<string, OpenedSyncEntry>()
  // The items the last refresh listed, with what opens each. The view holds ids, never keys, and
  // what an item is (its name and type) is read here, not taken from the caller.
  let listed = new Map<string, FoldedItem>()
  const listedItem = (item: Pick<SyncedItem, 'id'>): FoldedItem => {
    const found = listed.get(item.id)
    if (!found) throw new Error('SYNCED_ITEM_UNKNOWN')
    return found
  }
  let cursor = 0
  let rejected = 0
  let waitingForKey = false
  return {
    /** Reads the log after what this library already holds and returns the items now in it. */
    async refresh(): Promise<SyncedSnapshot> {
      const pull = await source.pull(cursor)
      for (const entry of pull.entries) opened.set(entry.entryId, entry)
      cursor = pull.cursor
      rejected += pull.rejected.length
      waitingForKey = pull.waitingForKey
      // These are views of the log's state, not part of reading it: a failure leaves them out
      // and never hides the items.
      const [authors, selfKeyId, usage] = await Promise.all([
        context?.authors().catch(() => ({})) ?? {},
        context?.selfKeyId().catch(() => undefined),
        source.usage?.().catch(() => undefined),
      ])
      const folded = syncedItemsOf(source.fold(opened.values()).values())
      listed = new Map(folded.map((item) => [item.id, item]))
      return Object.freeze({
        items: Object.freeze(folded.map(({ object: _object, ...item }) => Object.freeze(item))),
        waitingForKey,
        rejected,
        lastWrite: Object.freeze(lastWriteByAuthor(opened.values())),
        authors: Object.freeze(authors),
        ...(selfKeyId === undefined ? {} : { selfKeyId }),
        ...(usage === undefined ? {} : { usage }),
      })
    },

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

export type SyncedLibrary = ReturnType<typeof createSyncedLibrary>
