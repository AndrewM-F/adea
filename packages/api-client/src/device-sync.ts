import {
  importContentKey,
  unwrapContentKeyBytes,
  type ContentKey,
  type ContentSeal,
} from '@adea-ai/runtime-gateway-protocol/content-key'
import {
  isKeyringManager,
  keyringAuthorities,
  keyringAuthorityUntil,
  sha256,
  type AuthorizedSenderKeyring,
  type RelaySigningKeyPair,
} from '@adea-ai/runtime-gateway-protocol/device-relay'
import {
  assertSyncCheckpoint,
  assertSyncLogAdvances,
  assertSyncLogContiguous,
  DeviceSyncError,
  foldSyncItems,
  generateSyncDataKey,
  MAX_SYNC_BATCH,
  MAX_SYNC_LOG_PAGE,
  MAX_SYNC_OBJECT_BYTES,
  newSyncEntryId,
  newSyncObjectId,
  nextSyncHlc,
  observeSyncHlc,
  openSyncBlob,
  openSyncDataKey,
  openSyncEntry,
  openSyncLogEntry,
  parseSyncSnapshot,
  sealSyncBlob,
  sealSyncDataKey,
  sealSyncEntry,
  sealedBlobLength,
  signSyncRequest,
  splitSyncSnapshot,
  SyncAckResponseSchema,
  SyncAppendResponseSchema,
  SyncCheckpointRegisterResponseSchema,
  SyncCheckpointResponseSchema,
  SyncCommitResponseSchema,
  SyncDownloadResponseSchema,
  SyncEraseResponseSchema,
  SyncLogPageSchema,
  SyncReleaseResponseSchema,
  SyncUploadResponseSchema,
  SyncUsageSchema,
  SYNC_LOG_GENERATION,
  SYNC_REQUEST_HEADER,
  syncAuthor,
  type SignedSyncEntry,
  type StoredSyncEntry,
  type SyncCheckpointEntry,
  type SyncContentKeyRevision,
  type SyncEntry,
  type SyncHlc,
  type SyncItemState,
  type SyncLogEntry,
  type SyncNamespace,
  type SyncRegisteredCheckpoint,
} from '@adea-ai/runtime-gateway-protocol/device-sync'

import {
  createMemorySyncIndex,
  type DeviceSyncOutboxStore,
  type QueuedSyncWrite,
} from './device-sync-store.js'

export type {
  DeviceSyncIndex,
  DeviceSyncLogSnapshot,
  DeviceSyncLogStore,
  DeviceSyncOutboxStore,
  QueuedSyncWrite,
  QueuedSyncWriteStage,
} from './device-sync-store.js'

/** One log entry this device verified and opened, with the key that signed it. */
export type OpenedSyncEntry = Awaited<ReturnType<typeof openSyncEntry>>

export type DeviceSyncAction =
  | 'uploads'
  | 'commits'
  | 'downloads'
  | 'releases'
  | 'append'
  | 'log'
  | 'usage'
  | 'checkpoint'
  | 'register'
  | 'ack'
  | 'erase'

/**
 * Why Adea or the object store refused a sync call. `code` is the server's (`SYNC_*`,
 * `SYNC_KEYRING_UNAVAILABLE`, `SYNC_AUTHOR_MISMATCH`), or `SYNC_UNAVAILABLE` when it gave none.
 * Data that fails to verify or open throws the protocol's `DeviceSyncError` instead.
 */
export class DeviceSyncRequestError extends Error {
  constructor(
    readonly code: string,
    readonly status: number
  ) {
    super(code)
    this.name = 'DeviceSyncRequestError'
  }
}

/**
 * Adea pruned the log below the cursor a read asked from (`SYNC_LOG_COMPACTED`, sync-compaction
 * design 2.5): the read never returns a partial page, and the device bootstraps from the latest
 * registered checkpoint instead. `pull` does that itself; this reaches a caller only when no
 * checkpoint could be adopted after a few tries.
 */
export class DeviceSyncCompactedError extends DeviceSyncRequestError {
  constructor(readonly afterSeq: number) {
    super('SYNC_LOG_COMPACTED', 409)
    this.name = 'DeviceSyncCompactedError'
  }
}

/**
 * A primary-signed checkpoint this device verified and opened: every live head of the log through
 * `throughSeq`, from the sealed snapshot. A reader adopting it replaces what it folded from the log
 * up to there with `heads`, then folds the tail after `throughSeq` on top.
 */
export type DeviceSyncBase = Readonly<{
  /** The checkpoint entry as Adea stored and registered it (sealed), for a device's index. */
  checkpoint: SyncRegisteredCheckpoint
  /** The snapshot's parts as sealed blobs, in order, for a device's index. */
  parts: readonly Uint8Array[]
  throughSeq: number
  /** The live heads (puts and deletes) the snapshot holds, opened, each with its author. */
  heads: readonly OpenedSyncEntry[]
  /** The log seq of each head, by entry id. */
  headSeqs: Readonly<Record<string, number>>
}>

/** One sealed object of a checkpoint snapshot, as the checkpoint entry names it. */
export type DeviceSyncSnapshotPart = SyncCheckpointEntry['snapshot']['parts'][number]

/** What a checkpoint entry says besides what the client fills in (version, kind, clock). */
export type DeviceSyncCheckpointFields = Omit<
  SyncCheckpointEntry,
  'entryVersion' | 'kind' | 'namespace' | 'hlc'
>

/** Which copy a seq belongs to: deleting a workspace's copy moves its log to the next generation. */
export const syncLogGeneration = (seq: number): number => Math.floor(seq / SYNC_LOG_GENERATION)

/** Whether the copy a device read up to `cursor` was deleted, going by where the log is now. */
export const syncCopyDeleted = (cursor: number, seq: number): boolean =>
  cursor > 0 && syncLogGeneration(seq) > syncLogGeneration(cursor)

/** How long acknowledgements pause after Adea answers that it cannot take them. */
export const SYNC_ACK_PAUSE_MS = 15 * 60_000

/** An entry the log served that this device refused to apply, and why. */
export type RejectedSyncEntry = Readonly<{
  seq: number
  entryId: string
  code: string
}>

export type DeviceSyncPull = Readonly<{
  /** Verified and opened entries in log order. */
  entries: readonly OpenedSyncEntry[]
  /** Entries that failed to verify or open; they are skipped, never applied. A missing
   * content key is not a rejection: the pull stops there (`waitingForKey`). */
  rejected: readonly RejectedSyncEntry[]
  /** The highest `seq` read; pass it to the next pull and keep it as the rollback floor. */
  cursor: number
  /** True when the pull stopped at an entry sealed under a content key this device lacks. */
  waitingForKey: boolean
  /** Every entry read up to `cursor` exactly as Adea served it (sealed), for a device's index. */
  sealed: readonly StoredSyncEntry[]
  /**
   * Set when the log was pruned below the cursor asked from and this pull adopted the latest
   * checkpoint instead: what was folded before is replaced by `base.heads`, and `entries`,
   * `rejected` and `sealed` are the tail after `base.throughSeq` only.
   */
  base?: DeviceSyncBase
  /**
   * Set when the copy this device had read was deleted from Adea: nothing folded before counts any
   * more, and the rest of the answer is what was written since, as a new device reads it.
   */
  erased?: true
}>

/** What a device's index shows of a write it has not delivered: never a path or a byte. */
export type PendingSyncWrite = Readonly<{
  entryId: string
  kind: 'put' | 'delete'
  namespace: SyncNamespace
  itemId: string
  queuedAt: string
  attempts: number
  lastCode?: string
  refused?: string
  /** A refused write queued again as this new entry, not landed yet. */
  replayedAs?: string
  /** That new entry, once Adea appended it at `landedSeq`. */
  landedAs?: string
  landedSeq?: number
}>

export type DeviceSyncFlush = Readonly<{
  /** Writes appended by this flush, in queue order. */
  delivered: readonly Readonly<{ entryId: string; seq: number; objectId?: string }>[]
  /**
   * Writes Adea refused for good during this flush. They stay listed until the person has seen
   * them (`discard`) or the same change lands again as a new write.
   */
  refused: readonly Readonly<{ entryId: string; code: string }>[]
  /** Writes still waiting, refused ones included. */
  pending: number
}>

/** Originals without a queued replay remain unsettled, including interrupted replay saves. */
function unsettledSyncWrites<T extends PendingSyncWrite>(writes: readonly T[]): readonly T[] {
  const ids = new Set(writes.map((write) => write.entryId))
  return writes.filter(
    (write) => !write.landedAs && !(write.replayedAs && ids.has(write.replayedAs))
  )
}

/** Counts each unlanded change once, including a replay that stopped before it was queued. */
export function syncOutboxCounts(writes: readonly PendingSyncWrite[]): Readonly<{
  pending: number
  refused: number
}> {
  const visible = unsettledSyncWrites(writes)
  return {
    pending: visible.filter((write) => !write.refused).length,
    refused: visible.filter((write) => write.refused).length,
  }
}

export type DeviceSyncPutResult = Readonly<{
  entryId: string
  seq: number
  objectId: string
  hlc: SyncHlc
}>

export type PutOptions = Readonly<{
  path: string
  parents?: readonly string[]
  contentType?: string
  mtimeMs?: number
}>

/** What `getObject` needs from a put entry or a folded item version. */
export type DeviceSyncObjectRef = Readonly<{
  objectId: string
  dataKey: ContentSeal
  /** When given, the opened bytes must hash to it. */
  plaintextSha256?: string
}>

export type DeviceSyncOptions = Readonly<{
  /** Adea's API fetch. Presigned object URLs are fetched with it too, without `authHeaders`. */
  fetch?: typeof fetch
  /** Adea's API base; the default `/api` is the web app's own origin. */
  baseUrl?: string
  /** The sign-in headers for Adea API calls; never sent to the object store. */
  authHeaders?: () => HeadersInit | Promise<HeadersInit>
  /** The Adea workspace (UUID), which names the route. */
  workspaceId: string
  /** The Control Plane workspace (`wsp_…`), which every seal, signature and keyring binds to. */
  controlPlaneWorkspaceId: string
  /** This device's or session's relay signing key, an entry of the workspace keyring. */
  signingKey: () => RelaySigningKeyPair | Promise<RelaySigningKeyPair>
  /** The workspace keyring, already verified against the pinned primary device. */
  keyring: () => AuthorizedSenderKeyring | Promise<AuthorizedSenderKeyring>
  /**
   * The content key versions wrapped to this device or session, newest first, each with the
   * revision by which it existed where its wrap tells (`unwrapSyncContentKeys`): a former
   * manager's rewrap or checkpoint counts only under versions placed before it stopped managing.
   */
  contentKeys: () => Promise<readonly SyncContentKey[]>
  /**
   * Versions this device kept locally from earlier reads of its wraps. Used only to open (its own
   * queue, its index, the log) when `contentKeys` cannot be read; never to seal a write.
   */
  keptContentKeys?: () => Promise<readonly SyncContentKey[]>
  now?: () => Date
  /** The last clock reading this device persisted, so writes order after everything it saw. */
  hlc?: SyncHlc
  /**
   * Where writes wait until Adea has appended them, so a retry (after a lost answer, going
   * offline or a restart) resends the same sealed entry and lands once. In memory by default.
   */
  outbox?: DeviceSyncOutboxStore
}>

/**
 * Only a manager device of the keyring rewraps or checkpoints (recovery design G4): another key's
 * rewrap could seal a different data key for someone else's object and make it unreadable. The
 * protocol's fold drops such a rewrap (`foldSyncItems(entries, { keyring, contentKeyRevision })`);
 * this client refuses it one step earlier, when it is opened, so the views that keep opened entries
 * without folding them (an index's compaction, the coordinator's rewrap view, the desktop library's
 * kept state) never hold one either. A device taken off the managers but not revoked keeps the
 * rewraps and checkpoints it wrote while it managed, but only those under content key versions this
 * reader knows existed before it stopped (`syncManagerActCounts`); a revoked one's stop counting.
 */
const notPrimary = () => new DeviceSyncError('SYNC_AUTHOR_NOT_PRIMARY')

/**
 * The keys whose rewraps a fold under this keyring may count: its current managers and the former
 * ones still live (`keyringAuthorities`), or a version 1 keyring's primary. A former manager's
 * acts count only within its terms (`syncManagerActCounts`); this list is for keying state that
 * depends on who the authorities are, not for deciding whether one act counts.
 */
export function authorityKeyIds(keyring: AuthorizedSenderKeyring): readonly string[] {
  return keyring.keyringVersion === 1
    ? [keyring.primarySigningKeyId]
    : keyringAuthorities(keyring).map((authority) => authority.signingKeyId)
}

/**
 * Whether a manager act in the sync log (a rewrap, or a checkpoint) that `authorKeyId` signed and
 * that seals data keys under the content key versions `ckvs` counts for this verified keyring: the
 * protocol's rule in `foldSyncItems` and `assertSyncCheckpoint`. A current manager's always counts
 * (for a version 1 keyring, its primary's). Sync entries carry no keyring revision, so a former
 * manager's (taken off the managers, not revoked) counts only when every version in `ckvs` existed
 * before it stopped managing, by `contentKeyRevision`; without it, or for a version the reader
 * cannot place, it does not. Any other key's never counts.
 */
export function syncManagerActCounts(
  keyring: AuthorizedSenderKeyring,
  authorKeyId: string,
  ckvs: readonly number[],
  contentKeyRevision?: SyncContentKeyRevision
): boolean {
  if (keyring.keyringVersion === 1) return keyring.primarySigningKeyId === authorKeyId
  const authority = keyringAuthorities(keyring).find((item) => item.signingKeyId === authorKeyId)
  if (authority === undefined) return false
  const until = keyringAuthorityUntil(authority)
  if (until === undefined) return true
  if (contentKeyRevision === undefined) return false
  return ckvs.every((ckv) => {
    const existed = contentKeyRevision(ckv)
    return existed !== undefined && existed < until
  })
}

/**
 * What a fold, a checkpoint check or a snapshot needs to tell which manager acts count: the
 * verified keyring and, for each content key version, the keyring revision by which the reader
 * knows it existed (`SyncContentKey.existedAtRevision`).
 */
export type SyncAuthorities = Readonly<{
  keyring: AuthorizedSenderKeyring
  contentKeyRevision: SyncContentKeyRevision
}>

/**
 * A content key version with the keyring revision by which its reader knows it existed: the
 * `createdInRevision` of the wrap that gave it, else that wrap's `keyringRevision`. Absent for a
 * version no wrap placed (a genesis device's derived versions), which a former manager's sync act
 * can then not use.
 */
export type SyncContentKey = ContentKey & Readonly<{ existedAtRevision?: number }>

/**
 * Opens the content key wraps addressed to this reader, one version each, newest first, each with
 * the revision by which it existed (`SyncContentKey`). Where several wraps give one version, a
 * current manager's is taken over a former manager's (a signer with `terms`, from
 * `contentKeyWrapSigners`), since the revision a wrap names is its signer's own claim; among equals
 * the earliest revision. A wrap that does not open (not a manager's word for this reader, or a
 * former manager's from outside its terms) is skipped; `verified` lists the ones that opened.
 */
export async function unwrapSyncContentKeys(
  wraps: readonly unknown[],
  input: Omit<Parameters<typeof unwrapContentKeyBytes>[0], 'wrap'>
): Promise<{ keys: SyncContentKey[]; verified: unknown[] }> {
  const best = new Map<number, { raw: Uint8Array; current: boolean; revision: number }>()
  const verified: unknown[] = []
  try {
    for (const wrap of wraps) {
      let opened: Awaited<ReturnType<typeof unwrapContentKeyBytes>>
      try {
        opened = await unwrapContentKeyBytes({ ...input, wrap })
      } catch {
        // Not a manager's word for this reader; never a key to seal or open with.
        continue
      }
      verified.push(wrap)
      const signer = input.signers?.find((candidate) => candidate.keyId === opened.signerKeyId)
      const candidate = {
        raw: opened.raw,
        current: signer?.terms === undefined,
        revision: opened.createdInRevision ?? opened.keyringRevision,
      }
      const known = best.get(opened.ckv)
      if (
        known &&
        (known.current !== candidate.current ? known.current : known.revision <= candidate.revision)
      ) {
        candidate.raw.fill(0)
        continue
      }
      known?.raw.fill(0)
      best.set(opened.ckv, candidate)
    }
    const keys: SyncContentKey[] = []
    for (const [ckv, { raw, revision }] of best)
      keys.push({ ...(await importContentKey(ckv, raw)), existedAtRevision: revision })
    return { keys: keys.toSorted((left, right) => right.ckv - left.ckv), verified }
  } finally {
    for (const { raw } of best.values()) raw.fill(0)
  }
}

const codeOf = (error: unknown) =>
  error instanceof DeviceSyncRequestError || error instanceof DeviceSyncError
    ? error.code
    : undefined

/** Codes that refuse one write for good; it is kept and later writes go on. */
const REFUSED_CODES = new Set([
  'SYNC_AUTHOR_REVOKED',
  'SYNC_AUTHOR_MISMATCH',
  'SYNC_ENTRY_INVALID',
  'SYNC_ENTRY_TOO_LARGE',
  'SYNC_BLOB_TOO_LARGE',
  'SYNC_BLOB_INVALID',
  'SYNC_DECRYPTION_FAILED',
  'SYNC_ENTRY_CONFLICT',
  'SYNC_REQUEST_INVALID',
])

/** How a failed delivery leaves a queued write: refused for good, or kept for the next flush. */
export function syncDeliveryOutcome(error: unknown): Readonly<{ refused: boolean; code: string }> {
  const code =
    error instanceof DeviceSyncRequestError || error instanceof DeviceSyncError
      ? error.code
      : 'SYNC_OFFLINE'
  return { refused: REFUSED_CODES.has(code), code }
}

/** The revision each version existed at, for the versions a wrap placed. */
function revisionsOf(list: readonly SyncContentKey[]): Map<number, number> {
  return new Map(
    list.flatMap((key) =>
      key.existedAtRevision === undefined ? [] : [[key.ckv, key.existedAtRevision] as const]
    )
  )
}

/**
 * This device's or session's end of encrypted device sync (adea-ai/adea#1865). Objects are sealed
 * under a fresh data key before they leave the device and go straight to the object store; the
 * data key travels sealed under the workspace content key inside a signed log entry. Adea and the
 * Control Plane see opaque ids, padded sizes and author key ids, never a path or a byte of content.
 */
export function createDeviceSync(options: DeviceSyncOptions) {
  const doFetch = options.fetch ?? globalThis.fetch.bind(globalThis)
  const now = options.now ?? (() => new Date())
  const base = (options.baseUrl ?? '/api').replace(/\/$/, '')
  const route = `${base}/v1/workspaces/${encodeURIComponent(options.workspaceId)}/sync`
  const binding = (objectId: string) => ({
    workspaceId: options.controlPlaneWorkspaceId,
    objectId,
  })
  let hlc = options.hlc

  let keys: Promise<readonly ContentKey[]> | undefined
  // The newest version the last successful read of the wraps gave this device, if any read did.
  let readNewest: number | undefined
  // The revision by which each version existed, from the last read of the wraps and of the kept
  // ones: what a former manager's rewrap or checkpoint is bounded by (`syncManagerActCounts`).
  let readRevisions = new Map<number, number>()
  let keptRevisions = new Map<number, number>()
  const contentKeyRevision: SyncContentKeyRevision = (ckv) =>
    readRevisions.get(ckv) ?? keptRevisions.get(ckv)
  const load = (refresh = false) => {
    if (!keys || refresh)
      keys = options.contentKeys().then(
        (list) => {
          readNewest = list.reduce((newest, key) => Math.max(newest, key.ckv), 0)
          readRevisions = revisionsOf(list)
          return list
        },
        (error: unknown) => {
          keys = undefined
          throw error
        }
      )
    return keys
  }
  const keptKeys = async () => {
    if (!options.keptContentKeys) return []
    const list = await options.keptContentKeys().catch(() => [])
    keptRevisions = revisionsOf(list)
    return list
  }
  /** The keyring and version revisions a manager act is checked against, keys read if none were. */
  async function authorities(keyring: AuthorizedSenderKeyring): Promise<SyncAuthorities> {
    if (!keys) await load().catch(() => undefined)
    return { keyring, contentKeyRevision }
  }
  /** Opens only: a key to read with, from the wraps or from the ones this device kept. */
  async function contentKey(ckv?: number): Promise<ContentKey | undefined> {
    const find = (list: readonly ContentKey[]) =>
      ckv === undefined ? list[0] : list.find((candidate) => candidate.ckv === ckv)
    // A kept version past what the wraps say this device holds now is outside its grant (the
    // read is the grant until the primary's signed manifest ships): it never opens anything.
    const kept = async () =>
      ckv === undefined || (readNewest !== undefined && ckv > readNewest)
        ? undefined
        : find(await keptKeys())
    try {
      // A version newer than the ones held arrives with the next read of the wraps.
      return find(await load()) ?? find(await load(true)) ?? (await kept())
    } catch (error) {
      // A revoked device, or one offline, still opens what it already wrote and read.
      const held = await kept()
      if (held) return held
      throw error
    }
  }
  /** Writes re-read the keys first, so a write after a rotation seals under the new version. */
  async function newestKey(): Promise<ContentKey> {
    const key = (await load(true))[0]
    if (!key) throw new DeviceSyncError('SYNC_KEY_UNAVAILABLE')
    return key
  }
  // The newest content key version any entry this device read was sealed under.
  let newestSeen = 0
  const see = (stored: readonly { ckv: number }[]) => {
    for (const entry of stored) newestSeen = Math.max(newestSeen, entry.ckv)
  }
  /**
   * The key queued writes are re-sealed and delivered under, read fresh for this flush. Until the
   * primary's signed grant manifest ships, a device's key state counts as current when its wraps
   * were read just now and their newest version is at least every version the log showed it and
   * every version it kept: a kept version past the read means the read is stale or withheld.
   * Otherwise the queue holds (`SYNC_HOLD_FOR_KEYS`) rather than send under a stale key. Writes
   * seal only under the read's newest version, never under a kept one.
   */
  async function currentKey(): Promise<ContentKey> {
    let key: ContentKey | undefined
    try {
      key = await newestKey()
    } catch (error) {
      // Offline stays offline; any other failure to read the wraps holds the queue.
      if (error instanceof TypeError) throw error
    }
    const kept = (await keptKeys()).reduce((newest, held) => Math.max(newest, held.ckv), 0)
    if (!key || key.ckv < newestSeen || key.ckv < kept)
      throw new DeviceSyncRequestError('SYNC_HOLD_FOR_KEYS', 409)
    return key
  }

  async function call<T>(
    action: DeviceSyncAction,
    body: unknown,
    schema: { parse: (value: unknown) => T }
  ): Promise<T> {
    const url = `${route}/${action}`
    const bytes = new TextEncoder().encode(JSON.stringify(body))
    const signature = await signSyncRequest({
      key: await options.signingKey(),
      method: 'POST',
      // The worker checks the signature over the pathname it receives.
      path: /^https?:\/\//i.test(url) ? new URL(url).pathname : url,
      body: bytes,
      now: now(),
    })
    const headers = new Headers(await options.authHeaders?.())
    headers.set('content-type', 'application/json')
    headers.set(SYNC_REQUEST_HEADER, signature)
    const response = await doFetch(url, {
      method: 'POST',
      headers,
      body: bytes,
    })
    const answer: unknown = await response.json().catch(() => null)
    if (!response.ok) throw new DeviceSyncRequestError(errorCode(answer), response.status)
    try {
      return schema.parse(answer)
    } catch {
      throw new DeviceSyncRequestError('SYNC_RESPONSE_INVALID', response.status)
    }
  }

  async function storage(url: string, init: RequestInit): Promise<Response> {
    // A presigned URL carries its own authorization; no Adea credential goes to the store.
    const response = await doFetch(url, { ...init, credentials: 'omit' })
    if (!response.ok) throw new DeviceSyncRequestError('SYNC_STORAGE_FAILED', response.status)
    return response
  }

  const outbox = options.outbox ?? createMemorySyncIndex().outbox

  /** Appends one entry at once, outside the queue: for rewraps, which a retry may simply repeat. */
  async function append(entry: SyncEntry): Promise<number> {
    return appendSigned(await seal(entry, await newestKey()))
  }

  /** Appends one sealed entry as it is; Adea answers the same seq for a repeat of the same bytes. */
  async function appendSigned(signed: SignedSyncEntry): Promise<number> {
    const answer = await call('append', { entries: [signed] }, SyncAppendResponseSchema)
    const stored = answer.entries.find((candidate) => candidate.entryId === signed.entryId)
    if (!stored) throw new DeviceSyncRequestError('SYNC_RESPONSE_INVALID', 200)
    return stored.seq
  }

  /** The key a new write seals under: the newest held, re-read first when Adea answers. */
  async function writeKey(): Promise<ContentKey> {
    try {
      return await newestKey()
    } catch (error) {
      // Offline, a write still queues under the newest version this device already holds;
      // delivery seals it again if a newer one has arrived by then.
      const held = keys ? (await keys.catch(() => []))[0] : undefined
      if (held) return held
      throw error
    }
  }

  async function seal(entry: SyncLogEntry, key: ContentKey): Promise<SignedSyncEntry> {
    return sealSyncEntry({
      contentKey: key,
      workspaceId: options.controlPlaneWorkspaceId,
      entry,
      author: await options.signingKey(),
    })
  }

  // The keyring this client last opened entries with: folds take rewraps from its authorities
  // only, a former manager's under versions placed before it stopped managing.
  let foldKeyring: AuthorizedSenderKeyring | undefined

  async function openOne(
    stored: unknown,
    keyring: AuthorizedSenderKeyring
  ): Promise<OpenedSyncEntry | undefined> {
    const opened = await openSyncLogEntry({
      workspaceId: options.controlPlaneWorkspaceId,
      keyring,
      entry: stored,
      contentKey,
    })
    hlc = observeSyncHlc(hlc, opened.hlc)
    if (
      opened.kind === 'rewrap' &&
      !syncManagerActCounts(keyring, opened.authorKeyId, [opened.dataKey.ckv], contentKeyRevision)
    )
      throw notPrimary()
    // A checkpoint read in the tail is never folded as an item (design 2.5): it is checked like any
    // checkpoint (only a manager writes one) and otherwise stepped past.
    if (opened.kind === 'checkpoint') {
      const ckvs = opened.snapshot.parts.map((part) => part.dataKey.ckv)
      if (!syncManagerActCounts(keyring, opened.authorKeyId, ckvs, contentKeyRevision))
        throw notPrimary()
      return undefined
    }
    return opened
  }

  /** Opens entries in seq order, stopping before the first one sealed under a key not held. */
  async function openInOrder(
    stored: readonly StoredSyncEntry[],
    keyring: AuthorizedSenderKeyring,
    from: number
  ): Promise<Omit<DeviceSyncPull, 'sealed'> & { read: StoredSyncEntry[] }> {
    const entries: OpenedSyncEntry[] = []
    const rejected: RejectedSyncEntry[] = []
    const read: StoredSyncEntry[] = []
    // Opening an entry reads the keys, and with them the revisions a former manager's acts are
    // bounded by (`contentKeyRevision`).
    foldKeyring = keyring
    let cursor = from
    for (const entry of stored) {
      try {
        const opened = await openOne(entry, keyring)
        if (opened) entries.push(opened)
      } catch (error) {
        if (!(error instanceof DeviceSyncError)) throw error
        // This device has not received that content key yet: stop before the entry, so the
        // next pull retries it once the primary device shares the key, instead of skipping it.
        if (error.code === 'SYNC_KEY_UNAVAILABLE')
          return { entries, rejected, cursor, waitingForKey: true, read }
        rejected.push({ seq: entry.seq, entryId: entry.entryId, code: error.code })
      }
      read.push(entry)
      cursor = entry.seq
    }
    return { entries, rejected, cursor, waitingForKey: false, read }
  }

  /** Reads the log after `from` to its head; `floor` is the cursor below which a head is a rollback. */
  async function pullFrom(
    from: number,
    floor: number,
    keyring: AuthorizedSenderKeyring,
    limit: number
  ): Promise<DeviceSyncPull> {
    const entries: OpenedSyncEntry[] = []
    const rejected: RejectedSyncEntry[] = []
    const sealed: StoredSyncEntry[] = []
    let cursor = from
    let ring = keyring
    for (;;) {
      let page
      try {
        page = await call('log', { afterSeq: cursor, limit }, SyncLogPageSchema)
      } catch (error) {
        if (codeOf(error) === 'SYNC_LOG_COMPACTED') throw new DeviceSyncCompactedError(cursor)
        throw error
      }
      if (page.headSeq < floor) throw new DeviceSyncError('SYNC_LOG_ROLLED_BACK')
      assertSyncLogContiguous(cursor, page.entries, page.headSeq)
      see(page.entries)
      // Adea appends only what a key of its keyring signed, so an author this one lacks was
      // approved since it was read. Refused, the entry would be passed and never read again.
      const known = new Set(ring.entries.map((entry) => entry.senderKeyId))
      if (page.entries.some((entry) => !known.has(entry.authorKeyId)))
        ring = await options.keyring()
      const opened = await openInOrder(page.entries, ring, cursor)
      entries.push(...opened.entries)
      rejected.push(...opened.rejected)
      sealed.push(...opened.read)
      cursor = opened.cursor
      if (opened.waitingForKey) return { entries, rejected, cursor, waitingForKey: true, sealed }
      if (cursor >= page.headSeq || page.entries.length === 0) break
    }
    return { entries, rejected, cursor, waitingForKey: false, sealed }
  }

  /** Downloads a bounded sealed object; never buffers bytes beyond its committed size. */
  async function download(objectId: string, expectedSize?: number): Promise<Uint8Array> {
    const answer = await call('downloads', { objectIds: [objectId] }, SyncDownloadResponseSchema)
    const found = answer.downloads.find((candidate) => candidate.objectId === objectId)
    if (!found) throw new DeviceSyncRequestError('SYNC_OBJECT_NOT_COMMITTED', 404)
    if (
      !Number.isSafeInteger(found.size) ||
      found.size > sealedBlobLength(MAX_SYNC_OBJECT_BYTES) ||
      (expectedSize !== undefined && found.size !== expectedSize)
    )
      throw new DeviceSyncError('SYNC_BLOB_INVALID')
    const response = await storage(found.url, { method: 'GET' })
    const reader = response.body?.getReader()
    if (!reader) throw new DeviceSyncError('SYNC_BLOB_INVALID')
    const chunks: Uint8Array[] = []
    let total = 0
    let complete = false
    try {
      for (;;) {
        const part = await reader.read()
        if (part.done) {
          complete = true
          break
        }
        if (!part.value) continue
        total += part.value.byteLength
        if (total > found.size) throw new DeviceSyncError('SYNC_BLOB_INVALID')
        chunks.push(part.value)
      }
    } finally {
      if (!complete) void reader.cancel().catch(() => undefined)
    }
    if (total !== found.size) throw new DeviceSyncError('SYNC_BLOB_INVALID')
    const sealed = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      sealed.set(chunk, offset)
      offset += chunk.byteLength
    }
    return sealed
  }

  /** Opens a sealed object with its sealed data key; checks the digest when one is given. */
  async function openObject(ref: DeviceSyncObjectRef, sealed: Uint8Array): Promise<Uint8Array> {
    const key = await contentKey(ref.dataKey.ckv)
    if (!key) throw new DeviceSyncError('SYNC_KEY_UNAVAILABLE')
    const dataKey = await openSyncDataKey(key, binding(ref.objectId), ref.dataKey)
    try {
      const plaintext = await openSyncBlob(dataKey, binding(ref.objectId), sealed)
      if (ref.plaintextSha256 !== undefined && (await sha256(plaintext)) !== ref.plaintextSha256)
        throw new DeviceSyncError('SYNC_BLOB_INVALID')
      return plaintext
    } finally {
      dataKey.fill(0)
    }
  }

  /**
   * Verifies and opens a registered checkpoint and its sealed snapshot parts (design 2.5, `adopt`):
   * the entry must be the primary's, match what Adea registered, cover at least `cursor`, and sit
   * at or above Adea's floor (`assertSyncCheckpoint`); the snapshot must hash to what the signed
   * entry says and repeat its workspace, entry and seq (`parseSyncSnapshot`). Nothing is fetched.
   */
  async function openBase(
    input: Readonly<{
      checkpoint: SyncRegisteredCheckpoint
      parts: readonly Uint8Array[]
      floorSeq: number
      cursor: number
    }>
  ): Promise<DeviceSyncBase> {
    const opened = await openCheckpoint(input.checkpoint, input.floorSeq, input.cursor)
    return openSnapshot(opened, input.checkpoint, input.parts)
  }

  /** Opens a registered checkpoint entry and checks it (`assertSyncCheckpoint`), nothing else. */
  async function openCheckpoint(
    registered: SyncRegisteredCheckpoint,
    floorSeq: number,
    cursor: number
  ): Promise<SyncCheckpointEntry & { readonly authorKeyId: string }> {
    const keyring = await options.keyring()
    const {
      throughSeq: _throughSeq,
      prevEntryId: _prevEntryId,
      partObjectIds: _partObjectIds,
      registeredAt: _registeredAt,
      ...stored
    } = registered
    const entry = await openSyncLogEntry({
      workspaceId: options.controlPlaneWorkspaceId,
      keyring,
      entry: stored,
      contentKey,
    })
    if (entry.kind !== 'checkpoint') throw new DeviceSyncError('SYNC_CHECKPOINT_INVALID')
    assertSyncCheckpoint({ keyring, contentKeyRevision, entry, registered, floorSeq, cursor })
    foldKeyring = keyring
    return entry
  }

  /** Opens a checked checkpoint's sealed snapshot parts and parses the heads they hold. */
  async function openSnapshot(
    entry: SyncCheckpointEntry,
    registered: SyncRegisteredCheckpoint,
    parts: readonly Uint8Array[]
  ): Promise<DeviceSyncBase> {
    if (parts.length !== entry.snapshot.parts.length)
      throw new DeviceSyncError('SYNC_CHECKPOINT_INVALID')
    const plaintext: Uint8Array[] = []
    for (const [index, part] of entry.snapshot.parts.entries())
      plaintext.push(await openObject(part, parts[index]!))
    const { snapshot, heads } = await parseSyncSnapshot({
      workspaceId: options.controlPlaneWorkspaceId,
      checkpoint: entry,
      parts: plaintext,
    })
    see([registered])
    hlc = observeSyncHlc(hlc, entry.hlc)
    for (const head of heads) hlc = observeSyncHlc(hlc, head.hlc)
    return {
      checkpoint: registered,
      parts,
      throughSeq: entry.throughSeq,
      heads,
      headSeqs: Object.fromEntries(
        snapshot.items.flatMap((item) => item.heads.map((head) => [head.entryId, head.seq]))
      ),
    }
  }

  /**
   * Where a read below the log's floor goes on from. The latest registered checkpoint, checked for
   * `cursor` before anything else is fetched, then downloaded and opened with its snapshot. Or,
   * when the copy was deleted and nothing was compacted since, the start of the new log.
   */
  async function bootstrap(
    cursor: number
  ): Promise<Readonly<{ from: number; base?: DeviceSyncBase; erased?: true }>> {
    const answer = await call('checkpoint', {}, SyncCheckpointResponseSchema)
    const erased = syncCopyDeleted(cursor, answer.floorSeq) ? { erased: true as const } : {}
    if (!answer.checkpoint) {
      if (answer.floorSeq > cursor && answer.floorSeq % SYNC_LOG_GENERATION === 0)
        return { from: answer.floorSeq, ...erased }
      // Adea pruned past what any checkpoint covers: shown as an error, never as offline.
      throw new DeviceSyncError('SYNC_CHECKPOINT_INVALID')
    }
    const entry = await openCheckpoint(
      answer.checkpoint,
      answer.floorSeq,
      erased.erased ? 0 : cursor
    )
    const parts: Uint8Array[] = []
    for (const part of entry.snapshot.parts)
      parts.push(await download(part.objectId, sealedBlobLength(part.size)))
    const adopted = await openSnapshot(entry, answer.checkpoint, parts)
    return { from: adopted.throughSeq, base: adopted, ...erased }
  }

  // Acknowledgements are best effort: the highest seq Adea took, and a pause after it said it
  // cannot take them (a Control Plane from before compaction answers 404 or 503).
  let acked = 0
  let ackPausedUntil = Number.NEGATIVE_INFINITY

  async function tick(): Promise<SyncHlc> {
    hlc = nextSyncHlc(hlc, now().getTime(), (await options.signingKey()).keyId)
    return hlc
  }

  /** This device's own queued entry, opened again to seal it under another key or object. */
  async function openOwn(write: QueuedSyncWrite): Promise<SyncEntry> {
    const { authorKeyId: _author, ...entry } = await openSyncEntry({
      workspaceId: options.controlPlaneWorkspaceId,
      keyring: await options.keyring(),
      entry: write.entry,
      contentKey,
    })
    return entry
  }

  /**
   * A write never offered to append, sealed under a content key older than the newest one held,
   * is sealed again under the newest (same entry id and clock), so a device the rotation shut out
   * cannot read it. Its object and data key stay; only the data key's seal changes.
   */
  async function resealIfStale(write: QueuedSyncWrite, key: ContentKey): Promise<QueuedSyncWrite> {
    if (write.appendAttempted || key.ckv <= write.entry.ckv) return write
    const entry = await openOwn(write)
    let next: SyncEntry = entry
    if (entry.kind === 'put') {
      const sealedUnder = await contentKey(entry.dataKey.ckv)
      if (!sealedUnder) throw new DeviceSyncError('SYNC_KEY_UNAVAILABLE')
      const dataKey = await openSyncDataKey(sealedUnder, binding(entry.objectId), entry.dataKey)
      try {
        next = {
          ...entry,
          dataKey: await sealSyncDataKey(key, binding(entry.objectId), dataKey),
        }
      } finally {
        dataKey.fill(0)
      }
    }
    const resealed: QueuedSyncWrite = { ...write, entry: await seal(next, key) }
    await outbox.save(resealed)
    return resealed
  }

  /**
   * Adea released the write's object before it was appended (an upload left pending past the
   * abandon window, say). The bytes are opened from the sealed blob and sealed again under a new
   * object id and data key; the entry keeps its id and clock. It was never appended, so nothing
   * of the old one is in the log.
   */
  async function rehome(write: QueuedSyncWrite, key: ContentKey): Promise<QueuedSyncWrite> {
    const entry = await openOwn(write)
    if (entry.kind !== 'put' || !write.object) throw new DeviceSyncError('SYNC_ENTRY_INVALID')
    const sealedUnder = await contentKey(entry.dataKey.ckv)
    if (!sealedUnder) throw new DeviceSyncError('SYNC_KEY_UNAVAILABLE')
    const oldKey = await openSyncDataKey(sealedUnder, binding(entry.objectId), entry.dataKey)
    const objectId = newSyncObjectId()
    const dataKey = generateSyncDataKey()
    let plaintext: Uint8Array | undefined
    try {
      plaintext = await openSyncBlob(oldKey, binding(entry.objectId), write.object.blob)
      const blob = await sealSyncBlob(dataKey, binding(objectId), plaintext)
      const next: QueuedSyncWrite = {
        ...write,
        entry: await seal(
          { ...entry, objectId, dataKey: await sealSyncDataKey(key, binding(objectId), dataKey) },
          key
        ),
        object: { objectId, blob, ciphertextSha256: await sha256(blob) },
        stage: 'sealed',
        appendAttempted: false,
      }
      await outbox.save(next)
      return next
    } finally {
      oldKey.fill(0)
      dataKey.fill(0)
      plaintext?.fill(0)
    }
  }

  /** Takes one queued write through upload, commit and append; every step can be retried. */
  async function deliver(
    queued: QueuedSyncWrite,
    key: ContentKey,
    remember?: (write: QueuedSyncWrite) => void
  ): Promise<{ seq: number; write: QueuedSyncWrite }> {
    let write = await resealIfStale(queued, key)
    remember?.(write)
    const advance = async (next: Partial<QueuedSyncWrite>) => {
      write = { ...write, ...next }
      await outbox.save(write)
      remember?.(write)
    }
    for (let rehomed = 0; ;) {
      const object = write.object
      if (object && write.stage === 'sealed') {
        try {
          const upload = await call(
            'uploads',
            {
              objectId: object.objectId,
              size: object.blob.byteLength,
              ciphertextSha256: object.ciphertextSha256,
            },
            SyncUploadResponseSchema
          )
          if (upload.objectId !== object.objectId)
            throw new DeviceSyncRequestError('SYNC_RESPONSE_INVALID', 200)
          // The presigned PUT is bound to exactly these headers (length and checksum).
          await storage(upload.url, {
            method: 'PUT',
            headers: upload.headers,
            body: object.blob as Uint8Array<ArrayBuffer>,
          })
        } catch (error) {
          // The object is already committed (an earlier answer was lost) or was released: the
          // commit below tells the two apart.
          if (codeOf(error) !== 'SYNC_OBJECT_CONFLICT') throw error
        }
        await advance({ stage: 'uploaded' })
      }
      if (object && write.stage === 'uploaded') {
        try {
          const committed = await call(
            'commits',
            { objectId: object.objectId },
            SyncCommitResponseSchema
          )
          if (committed.objectId !== object.objectId || committed.size !== object.blob.byteLength)
            throw new DeviceSyncRequestError('SYNC_RESPONSE_INVALID', 200)
        } catch (error) {
          if (codeOf(error) !== 'SYNC_OBJECT_NOT_COMMITTED' || rehomed++ >= 2) throw error
          write = await rehome(write, key)
          remember?.(write)
          continue
        }
        await advance({ stage: 'committed' })
      }
      // From here on the entry is only ever resent as it is, so an append that landed but whose
      // answer was lost converges on the same seq instead of becoming a second version.
      if (!write.appendAttempted) await advance({ appendAttempted: true })
      try {
        const answer = await call('append', { entries: [write.entry] }, SyncAppendResponseSchema)
        const stored = answer.entries.find((candidate) => candidate.entryId === write.entryId)
        if (!stored) throw new DeviceSyncRequestError('SYNC_RESPONSE_INVALID', 200)
        return { seq: stored.seq, write }
      } catch (error) {
        // Adea appends only entries whose object is committed, so this entry is not in the log.
        if (!object || codeOf(error) !== 'SYNC_OBJECT_NOT_COMMITTED' || rehomed++ >= 2) throw error
        write = await rehome(write, key)
        remember?.(write)
      }
    }
  }

  // One flush at a time, so two callers never deliver the same write at once.
  let flushing: Promise<unknown> = Promise.resolve()
  function exclusive<T>(run: () => Promise<T>): Promise<T> {
    const next = flushing.then(run, run)
    flushing = next.catch(() => undefined)
    return next
  }

  type Delivered = DeviceSyncFlush['delivered'][number]

  type OutboxRows = Map<string, QueuedSyncWrite>

  /** Saves what a delivery found on the write's latest persisted row. */
  async function mark(entryId: string, next: Partial<QueuedSyncWrite>, rows?: OutboxRows) {
    // Another client sharing this store may have settled or dropped the row while delivery ran;
    // re-read it so a failure never resurrects a completed write. The working map is only a cache.
    const latest = (await outbox.list()).find((write) => write.entryId === entryId)
    if (!latest) {
      rows?.delete(entryId)
      return
    }
    const updated = { ...latest, ...next }
    await outbox.save(updated)
    rows?.set(entryId, updated)
  }

  /** Removes a completed or dismissed change without making an older replay eligible again. */
  async function dropWithOriginals(
    entryId: string,
    queued?: readonly QueuedSyncWrite[],
    rows?: OutboxRows
  ) {
    const writes = queued ?? (await outbox.list())
    const removed = new Set([entryId])
    // A replay can itself have been replayed after another re-approval. Remove every linked
    // original together, so none mistakes this cleanup for an interrupted replay save.
    for (let changed = true; changed;) {
      changed = false
      for (const old of writes)
        if (old.replayedAs && removed.has(old.replayedAs) && !removed.has(old.entryId)) {
          removed.add(old.entryId)
          changed = true
        }
    }
    removed.delete(entryId)
    await outbox.drop(entryId, [...removed])
    if (rows) {
      rows.delete(entryId)
      for (const id of removed) rows.delete(id)
    }
  }

  /**
   * A delivered write leaves the queue. When it replays a refused write, that write records where
   * it landed (`landedAs`, `landedSeq`) in the same durable step, and stays until dismissed.
   * Older refused writes of the same item that are not replayed leave too: its newer version
   * landed.
   */
  async function settle(
    write: QueuedSyncWrite,
    seq: number,
    rows: OutboxRows,
    originals: ReadonlyMap<string, string>,
    hasRefused: boolean
  ) {
    const originalId = originals.get(write.entryId)
    const original = originalId === undefined ? undefined : rows.get(originalId)
    if (original) {
      const landed = { ...original, landedAs: write.entryId, landedSeq: seq }
      await outbox.land(write.entryId, landed)
      rows.delete(write.entryId)
      rows.set(original.entryId, landed)
    } else {
      await outbox.drop(write.entryId)
      rows.delete(write.entryId)
    }
    if (!hasRefused) return
    for (const old of unsettledSyncWrites([...rows.values()]))
      if (
        old.refused &&
        old.namespace === write.namespace &&
        old.itemId === write.itemId &&
        old.queuedAt <= write.queuedAt
      )
        await dropWithOriginals(old.entryId, [...rows.values()], rows)
  }

  /**
   * Delivers queued writes in the order they were made, up to `until` when given, and only while
   * this device's keys are current (`currentKey`). A write Adea refuses for good is kept, marked,
   * and skipped; a revoked key marks every queued write refused and stops, since none of them can
   * land under it. Anything else (offline, a full quota, a key not approved yet) stops the flush
   * with the queue intact and throws.
   */
  function flushQueue(until?: string): Promise<DeviceSyncFlush> {
    return exclusive(async () => {
      const delivered: Delivered[] = []
      const refused: { entryId: string; code: string }[] = []
      const own = (await options.signingKey()).keyId
      // A write signed by a key this device no longer signs with (revoked, or paired again) is
      // never sent as it is: `replayRevoked` makes it a new write under the current key.
      const sendable = (write: QueuedSyncWrite) => !write.refused && write.entry.authorKeyId === own
      const queued = await outbox.list()
      if (!queued.some(sendable)) return { delivered, refused, pending: queued.length }
      const key = await currentKey()
      // Settle against one working view of the queue: delivery only mutates the current row, so
      // scanning the whole outbox after every write was O(n^2) deep copies and scans.
      const rows: OutboxRows = new Map(queued.map((write) => [write.entryId, write]))
      const remember = (write: QueuedSyncWrite) => rows.set(write.entryId, write)
      const originals = new Map<string, string>()
      for (const write of queued)
        if (write.replayedAs && !originals.has(write.replayedAs))
          originals.set(write.replayedAs, write.entryId)
      let hasRefused = queued.some((write) => write.refused !== undefined)
      for (const write of queued) {
        if (!sendable(write)) {
          if (write.entryId === until) break
          continue
        }
        try {
          const landed = await deliver(write, key, remember)
          await settle(landed.write, landed.seq, rows, originals, hasRefused)
          delivered.push({
            entryId: landed.write.entryId,
            seq: landed.seq,
            ...(landed.write.object ? { objectId: landed.write.object.objectId } : {}),
          })
        } catch (error) {
          const outcome = syncDeliveryOutcome(error)
          await mark(
            write.entryId,
            {
              attempts: write.attempts + 1,
              lastCode: outcome.code,
              ...(outcome.refused ? { refused: outcome.code } : {}),
            },
            rows
          )
          if (!outcome.refused) throw error
          refused.push({ entryId: write.entryId, code: outcome.code })
          hasRefused = true
          // An item's newer change refused for the same reason is listed in place of the older.
          for (const old of unsettledSyncWrites([...rows.values()]))
            if (
              old.entryId !== write.entryId &&
              old.refused === outcome.code &&
              old.namespace === write.namespace &&
              old.itemId === write.itemId &&
              old.queuedAt <= write.queuedAt
            )
              await dropWithOriginals(old.entryId, [...rows.values()], rows)
          if (outcome.code === 'SYNC_AUTHOR_REVOKED') {
            for (const rest of await outbox.list())
              if (sendable(rest)) {
                const next = { ...rest, lastCode: outcome.code, refused: outcome.code }
                await outbox.save(next)
                remember(next)
                refused.push({ entryId: rest.entryId, code: outcome.code })
              }
            break
          }
        }
        if (write.entryId === until) break
      }
      return { delivered, refused, pending: (await outbox.list()).length }
    })
  }

  /**
   * Sends writes refused under a revoked key (or queued under a key this device no longer signs
   * with) again, once this device signs with a key the keyring
   * authorizes (after re-approval): each is opened, sealed under the newest key with a new object,
   * data key, entry id and clock, signed with the new key, and queued. The old row is marked
   * `replayedAs` first, so a restart never queues a second replay; it records `landedAs` only when
   * Adea appends that exact replay (`settle`). Nothing is ever resent under the revoked key.
   */
  function replayRevoked(): Promise<readonly Readonly<{ entryId: string; replayedAs: string }>[]> {
    return exclusive(async () => {
      const own = await options.signingKey()
      const keyring = await options.keyring()
      const queued = await outbox.list()
      const ids = new Set(queued.map((write) => write.entryId))
      const stale = queued.filter(
        (write) =>
          (write.refused === undefined || write.refused === 'SYNC_AUTHOR_REVOKED') &&
          !write.landedAs &&
          // Marked but never queued (a stop between the two steps): replay it now.
          !(write.replayedAs && ids.has(write.replayedAs)) &&
          write.entry.authorKeyId !== own.keyId
      )
      if (stale.length === 0) return []
      try {
        syncAuthor(keyring, options.controlPlaneWorkspaceId, own.keyId, now().getTime())
      } catch {
        return []
      }
      const key = await currentKey()
      const replayed: { entryId: string; replayedAs: string }[] = []
      for (const old of stale) {
        const entryId = newSyncEntryId()
        await mark(old.entryId, { replayedAs: entryId })
        await replayOne(old, keyring, key, entryId)
        replayed.push({ entryId: old.entryId, replayedAs: entryId })
      }
      return replayed
    })
  }

  /** Queues one revoked write's change as a new write; answers the new entry id. */
  async function replayOne(
    old: QueuedSyncWrite,
    keyring: AuthorizedSenderKeyring,
    key: ContentKey,
    entryId: string
  ): Promise<void> {
    const { authorKeyId: _author, ...entry } = await openSyncEntry({
      workspaceId: options.controlPlaneWorkspaceId,
      keyring,
      entry: old.entry,
      contentKey,
    })
    const clock = await tick()
    if (entry.kind === 'delete') {
      await queue({
        entryId,
        kind: 'delete',
        namespace: old.namespace,
        itemId: old.itemId,
        entry: await seal({ ...entry, entryId, hlc: clock }, key),
      })
      return
    }
    if (entry.kind !== 'put' || !old.object) throw new DeviceSyncError('SYNC_ENTRY_INVALID')
    const sealedUnder = await contentKey(entry.dataKey.ckv)
    if (!sealedUnder) throw new DeviceSyncError('SYNC_KEY_UNAVAILABLE')
    const oldKey = await openSyncDataKey(sealedUnder, binding(entry.objectId), entry.dataKey)
    const objectId = newSyncObjectId()
    const dataKey = generateSyncDataKey()
    let plaintext: Uint8Array | undefined
    try {
      plaintext = await openSyncBlob(oldKey, binding(entry.objectId), old.object.blob)
      const blob = await sealSyncBlob(dataKey, binding(objectId), plaintext)
      await queue({
        entryId,
        kind: 'put',
        namespace: old.namespace,
        itemId: old.itemId,
        entry: await seal(
          {
            ...entry,
            entryId,
            hlc: clock,
            objectId,
            dataKey: await sealSyncDataKey(key, binding(objectId), dataKey),
          },
          key
        ),
        object: { objectId, blob, ciphertextSha256: await sha256(blob) },
      })
    } finally {
      oldKey.fill(0)
      dataKey.fill(0)
      plaintext?.fill(0)
    }
  }

  async function queue(
    write: Omit<QueuedSyncWrite, 'queuedAt' | 'attempts' | 'stage' | 'appendAttempted'>
  ) {
    const queued: QueuedSyncWrite = {
      ...write,
      stage: 'sealed',
      appendAttempted: false,
      queuedAt: now().toISOString(),
      attempts: 0,
    }
    await outbox.save(queued)
    return queued
  }

  async function queuePut(
    namespace: SyncNamespace,
    itemId: string,
    bytes: Uint8Array,
    put: PutOptions
  ): Promise<Readonly<{ entryId: string; objectId: string; hlc: SyncHlc }>> {
    const objectId = newSyncObjectId()
    const dataKey = generateSyncDataKey()
    try {
      const blob = await sealSyncBlob(dataKey, binding(objectId), bytes)
      const key = await writeKey()
      const clock = await tick()
      const entryId = newSyncEntryId()
      const entry = await seal(
        {
          entryVersion: 1,
          entryId,
          kind: 'put',
          namespace,
          itemId,
          hlc: clock,
          path: put.path,
          objectId,
          dataKey: await sealSyncDataKey(key, binding(objectId), dataKey),
          plaintextSha256: await sha256(bytes),
          size: bytes.byteLength,
          ...(put.contentType === undefined ? {} : { contentType: put.contentType }),
          ...(put.mtimeMs === undefined ? {} : { mtimeMs: put.mtimeMs }),
          parents: [...(put.parents ?? [])],
        },
        key
      )
      await queue({
        entryId,
        kind: 'put',
        namespace,
        itemId,
        entry,
        object: { objectId, blob, ciphertextSha256: await sha256(blob) },
      })
      return { entryId, objectId, hlc: clock }
    } finally {
      dataKey.fill(0)
    }
  }

  async function queueDelete(
    namespace: SyncNamespace,
    itemId: string,
    remove: Readonly<{ parents: readonly string[] }>
  ): Promise<Readonly<{ entryId: string; hlc: SyncHlc }>> {
    const key = await writeKey()
    const clock = await tick()
    const entryId = newSyncEntryId()
    const entry = await seal(
      {
        entryVersion: 1,
        entryId,
        kind: 'delete',
        namespace,
        itemId,
        hlc: clock,
        parents: [...remove.parents],
      },
      key
    )
    await queue({ entryId, kind: 'delete', namespace, itemId, entry })
    return { entryId, hlc: clock }
  }

  /** Delivers everything queued up to and including `entryId`, and answers how it landed. */
  async function deliverThrough(entryId: string): Promise<Delivered> {
    const flushed = await flushQueue(entryId)
    const refused = flushed.refused.find((write) => write.entryId === entryId)
    if (refused) throw new DeviceSyncRequestError(refused.code, 403)
    const landed = flushed.delivered.find((write) => write.entryId === entryId)
    if (!landed) {
      const left = (await outbox.list()).find((write) => write.entryId === entryId)
      throw new DeviceSyncRequestError(left?.refused ?? left?.lastCode ?? 'SYNC_UNAVAILABLE', 409)
    }
    return landed
  }

  return {
    /** The newest clock reading; persist it with the cursor. */
    clock: (): SyncHlc | undefined => hlc,

    /**
     * Seals `bytes` under a new data key, queues the sealed object and a signed `put` entry naming
     * it, and delivers the queue up to it: the ciphertext goes straight to the object store and
     * the entry is appended. `parents` are the item heads this replaces. When delivery stops
     * (offline, say) this throws and the write stays queued for `flush`.
     */
    async putObject(
      namespace: SyncNamespace,
      itemId: string,
      bytes: Uint8Array,
      put: PutOptions
    ): Promise<DeviceSyncPutResult> {
      const queued = await queuePut(namespace, itemId, bytes, put)
      const landed = await deliverThrough(queued.entryId)
      return {
        entryId: queued.entryId,
        seq: landed.seq,
        objectId: landed.objectId ?? queued.objectId,
        hlc: queued.hlc,
      }
    },

    /** Queues a signed `delete` entry replacing the item's current heads, and delivers it. */
    async deleteItem(
      namespace: SyncNamespace,
      itemId: string,
      remove: Readonly<{ parents: readonly string[] }>
    ): Promise<Readonly<{ entryId: string; seq: number; hlc: SyncHlc }>> {
      const queued = await queueDelete(namespace, itemId, remove)
      const landed = await deliverThrough(queued.entryId)
      return { entryId: queued.entryId, seq: landed.seq, hlc: queued.hlc }
    },

    /** Seals and queues a put without sending anything; `flush` delivers it. Works offline. */
    queuePut,

    /** Seals and queues a delete without sending anything; `flush` delivers it. */
    queueDelete,

    /** Delivers every queued write it can, in order. Throws, with the queue intact, when it stops. */
    flush: (): Promise<DeviceSyncFlush> => flushQueue(),

    /** Queues writes refused under a revoked key again under this device's approved key. */
    replayRevoked,

    /** The queued writes, refused ones included: ids, kinds and codes only. */
    async pending(): Promise<readonly PendingSyncWrite[]> {
      return (await outbox.list()).map((write) => ({
        entryId: write.entryId,
        kind: write.kind,
        namespace: write.namespace,
        itemId: write.itemId,
        queuedAt: write.queuedAt,
        attempts: write.attempts,
        ...(write.lastCode === undefined ? {} : { lastCode: write.lastCode }),
        ...(write.refused === undefined ? {} : { refused: write.refused }),
        ...(write.replayedAs === undefined ? {} : { replayedAs: write.replayedAs }),
        ...(write.landedAs === undefined ? {} : { landedAs: write.landedAs }),
        ...(write.landedSeq === undefined ? {} : { landedSeq: write.landedSeq }),
      }))
    },

    /** Removes a seen refusal and the originals whose change it replayed, in one durable step. */
    discard(entryId: string): Promise<void> {
      return exclusive(async () => {
        const queued = await outbox.list()
        const write = queued.find((candidate) => candidate.entryId === entryId)
        if (!write?.refused && !write?.landedAs) return
        await dropWithOriginals(entryId, queued)
      })
    },

    /**
     * Reads the log after `afterSeq` up to its head, verifying each entry against the keyring and
     * opening it with the content key version it names. A head below `afterSeq` is a rollback and
     * throws, and so does a page with a hole. Clocks seen are folded into this device's clock.
     *
     * When Adea pruned the log below `afterSeq` (`SYNC_LOG_COMPACTED`), this adopts the latest
     * registered checkpoint, checked as `openBase` describes, and reads the tail after it: the
     * answer then carries `base`, which replaces everything folded up to `base.throughSeq`. When
     * the copy read up to `afterSeq` was deleted, the answer carries `erased` and starts over.
     */
    async pull(afterSeq: number, limit = MAX_SYNC_LOG_PAGE): Promise<DeviceSyncPull> {
      const keyring = await options.keyring()
      let start: Awaited<ReturnType<typeof bootstrap>> = { from: afterSeq }
      // A prune that lands between the checkpoint read and the tail read is retried, a few times.
      for (let attempt = 0; ; attempt += 1) {
        try {
          const { from, ...started } = start
          return { ...(await pullFrom(from, afterSeq, keyring, limit)), ...started }
        } catch (error) {
          if (!(error instanceof DeviceSyncCompactedError) || attempt >= 2) throw error
          start = await bootstrap(afterSeq)
        }
      }
    },

    /**
     * The latest registered checkpoint, the one before it, the floor and the head, as Adea answers
     * them (unverified: `openBase` checks a checkpoint). A Control Plane from before compaction
     * has no such route and the call throws.
     */
    checkpoint: () => call('checkpoint', {}, SyncCheckpointResponseSchema),

    /** Verifies and opens a checkpoint a device kept (its index), exactly as a fresh pull would. */
    openBase,

    /**
     * Tells Adea this reader has durably applied the log through `appliedSeq`, so pruning never
     * strands it (design 2.5). Call it only after the cursor is saved. Best effort: it never
     * throws, sends nothing unless the seq moved past the last one taken, and pauses for
     * `SYNC_ACK_PAUSE_MS` after Adea answers that it cannot take acknowledgements at all.
     */
    async ack(appliedSeq: number): Promise<boolean> {
      if (appliedSeq <= acked || now().getTime() < ackPausedUntil) return false
      try {
        const answer = await call('ack', { appliedSeq }, SyncAckResponseSchema)
        acked = Math.max(acked, answer.appliedSeq, appliedSeq)
        return true
      } catch (error) {
        if (
          error instanceof DeviceSyncRequestError &&
          (error.status === 404 || error.status === 501 || error.status === 503)
        )
          ackPausedUntil = now().getTime() + SYNC_ACK_PAUSE_MS
        return false
      }
    },

    /**
     * Seals a snapshot (the canonical bytes `encodeSyncSnapshot` gives) as one or more objects,
     * each under a fresh data key sealed under the newest content key version, and uploads and
     * commits them. Answers the parts a checkpoint entry names, in order.
     */
    async uploadSnapshot(bytes: Uint8Array): Promise<DeviceSyncSnapshotPart[]> {
      const key = await newestKey()
      const parts: DeviceSyncSnapshotPart[] = []
      for (const plaintext of splitSyncSnapshot(bytes)) {
        const objectId = newSyncObjectId()
        const dataKey = generateSyncDataKey()
        try {
          const blob = await sealSyncBlob(dataKey, binding(objectId), plaintext)
          const ciphertextSha256 = await sha256(blob)
          const upload = await call(
            'uploads',
            { objectId, size: blob.byteLength, ciphertextSha256 },
            SyncUploadResponseSchema
          )
          if (upload.objectId !== objectId)
            throw new DeviceSyncRequestError('SYNC_RESPONSE_INVALID', 200)
          await storage(upload.url, {
            method: 'PUT',
            headers: upload.headers,
            body: blob as Uint8Array<ArrayBuffer>,
          })
          const committed = await call('commits', { objectId }, SyncCommitResponseSchema)
          if (committed.objectId !== objectId || committed.size !== blob.byteLength)
            throw new DeviceSyncRequestError('SYNC_RESPONSE_INVALID', 200)
          parts.push({
            objectId,
            dataKey: await sealSyncDataKey(key, binding(objectId), dataKey),
            plaintextSha256: await sha256(plaintext),
            size: plaintext.byteLength,
          })
        } finally {
          dataKey.fill(0)
        }
      }
      return parts
    },

    /**
     * Seals a checkpoint entry under the newest content key version, signed by this device, with a
     * fresh clock reading. Only a manager of the keyring writes one; any other key is refused before
     * anything is sealed. Keep the result: `appendSealed` resends exactly these bytes on a retry.
     */
    async sealCheckpoint(fields: DeviceSyncCheckpointFields): Promise<SignedSyncEntry> {
      const [keyring, signer] = await Promise.all([options.keyring(), options.signingKey()])
      if (!isKeyringManager(keyring, signer.keyId)) throw notPrimary()
      return seal(
        {
          ...fields,
          entryVersion: 2,
          kind: 'checkpoint',
          namespace: 'files',
          hlc: await tick(),
        },
        await newestKey()
      )
    },

    /** Appends one sealed entry outside the queue; a repeat of the same bytes answers the same seq. */
    appendSealed: appendSigned,

    /**
     * Registers an appended checkpoint (compare-and-set on `prevEntryId`). A stale `prevEntryId`
     * throws `SYNC_CHECKPOINT_CONFLICT`; the worker refuses any key but the primary's.
     */
    registerCheckpoint: (
      body: Readonly<{
        entryId: string
        throughSeq: number
        prevEntryId: string | null
        partObjectIds?: readonly string[]
      }>
    ) => call('register', body, SyncCheckpointRegisterResponseSchema),

    /**
     * Opens entries a device kept from earlier pulls (its index), checked against today's keyring
     * and keys exactly as a fresh pull would. Nothing is fetched.
     */
    async openStored(stored: readonly StoredSyncEntry[]): Promise<DeviceSyncPull> {
      const ordered = stored.toSorted((left, right) => left.seq - right.seq)
      assertSyncLogAdvances(0, ordered)
      see(ordered)
      const opened = await openInOrder(ordered, await options.keyring(), 0)
      return {
        entries: opened.entries,
        rejected: opened.rejected,
        cursor: opened.cursor,
        waitingForKey: opened.waitingForKey,
        sealed: opened.read,
      }
    },

    /**
     * Item states from opened entries: the winning version, conflicts and missing parents. A
     * rewrap counts only from the authorities of the keyring this client last opened entries with,
     * a former manager's only under a version placed before it stopped managing.
     */
    fold: (entries: Iterable<OpenedSyncEntry>): Map<string, SyncItemState> =>
      foldSyncItems(
        entries,
        foldKeyring === undefined ? {} : { keyring: foldKeyring, contentKeyRevision }
      ),

    /**
     * The current verified keyring with the revisions of the versions this device holds: what
     * decides whose rewraps a snapshot keeps (`syncSnapshotItems`), as in `fold`.
     */
    async syncAuthorities(): Promise<SyncAuthorities> {
      return authorities(await options.keyring())
    },

    /** Downloads one object straight from the store and opens it with its sealed data key. */
    async getObject(ref: DeviceSyncObjectRef): Promise<Uint8Array> {
      return openObject(ref, await download(ref.objectId))
    },

    /**
     * Whether this device or session can open what is sealed under version `ckv`, from its wraps or
     * the versions it kept: what a pull needs to read past an entry sealed under it.
     */
    async holdsContentKey(ckv: number): Promise<boolean> {
      return (await contentKey(ckv).catch(() => undefined)) !== undefined
    },

    /** The newest content key version this device or session holds, re-read from its keys. */
    async contentKeyVersion(): Promise<number | undefined> {
      return (await load(true))[0]?.ckv
    },

    /**
     * Seals an object's data key again under the newest content key version and appends a signed
     * `rewrap` entry for it, so the object opens without the version it was first sealed under.
     * The object itself is not uploaded again. Only the keyring's primary device does this, after a
     * rotation; any other key is refused (`SYNC_AUTHOR_NOT_PRIMARY`) before anything is sent.
     */
    async rewrap(
      namespace: SyncNamespace,
      itemId: string,
      ref: Pick<DeviceSyncObjectRef, 'objectId' | 'dataKey'>
    ): Promise<Readonly<{ entryId: string; seq: number; hlc: SyncHlc; dataKey: ContentSeal }>> {
      // Readers refuse any other key's rewrap, so only a manager writes one.
      const [keyring, signer] = await Promise.all([options.keyring(), options.signingKey()])
      if (!isKeyringManager(keyring, signer.keyId)) throw notPrimary()
      const sealedUnder = await contentKey(ref.dataKey.ckv)
      if (!sealedUnder) throw new DeviceSyncError('SYNC_KEY_UNAVAILABLE')
      const key = await newestKey()
      const dataKey = await openSyncDataKey(sealedUnder, binding(ref.objectId), ref.dataKey)
      try {
        const resealed = await sealSyncDataKey(key, binding(ref.objectId), dataKey)
        const clock = await tick()
        const entryId = newSyncEntryId()
        const seq = await append({
          entryVersion: 1,
          entryId,
          kind: 'rewrap',
          namespace,
          itemId,
          hlc: clock,
          objectId: ref.objectId,
          dataKey: resealed,
        })
        return { entryId, seq, hlc: clock, dataKey: resealed }
      } finally {
        dataKey.fill(0)
      }
    },

    /**
     * An object's data key sealed again under the newest content key version, with nothing
     * appended: what a checkpoint snapshot holds for each live put (design 2.7, step 2).
     */
    async resealDataKey(objectId: string, sealed: ContentSeal): Promise<ContentSeal> {
      const key = await newestKey()
      if (sealed.ckv === key.ckv) return sealed
      const sealedUnder = await contentKey(sealed.ckv)
      if (!sealedUnder) throw new DeviceSyncError('SYNC_KEY_UNAVAILABLE')
      const dataKey = await openSyncDataKey(sealedUnder, binding(objectId), sealed)
      try {
        return await sealSyncDataKey(key, binding(objectId), dataKey)
      } finally {
        dataKey.fill(0)
      }
    },

    /** Tells the server these objects are no longer referenced, in batches. */
    async release(objectIds: readonly string[]): Promise<number> {
      let released = 0
      for (let start = 0; start < objectIds.length; start += MAX_SYNC_BATCH) {
        const batch = objectIds.slice(start, start + MAX_SYNC_BATCH)
        released += (await call('releases', { objectIds: batch }, SyncReleaseResponseSchema))
          .released
      }
      return released
    },

    /** Ciphertext bytes stored for the workspace and its quota. */
    usage: () => call('usage', {}, SyncUsageSchema),

    /**
     * Deletes everything Adea stores of the workspace's sync, for every device. Only a manager
     * device may; any other key is refused (`SYNC_AUTHOR_NOT_PRIMARY`) before anything is sent.
     */
    async erase(): Promise<Readonly<{ releasedObjects: number; headSeq: number }>> {
      const [keyring, signer] = await Promise.all([options.keyring(), options.signingKey()])
      if (!isKeyringManager(keyring, signer.keyId)) throw notPrimary()
      return call('erase', {}, SyncEraseResponseSchema)
    },
  }
}

function errorCode(answer: unknown): string {
  return answer !== null &&
    typeof answer === 'object' &&
    typeof (answer as { code?: unknown }).code === 'string'
    ? (answer as { code: string }).code
    : 'SYNC_UNAVAILABLE'
}
