// What this device's Synced library already opened from the sync log, kept in the app data dir
// (components/pi-sync/<cpWorkspaceId>.library.json), so a launch opens only the entries appended
// since instead of verifying and opening the whole log again (about 0.6 ms an entry: a minute for
// 100,000). It holds the opened entries that still fold (paths and sealed data keys, never a key
// or a byte of content), so it stays on this machine with owner-only permissions, like the
// sync's own state.
//
// It is a cache of what a full read of the log gives, never trusted on its own. A launch uses it
// only when it is whole (its checksum matches), written for this workspace, this device's key and
// the same pinned primary, and still what a full read would give: every author it holds is in
// today's keyring with the same revocation, every content key version it read is still held, and
// no refused entry could read differently under a newer keyring. Anything else is set aside and the
// log is read from the start, as before. Its cursor is the rollback floor, as the engine's is.
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import {
  keyringGenesis,
  type AuthorizedSenderKeyring,
} from '@adea-ai/runtime-gateway-protocol/device-relay'
import { SyncEntrySchema } from '@adea-ai/runtime-gateway-protocol/device-sync'

import {
  authorityKeyIds,
  type DeviceSyncPull,
  type OpenedSyncEntry,
  type RejectedSyncEntry,
} from '@adea-ai/api-client/device-sync'
import { compactSyncedEntries, type SyncedSource } from '@adea-ai/api-client/synced-library'

import { createPiSyncStateWriter, type StateBytes } from './state'
import { isRecord } from '../../is-record'

const FORMAT = 'adea.pi-sync-library'
/**
 * 2: reads refuse a rewrap from any key but the primary, so a state kept by an earlier version (which
 * may hold one) is read from the start again.
 * 3: `vouched`, the entries an adopted checkpoint's snapshot gave (sync-compaction design 2.6).
 */
const VERSION = 3
/** Pulls that land close together are kept with one write. */
const SAVE_DELAY_MS = 2_000
/** Waits this many times as long as the last save took before the next one. */
const SAVE_COST_FACTOR = 100

export function piSyncLibraryStatePath(dataDir: string, controlPlaneWorkspaceId: string): string {
  return join(dataDir, 'components', 'pi-sync', `${controlPlaneWorkspaceId}.library.json`)
}

/** What the kept state was written for; a launch for anything else reads the log from the start. */
export type PiSyncLibraryBinding = Readonly<{
  /** The Control Plane workspace every entry is sealed and signed for. */
  controlPlaneWorkspaceId: string
  /** The key this device reads with. */
  selfKeyId: string
}>

/** The part of the device's sync client the library reads through. */
export type PiSyncLibraryClient = Pick<SyncedSource, 'fold' | 'getObject' | 'usage' | 'pending'> &
  Readonly<{
    pull(afterSeq: number): Promise<DeviceSyncPull>
    holdsContentKey(ckv: number): Promise<boolean>
  }>

/**
 * The keys whose rewraps a read counted: a version 1 keyring's primary, or a version 2 keyring's
 * genesis with its authorities (`authorityKeyIds`). A change makes kept state stale.
 */
function keyringAuthority(keyring: AuthorizedSenderKeyring): string {
  if (keyring.keyringVersion === 1) return keyring.primarySigningKeyId
  return [keyringGenesis(keyring).signingKeyId, ...authorityKeyIds(keyring).toSorted()].join('+')
}

type Body = {
  format: typeof FORMAT
  version: typeof VERSION
  controlPlaneWorkspaceId: string
  selfKeyId: string
  /**
   * Who may rewrite the keyring and its rewraps (`keyringAuthority`). The name predates managers:
   * a version 1 keyring's value is still its primary's key id, so its kept state stays usable.
   */
  primarySigningKeyId: string
  /** The keyring revision of the last read; refused entries are only kept under that revision. */
  keyringRevision: number
  /** The highest log seq read. */
  cursor: number
  /** Every content key version an entry read up to `cursor` was sealed under. */
  ckvs: number[]
  /** Each author's revocation (or null) under the keyring its kept entries were opened with. */
  authors: Record<string, string | null>
  /** When each author last wrote (wall-clock ms), over every entry read. */
  lastWrite: Record<string, number>
  rejected: RejectedSyncEntry[]
  /**
   * Entries (by id) a primary-signed checkpoint snapshot gave rather than the log: their authors
   * were checked by the primary, not against a keyring here, and may since have left it.
   */
  vouched: string[]
  /** The opened entries that still fold, each item's in log order. */
  entries: OpenedSyncEntry[]
}

/** Why a kept state was set aside; logged as `SYNC_LIBRARY_<reason>`. */
class SetAside extends Error {}

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

function checksum(chunks: readonly string[]): string {
  const hash = createHash('sha256')
  for (const chunk of chunks) hash.update(chunk, 'utf8')
  return hash.digest('hex')
}

// Opened entries never change, so each is serialized once and its text reused by later saves.
const entryTexts = new WeakMap<OpenedSyncEntry, string>()

function entryText(entry: OpenedSyncEntry): string {
  let text = entryTexts.get(entry)
  if (text === undefined) {
    text = JSON.stringify(entry)
    entryTexts.set(entry, text)
  }
  return text
}

/** The body as text chunks (one per entry, never joined), then its sha256 on a line of its own. */
function serialize(body: Body): string[] {
  const { entries, ...head } = body
  const chunks: string[] = [`${JSON.stringify(head).slice(0, -1)},"entries":[`]
  entries.forEach((entry, index) => chunks.push(`${index ? ',' : ''}${entryText(entry)}`))
  chunks.push(']}')
  chunks.push(`\n${checksum(chunks)}\n`)
  return chunks
}

/** The kept body, checked for shape only; whether it still holds is `validate`'s question. */
function parse(text: string): Body {
  const end = text.lastIndexOf('\n', text.length - 2)
  if (end < 0 || !text.endsWith('\n')) throw new SetAside('STATE_TRUNCATED')
  const json = text.slice(0, end)
  if (checksum([json]) !== text.slice(end + 1, -1)) throw new SetAside('STATE_CORRUPT')
  let value: unknown
  try {
    value = JSON.parse(json)
  } catch {
    throw new SetAside('STATE_CORRUPT')
  }
  if (!isRecord(value) || value.format !== FORMAT) throw new SetAside('STATE_INVALID')
  if (value.version !== VERSION) throw new SetAside('STATE_VERSION')
  const body = value as Partial<Body>
  if (
    typeof body.controlPlaneWorkspaceId !== 'string' ||
    typeof body.selfKeyId !== 'string' ||
    typeof body.primarySigningKeyId !== 'string' ||
    !isCount(body.keyringRevision) ||
    !isCount(body.cursor) ||
    !Array.isArray(body.ckvs) ||
    !body.ckvs.every(isCount) ||
    !isRecord(body.authors) ||
    !Object.values(body.authors).every((at) => at === null || typeof at === 'string') ||
    !isRecord(body.lastWrite) ||
    !Object.values(body.lastWrite).every((at) => typeof at === 'number' && Number.isFinite(at)) ||
    !Array.isArray(body.rejected) ||
    !body.rejected.every(
      (entry: unknown) =>
        isRecord(entry) &&
        isCount(entry.seq) &&
        entry.seq <= body.cursor! &&
        typeof entry.entryId === 'string' &&
        typeof entry.code === 'string'
    ) ||
    !Array.isArray(body.vouched) ||
    !body.vouched.every((entryId: unknown) => typeof entryId === 'string') ||
    !Array.isArray(body.entries)
  )
    throw new SetAside('STATE_INVALID')
  const seen = new Set<string>()
  for (const entry of body.entries as unknown[]) {
    // An opened entry is the sealed body the protocol parses, plus the key that signed it.
    if (!isRecord(entry) || typeof entry.authorKeyId !== 'string')
      throw new SetAside('STATE_INVALID')
    const { authorKeyId, ...sealed } = entry
    const parsed = SyncEntrySchema.safeParse(sealed)
    if (!parsed.success || parsed.data.hlc.node !== authorKeyId || seen.has(parsed.data.entryId))
      throw new SetAside('STATE_INVALID')
    seen.add(parsed.data.entryId)
  }
  return body as Body
}

/**
 * A library source that starts from what this device kept and reads only what is new. `keyring`
 * is the one the sync client checks entries against; the client is built on the one this returns,
 * so the state records the keyring each read was opened with.
 */
export function createPiSyncLibrarySource(
  input: Readonly<{
    statePath: string
    binding: PiSyncLibraryBinding
    keyring: () => Promise<AuthorizedSenderKeyring>
    client: (keyring: () => Promise<AuthorizedSenderKeyring>) => PiSyncLibraryClient
    log: (code: string) => void
    saveDelayMs?: number
    writeFile?: (path: string, text: StateBytes) => Promise<void>
  }>
): SyncedSource & Readonly<{ flush(): Promise<void> }> {
  let lastKeyring: AuthorizedSenderKeyring | undefined
  const sync = input.client(async () => {
    const keyring = await input.keyring()
    lastKeyring = keyring
    return keyring
  })
  // Derived once per keyring object; a refresh reads the same verified keyring and must not scan
  // every device again to build its status and id maps on each pull.
  type KeyringFacts = Readonly<{
    authority: string
    status: ReadonlyMap<string, string | null>
    entriesById: ReadonlyMap<string, AuthorizedSenderKeyring['entries'][number]>
  }>
  const keyringFacts = new WeakMap<AuthorizedSenderKeyring, KeyringFacts>()
  const factsOf = (keyring: AuthorizedSenderKeyring): KeyringFacts => {
    let facts = keyringFacts.get(keyring)
    if (!facts) {
      facts = {
        authority: keyringAuthority(keyring),
        status: new Map(
          keyring.entries.map((entry) => [entry.senderKeyId, entry.revokedAt ?? null])
        ),
        entriesById: new Map(keyring.entries.map((entry) => [entry.senderKeyId, entry])),
      }
      keyringFacts.set(keyring, facts)
    }
    return facts
  }
  const writer = createPiSyncStateWriter(input.statePath, input.writeFile)
  const saveDelayMs = input.saveDelayMs ?? SAVE_DELAY_MS

  // What the library holds, as a full read from seq 0 to `cursor` gives it.
  // Each item's entries in log order; only the items a read touched are compacted again.
  let items = new Map<string, OpenedSyncEntry[]>()
  let touched = new Set<string>()
  let cursor = 0
  let ckvs = new Set<number>()
  let authors = new Map<string, string | null>()
  let lastWrite = new Map<string, number>()
  let rejected: RejectedSyncEntry[] = []
  let vouched = new Set<string>()
  let primarySigningKeyId: string | undefined
  let keyringRevision = 0
  // Set once what is held may no longer be what a full read gives (a revocation changed under it,
  // or a read that did not continue from `cursor`): nothing more is kept this run, and the next
  // launch finds the kept state out of date and reads the log from the start.
  let unkeepable = false
  let timer: ReturnType<typeof setTimeout> | undefined

  function reset() {
    items = new Map()
    touched = new Set()
    cursor = 0
    ckvs = new Set()
    authors = new Map()
    lastWrite = new Map()
    rejected = []
    vouched = new Set()
    primarySigningKeyId = undefined
    keyringRevision = 0
  }

  async function validate(body: Body): Promise<void> {
    if (
      body.controlPlaneWorkspaceId !== input.binding.controlPlaneWorkspaceId ||
      body.selfKeyId !== input.binding.selfKeyId
    )
      throw new SetAside('STATE_OTHER_DEVICE')
    const keyring = await input.keyring().catch(() => undefined)
    if (!keyring) throw new SetAside('STATE_UNCHECKED')
    const facts = factsOf(keyring)
    if (
      keyring.workspaceId !== body.controlPlaneWorkspaceId ||
      facts.authority !== body.primarySigningKeyId
    )
      throw new SetAside('STATE_OTHER_DEVICE')
    // A refused entry may open under a keyring that names its author since.
    if (body.rejected.length > 0 && keyring.revision !== body.keyringRevision)
      throw new SetAside('STATE_STALE')
    const current = facts.entriesById
    const keptVouched = new Set(body.vouched)
    const fromSnapshot = new Set<string>()
    const used = new Set<string>()
    for (const entry of body.entries) {
      if (keptVouched.has(entry.entryId)) fromSnapshot.add(entry.authorKeyId)
      else used.add(entry.authorKeyId)
    }
    for (const keyId of Object.keys(body.lastWrite)) if (!fromSnapshot.has(keyId)) used.add(keyId)
    for (const keyId of used) {
      const author = current.get(keyId)
      if (!author || !(keyId in body.authors)) throw new SetAside('STATE_STALE')
      // A revocation since may refuse some of this author's entries a full read would now refuse.
      if ((author.revokedAt ?? null) !== body.authors[keyId]) throw new SetAside('STATE_STALE')
    }
    // A full read stops at the first entry sealed under a version no longer held.
    for (const ckv of body.ckvs)
      if (!(await sync.holdsContentKey(ckv))) throw new SetAside('STATE_KEY_UNAVAILABLE')
  }

  /** Records what a read up to `pulled.cursor` added; `keyring` is the one it opened entries with. */
  function apply(
    pulled: Pick<DeviceSyncPull, 'entries' | 'rejected' | 'sealed' | 'cursor'>,
    keyring: AuthorizedSenderKeyring | undefined
  ) {
    if (!keyring) {
      unkeepable = true
      return
    }
    const facts = factsOf(keyring)
    const status = facts.status
    // Anything held was opened under each author's recorded revocation; a change makes it stale.
    for (const [keyId, revokedAt] of authors) if (status.get(keyId) !== revokedAt) unkeepable = true
    if (primarySigningKeyId !== undefined && primarySigningKeyId !== facts.authority)
      unkeepable = true
    if (rejected.length > 0 && keyringRevision !== keyring.revision) unkeepable = true
    primarySigningKeyId = facts.authority
    keyringRevision = keyring.revision
    for (const sealed of pulled.sealed) ckvs.add(sealed.ckv)
    for (const entry of pulled.entries) {
      const list = items.get(entry.itemId)
      if (list) list.push(entry)
      else items.set(entry.itemId, [entry])
      touched.add(entry.itemId)
      if (!authors.has(entry.authorKeyId))
        authors.set(entry.authorKeyId, status.get(entry.authorKeyId) ?? null)
      if ((lastWrite.get(entry.authorKeyId) ?? -1) < entry.hlc.wallMs)
        lastWrite.set(entry.authorKeyId, entry.hlc.wallMs)
    }
    rejected = [...rejected, ...pulled.rejected]
    cursor = pulled.cursor
  }

  function keptBody(): Body {
    for (const itemId of touched) items.set(itemId, compactSyncedEntries(items.get(itemId)!))
    touched.clear()
    const entries = [...items.values()].flat()
    const vouchedIds: string[] = []
    for (const entry of entries) if (vouched.has(entry.entryId)) vouchedIds.push(entry.entryId)
    return {
      format: FORMAT,
      version: VERSION,
      controlPlaneWorkspaceId: input.binding.controlPlaneWorkspaceId,
      selfKeyId: input.binding.selfKeyId,
      primarySigningKeyId: primarySigningKeyId!,
      keyringRevision,
      cursor,
      ckvs: [...ckvs].toSorted((left, right) => left - right),
      authors: Object.fromEntries(authors),
      lastWrite: Object.fromEntries(lastWrite),
      rejected,
      vouched: vouchedIds,
      entries,
    }
  }

  // How long the last save held the main thread (compacting and serializing; the write is not).
  let lastSaveMs = 0

  function save() {
    timer = undefined
    if (unkeepable || primarySigningKeyId === undefined) return
    const started = performance.now()
    const chunks = serialize(keptBody())
    lastSaveMs = performance.now() - started
    writer.write(chunks)
  }

  function scheduleSave() {
    if (timer !== undefined || unkeepable) return
    // A large state is saved less often, so saving costs the shell at most about 1% of its time;
    // what was read since is read again by the next launch if it stops first.
    timer = setTimeout(save, Math.max(saveDelayMs, lastSaveMs * SAVE_COST_FACTOR))
    // A pending save never keeps the shell running; the next launch reads a little more instead.
    if (typeof timer === 'object' && 'unref' in timer) timer.unref()
  }

  return {
    fold: (opened) => sync.fold(opened),
    getObject: (ref) => sync.getObject(ref),
    ...(sync.usage ? { usage: () => sync.usage!() } : {}),
    ...(sync.pending ? { pending: () => sync.pending!() } : {}),

    async restore() {
      reset()
      let text: string
      try {
        text = await readFile(input.statePath, 'utf8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new SetAside('STATE_NONE')
        input.log('SYNC_LIBRARY_STATE_UNREADABLE')
        throw error
      }
      let kept: Body
      try {
        kept = parse(text)
        await validate(kept)
      } catch (error) {
        input.log(
          error instanceof SetAside ? `SYNC_LIBRARY_${error.message}` : 'SYNC_LIBRARY_STATE_INVALID'
        )
        throw error
      }
      for (const entry of kept.entries) {
        const list = items.get(entry.itemId)
        if (list) list.push(entry)
        else items.set(entry.itemId, [entry])
      }
      cursor = kept.cursor
      ckvs = new Set(kept.ckvs)
      authors = new Map(Object.entries(kept.authors))
      lastWrite = new Map(Object.entries(kept.lastWrite))
      rejected = kept.rejected
      vouched = new Set(kept.vouched)
      primarySigningKeyId = kept.primarySigningKeyId
      keyringRevision = kept.keyringRevision
      return {
        entries: kept.entries,
        rejected: kept.rejected,
        cursor: kept.cursor,
        waitingForKey: false,
        sealed: [],
        lastWrite: kept.lastWrite,
      }
    },

    async pull(afterSeq) {
      const pulled = await sync.pull(afterSeq)
      const keyring = lastKeyring
      // An adopted checkpoint replaces everything held: its heads, then the tail after it. So does
      // the log after the copy was deleted, with no heads.
      if (pulled.base || pulled.erased) {
        reset()
        unkeepable = false
        const base = pulled.base
        for (const head of base?.heads ?? []) {
          const list = items.get(head.itemId)
          if (list) list.push(head)
          else items.set(head.itemId, [head])
          touched.add(head.itemId)
          vouched.add(head.entryId)
          if ((lastWrite.get(head.authorKeyId) ?? -1) < head.hlc.wallMs)
            lastWrite.set(head.authorKeyId, head.hlc.wallMs)
        }
        if (base) ckvs.add(base.checkpoint.ckv)
        apply(pulled, keyring)
        scheduleSave()
        return pulled
      }
      // A read from past what is held leaves a gap: nothing more is kept this run.
      if (afterSeq > cursor) unkeepable = true
      // A read that overlaps what is held (two refreshes at once) adds only what is past it.
      else if (pulled.cursor > cursor) {
        const fresh = pulled.sealed.filter((entry) => entry.seq > cursor)
        const ids = new Set(fresh.map((entry) => entry.entryId))
        apply(
          {
            entries: pulled.entries.filter((entry) => ids.has(entry.entryId)),
            rejected: pulled.rejected.filter((entry) => entry.seq > cursor),
            sealed: fresh,
            cursor: pulled.cursor,
          },
          keyring
        )
        scheduleSave()
      }
      return pulled
    },

    /** Writes what is held now, if it may be kept, and waits until it is on disk. */
    async flush() {
      if (timer !== undefined) clearTimeout(timer)
      save()
      await writer.idle()
    },
  }
}
