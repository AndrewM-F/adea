import { isSidebarGroupMode } from '@adea-ai/types'
import { browserStorage, type PersistedStorage, type WorkspaceState } from '@adea-ai/state'

import { isComposerKeepKey } from './composer-keep'

export type PersistedWorkspaceState = Pick<
  WorkspaceState,
  | 'activeSurface'
  | 'collapsedProjectIds'
  | 'drafts'
  | 'selectedAgentId'
  | 'selectedChannelId'
  | 'selectedProjectId'
  | 'selectedTaskId'
  | 'selectedWorkspaceId'
  | 'sidebarGroupBy'
  | 'threadRootMessageId'
>

export type WorkspacePersistenceOwner = Readonly<{
  kind: 'device-local' | 'principal'
  id: string
}>

export type DraftVersion = Readonly<{ clock: number; writerId: string }>
export type DraftCandidate = Readonly<{ value: string; version: DraftVersion }>
export type WorkspaceDraftConflicts = Readonly<Record<string, readonly DraftCandidate[]>>

export type WorkspacePersistenceProblem =
  | 'storage-unavailable'
  | 'storage-read-failed'
  | 'session-only'
  | 'storage-write-failed'
  | 'storage-cleanup-failed'
  | 'record-limit'

export type WorkspacePersistenceStatus = Readonly<{
  conflicts: WorkspaceDraftConflicts
  problem?: WorkspacePersistenceProblem
  recordCount: number
}>

type StoredWorkspaceRecord = Readonly<{
  schemaVersion: 1
  owner: WorkspacePersistenceOwner
  writerId: string
  revision: number
  updatedAt: number
  state: PersistedWorkspaceState
  draftVersions: Readonly<Record<string, DraftVersion>>
  draftConflicts: WorkspaceDraftConflicts
}>

export type WorkspacePersistenceSnapshot = Readonly<{
  state: PersistedWorkspaceState
  draftVersions: Readonly<Record<string, DraftVersion>>
  draftCandidates: Readonly<Record<string, readonly DraftCandidate[]>>
  conflicts: WorkspaceDraftConflicts
  maxDraftClock: number
  records: readonly Readonly<{ key: string; value: StoredWorkspaceRecord }>[]
  problem?: WorkspacePersistenceProblem
}>

export type WorkspacePersistenceWriteResult = WorkspacePersistenceStatus &
  Readonly<{ saved: boolean }>

type WorkspacePersistenceWriter = (
  state: PersistedWorkspaceState
) => WorkspacePersistenceWriteResult

type MutablePersistedWorkspaceState = {
  -readonly [K in keyof PersistedWorkspaceState]: PersistedWorkspaceState[K]
}

const STORAGE_KEY_PREFIX = 'adea:conventional-workspace:v3'
/** Retained ownerless data stays quarantined; account-scoped code must not read or mutate it. */
export const LEGACY_WORKSPACE_STORAGE_KEY = 'adea:conventional-workspace:v2'
export const MAX_WORKSPACE_PERSISTENCE_RECORDS = 64
/** Begins the key of what a Roam draft keeps beside its text (roam/unsent.ts): no text to show. */
export const ROAM_BESIDE_DRAFT = 'roam-beside:'

const ACTIVE_SURFACES = new Set(['agents', 'conversation', 'synced', 'tasks'])
const NULLABLE_ID_FIELDS = [
  'selectedAgentId',
  'selectedChannelId',
  'selectedProjectId',
  'selectedTaskId',
  'selectedWorkspaceId',
  'threadRootMessageId',
] as const
const NULLABLE_ID_FIELD_SET = new Set<string>(NULLABLE_ID_FIELDS)
const QUARANTINE_MARKER = ':quarantine:'

const EMPTY_PERSISTED_STATE: PersistedWorkspaceState = {
  activeSurface: 'agents',
  collapsedProjectIds: [],
  drafts: {},
  selectedAgentId: null,
  selectedChannelId: null,
  selectedProjectId: null,
  selectedTaskId: null,
  selectedWorkspaceId: null,
  sidebarGroupBy: {},
  threadRootMessageId: null,
}

type StorageWithKeys = PersistedStorage & Partial<Pick<Storage, 'key' | 'length'>>

type CachedReadEntry =
  | Readonly<{ raw: string; kind: 'corrupt' }>
  | Readonly<{ raw: string; kind: 'invalid' }>
  | Readonly<{
      raw: string
      kind: 'valid'
      record: StoredWorkspaceRecord
      whole: boolean
    }>

/**
 * A per-owner read cache for one storage area: raw record texts are kept beside their validated
 * records so a save only parses and validates records that actually changed, and an unchanged
 * save reuses the whole derived snapshot instead of rebuilding it.
 */
export type WorkspacePersistenceReadCache = {
  storage?: PersistedStorage
  prefix?: string
  ownerKind?: WorkspacePersistenceOwner['kind']
  ownerId?: string
  entries: Map<string, CachedReadEntry>
  snapshot?: WorkspacePersistenceSnapshot
}

export function createWorkspacePersistenceReadCache(): WorkspacePersistenceReadCache {
  return { entries: new Map() }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function ownerToken(owner: WorkspacePersistenceOwner): string | undefined {
  if (!owner.id.trim()) return undefined
  return JSON.stringify([owner.kind, owner.id])
}

function storagePrefix(owner: WorkspacePersistenceOwner): string {
  const token = ownerToken(owner)
  if (!token) throw new Error('workspace persistence owner is empty')
  return `${STORAGE_KEY_PREFIX}:${encodeURIComponent(token)}`
}

export function workspacePersistenceRecordPrefix(owner: WorkspacePersistenceOwner): string {
  return `${storagePrefix(owner)}:record:`
}

export function workspacePersistenceOwnerKey(owner: WorkspacePersistenceOwner): string {
  return storagePrefix(owner)
}

export function workspacePersistenceRecordKey(
  owner: WorkspacePersistenceOwner,
  writerId: string,
  revision: number
): string {
  return `${workspacePersistenceRecordPrefix(owner)}${encodeURIComponent(writerId)}:${revision}`
}

function allStrings(entries: readonly unknown[]): boolean {
  for (let index = 0; index < entries.length; index += 1)
    if (typeof entries[index] !== 'string') return false
  return true
}

/** Validates persisted workspace state before it reaches the Solid store. */
export function validatePersistedState(
  parsed: unknown
): Partial<PersistedWorkspaceState> | undefined {
  if (!isRecord(parsed)) return undefined
  const candidate = parsed
  const restored: Partial<PersistedWorkspaceState> = {}

  if ('activeSurface' in candidate) {
    if (
      typeof candidate.activeSurface !== 'string' ||
      !ACTIVE_SURFACES.has(candidate.activeSurface)
    )
      return undefined
    restored.activeSurface = candidate.activeSurface as PersistedWorkspaceState['activeSurface']
  }
  if ('collapsedProjectIds' in candidate) {
    const ids = candidate.collapsedProjectIds
    if (!Array.isArray(ids) || !allStrings(ids)) return undefined
    restored.collapsedProjectIds = ids as readonly string[]
  }
  if ('drafts' in candidate) {
    const drafts = candidate.drafts
    if (!isRecord(drafts)) return undefined
    const draftKeys = Object.keys(drafts)
    for (const key of draftKeys) if (typeof drafts[key] !== 'string') return undefined
    restored.drafts = drafts as Readonly<Record<string, string>>
  }
  if ('sidebarGroupBy' in candidate) {
    const groupBy = candidate.sidebarGroupBy
    if (!isRecord(groupBy)) return undefined
    const workspaceKeys = Object.keys(groupBy)
    for (const key of workspaceKeys) if (!isSidebarGroupMode(groupBy[key])) return undefined
    restored.sidebarGroupBy = groupBy as PersistedWorkspaceState['sidebarGroupBy']
  }
  for (const field of NULLABLE_ID_FIELDS) {
    if (!(field in candidate)) continue
    const value = candidate[field]
    if (value !== null && typeof value !== 'string') return undefined
    restored[field] = value
  }
  return restored
}

function validDraftVersion(value: unknown): value is DraftVersion {
  return (
    isRecord(value) &&
    Number.isSafeInteger(value.clock) &&
    (value.clock as number) >= 0 &&
    typeof value.writerId === 'string' &&
    value.writerId.length > 0
  )
}

/**
 * The parts of a record's state that read, when the state as a whole does not: a value this version
 * does not know (a newer version's surface or grouping) must not take the drafts beside it away.
 */
function readablePersistedState(parsed: unknown): Partial<PersistedWorkspaceState> | undefined {
  if (!isRecord(parsed)) return undefined
  const restored: Partial<PersistedWorkspaceState> = {}
  for (const [field, value] of Object.entries(parsed)) {
    if (field === 'drafts') {
      if (!isRecord(value)) continue
      const filtered: Record<string, string> = {}
      for (const channelId of Object.keys(value)) {
        const text = value[channelId]
        if (typeof text !== 'string') continue
        if (channelId === '__proto__')
          Object.defineProperty(filtered, channelId, {
            value: text,
            enumerable: true,
            configurable: true,
            writable: true,
          })
        else filtered[channelId] = text
      }
      restored.drafts = filtered
      continue
    }
    switch (field) {
      case 'activeSurface':
        if (typeof value === 'string' && ACTIVE_SURFACES.has(value))
          restored.activeSurface = value as PersistedWorkspaceState['activeSurface']
        break
      case 'collapsedProjectIds':
        if (Array.isArray(value) && allStrings(value))
          restored.collapsedProjectIds = value as readonly string[]
        break
      case 'sidebarGroupBy':
        if (isRecord(value)) {
          const keys = Object.keys(value)
          let valid = true
          for (const key of keys)
            if (!isSidebarGroupMode(value[key])) {
              valid = false
              break
            }
          if (valid) restored.sidebarGroupBy = value as PersistedWorkspaceState['sidebarGroupBy']
        }
        break
      default:
        if (NULLABLE_ID_FIELD_SET.has(field) && (value === null || typeof value === 'string')) {
          ;(restored as Record<string, unknown>)[field] = value
        }
    }
  }
  return restored
}

function validateDraftVersions(value: unknown): Readonly<Record<string, DraftVersion>> | undefined {
  if (!isRecord(value)) return undefined
  const versions: Record<string, DraftVersion> = {}
  for (const channelId of Object.keys(value)) {
    const version = value[channelId]
    if (!validDraftVersion(version)) return undefined
    versions[channelId] = { clock: version.clock, writerId: version.writerId }
  }
  return versions
}

function validateDraftConflicts(value: unknown): WorkspaceDraftConflicts | undefined {
  if (!isRecord(value)) return undefined
  const conflicts: Record<string, readonly DraftCandidate[]> = {}
  for (const channelId of Object.keys(value)) {
    const entries = value[channelId]
    if (!Array.isArray(entries)) return undefined
    const candidates: DraftCandidate[] = []
    for (const entry of entries) {
      if (!isRecord(entry) || typeof entry.value !== 'string' || !validDraftVersion(entry.version))
        return undefined
      candidates.push({
        value: entry.value,
        version: { clock: entry.version.clock, writerId: entry.version.writerId },
      })
    }
    if (candidates.length < 2) return undefined
    conflicts[channelId] = candidates
  }
  return conflicts
}

function validateStoredRecord(
  parsed: unknown,
  expectedOwner: WorkspacePersistenceOwner
): Readonly<{ record: StoredWorkspaceRecord; whole: boolean }> | undefined {
  if (!isRecord(parsed) || parsed.schemaVersion !== 1 || !isRecord(parsed.owner)) return undefined
  if (
    parsed.owner.kind !== expectedOwner.kind ||
    parsed.owner.id !== expectedOwner.id ||
    typeof parsed.writerId !== 'string' ||
    !parsed.writerId ||
    !Number.isSafeInteger(parsed.revision) ||
    (parsed.revision as number) < 1 ||
    !Number.isFinite(parsed.updatedAt)
  )
    return undefined
  const wholeState = validatePersistedState(parsed.state)
  const state = wholeState ?? readablePersistedState(parsed.state)
  if (!state) return undefined
  // Without its version a draft counts as written when its record was.
  const draftVersions = validateDraftVersions(parsed.draftVersions)
  const draftConflicts = validateDraftConflicts(parsed.draftConflicts)
  return {
    whole: Boolean(wholeState && draftVersions && draftConflicts),
    record: {
      schemaVersion: 1,
      owner: expectedOwner,
      writerId: parsed.writerId,
      revision: parsed.revision as number,
      updatedAt: parsed.updatedAt as number,
      state: { ...EMPTY_PERSISTED_STATE, ...state },
      draftVersions: draftVersions ?? {},
      draftConflicts: draftConflicts ?? {},
    },
  }
}

function compareDraftVersion(left: DraftVersion, right: DraftVersion): number {
  if (left.clock !== right.clock) return left.clock - right.clock
  return left.writerId.localeCompare(right.writerId)
}

function compareRecord(left: StoredWorkspaceRecord, right: StoredWorkspaceRecord): number {
  if (left.updatedAt !== right.updatedAt) return left.updatedAt - right.updatedAt
  const writer = left.writerId.localeCompare(right.writerId)
  return writer || left.revision - right.revision
}

type MergedChannel = Readonly<{
  winner: DraftCandidate
  candidates: readonly DraftCandidate[]
  conflict: boolean
  maxClock: number
}>

/**
 * Resolves one channel's candidates: identical versions collapse, each writer keeps only its
 * highest clock, and the newest candidate wins. A single candidate (the common case) takes a
 * zero-allocation path.
 */
function mergeChannelCandidates(values: readonly DraftCandidate[]): MergedChannel | undefined {
  if (values.length === 0) return undefined
  if (values.length === 1) {
    const candidate = values[0]!
    return {
      winner: candidate,
      candidates: [candidate],
      conflict: false,
      maxClock: candidate.version.clock,
    }
  }
  if (values.length === 2) {
    const first = values[0]!
    const second = values[1]!
    const firstClock = first.version.clock
    const secondClock = second.version.clock
    const sameWriter = first.version.writerId === second.version.writerId
    if (firstClock === secondClock && sameWriter && first.value === second.value) {
      return {
        winner: second,
        candidates: [second],
        conflict: false,
        maxClock: secondClock,
      }
    }
    if (sameWriter && firstClock !== secondClock) {
      const winner = firstClock > secondClock ? first : second
      return {
        winner,
        candidates: [winner],
        conflict: false,
        maxClock: firstClock > secondClock ? firstClock : secondClock,
      }
    }
    const versionOrder = compareDraftVersion(first.version, second.version)
    const order = versionOrder || first.value.localeCompare(second.value)
    const candidates = order <= 0 ? [first, second] : [second, first]
    const winner = order <= 0 ? second : first
    return {
      winner,
      candidates,
      conflict: first.value !== second.value,
      maxClock: Math.max(firstClock, secondClock),
    }
  }

  const unique = new Map<string, DraftCandidate>()
  for (const candidate of values) {
    const { clock, writerId } = candidate.version
    // Length-prefixed tuple: injective without JSON-escaping the whole draft text.
    const key = `${clock}:${writerId.length}:${writerId}:${candidate.value}`
    unique.set(key, candidate)
  }

  const latestByWriter = new Map<string, { clock: number; items: DraftCandidate[] }>()
  let maxClock = 0
  for (const candidate of unique.values()) {
    const { clock, writerId } = candidate.version
    if (clock > maxClock) maxClock = clock
    const prior = latestByWriter.get(writerId)
    if (!prior || clock > prior.clock) latestByWriter.set(writerId, { clock, items: [candidate] })
    else if (clock === prior.clock) prior.items.push(candidate)
  }

  const all: DraftCandidate[] = []
  for (const prior of latestByWriter.values()) {
    for (const candidate of prior.items) all.push(candidate)
  }
  all.sort((left, right) => {
    const version = compareDraftVersion(left.version, right.version)
    return version || left.value.localeCompare(right.value)
  })
  const winner = all[all.length - 1]!
  let conflict = false
  for (const candidate of all)
    if (candidate.value !== winner.value) {
      conflict = true
      break
    }
  return { winner, candidates: all, conflict, maxClock }
}

function mergeRecordCandidates(
  records: readonly Readonly<{ key: string; value: StoredWorkspaceRecord }>[]
): Readonly<{
  drafts: Readonly<Record<string, string>>
  versions: Readonly<Record<string, DraftVersion>>
  candidates: Readonly<Record<string, readonly DraftCandidate[]>>
  conflicts: WorkspaceDraftConflicts
  maxClock: number
}> {
  const gathered = new Map<string, DraftCandidate[]>()
  for (const { value: record } of records) {
    const fallbackClock = Math.max(0, Math.trunc(record.updatedAt))
    const draftVersions = record.draftVersions
    for (const channelId of Object.keys(record.state.drafts)) {
      let candidates = gathered.get(channelId)
      if (!candidates) gathered.set(channelId, (candidates = []))
      candidates.push({
        value: record.state.drafts[channelId]!,
        version: draftVersions[channelId] ?? { clock: fallbackClock, writerId: record.writerId },
      })
    }
    for (const channelId of Object.keys(record.draftConflicts)) {
      let candidates = gathered.get(channelId)
      if (!candidates) gathered.set(channelId, (candidates = []))
      for (const entry of record.draftConflicts[channelId]!) candidates.push(entry)
    }
  }

  const drafts: Record<string, string> = {}
  const versions: Record<string, DraftVersion> = {}
  const candidates: Record<string, readonly DraftCandidate[]> = {}
  const conflicts: Record<string, readonly DraftCandidate[]> = {}
  let maxClock = 0
  for (const [channelId, values] of gathered) {
    const merged = mergeChannelCandidates(values)
    if (!merged) continue
    if (merged.maxClock > maxClock) maxClock = merged.maxClock
    drafts[channelId] = merged.winner.value
    versions[channelId] = merged.winner.version
    candidates[channelId] = merged.candidates
    if (merged.conflict) conflicts[channelId] = merged.candidates
  }
  return { drafts, versions, candidates, conflicts, maxClock }
}

/**
 * The conflicts this window takes part in: channels where it wrote one of the copies. Copies two
 * other windows left behind (a closed window, an earlier launch) are not an edit made here, so a
 * window that opens (a pop-out) or has not touched the channel shows no conflict for them.
 */
export function conflictsInvolving(
  conflicts: WorkspaceDraftConflicts,
  writerId: string
): WorkspaceDraftConflicts {
  const entries = Object.entries(conflicts)
  let involved: Record<string, readonly DraftCandidate[]> | undefined
  for (let index = 0; index < entries.length; index += 1) {
    const [key, candidates] = entries[index]!
    const included =
      !isComposerKeepKey(key) &&
      !key.startsWith(ROAM_BESIDE_DRAFT) &&
      candidates.some(({ version }) => version.writerId === writerId)
    if (included) {
      if (involved) involved[key] = candidates
      continue
    }
    if (!involved) {
      involved = {}
      for (let prior = 0; prior < index; prior += 1) {
        const [priorKey, priorCandidates] = entries[prior]!
        involved[priorKey] = priorCandidates
      }
    }
  }
  return involved ?? conflicts
}

function ownedStorageKeys(
  storage: PersistedStorage,
  prefix: string
): {
  keys: string[]
  problem?: WorkspacePersistenceProblem
} {
  const enumerable = storage as StorageWithKeys
  try {
    if (typeof enumerable.key !== 'function') return { keys: [], problem: 'storage-read-failed' }
    const length = enumerable.length
    if (typeof length !== 'number') return { keys: [], problem: 'storage-read-failed' }
    const keys: string[] = []
    for (let index = 0; index < length; index += 1) {
      const key = enumerable.key(index)
      if (key && key.startsWith(prefix) && !key.includes(QUARANTINE_MARKER)) keys.push(key)
    }
    return { keys }
  } catch {
    return { keys: [], problem: 'storage-read-failed' }
  }
}

function ensureQuarantined(storage: PersistedStorage, key: string, raw: string): void {
  const quarantineKey = `${key}:quarantine:v1`
  try {
    if (storage.getItem(quarantineKey) === raw) return
    storage.setItem(quarantineKey, raw)
  } catch {
    // Storage that refuses the copy still holds the value until the next save.
  }
}

function parseStoredEntry(
  storage: PersistedStorage,
  key: string,
  raw: string,
  expectedOwner: WorkspacePersistenceOwner
): CachedReadEntry {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    // Corruption: keep the exact bytes for recovery, never delete them.
    ensureQuarantined(storage, key, raw)
    return { raw, kind: 'corrupt' }
  }

  let validated: Readonly<{ record: StoredWorkspaceRecord; whole: boolean }> | undefined
  try {
    validated = validateStoredRecord(parsed, expectedOwner)
  } catch {
    validated = undefined
  }
  if (!validated) return { raw, kind: 'invalid' }
  // The next save prunes the records it read, so what this one could not take is copied first.
  if (!validated.whole) ensureQuarantined(storage, key, raw)
  return { raw, kind: 'valid', record: validated.record, whole: validated.whole }
}

function latestStoredRecord(
  records: readonly Readonly<{ key: string; value: StoredWorkspaceRecord }>[]
): Readonly<{ key: string; value: StoredWorkspaceRecord }> | undefined {
  let latest: Readonly<{ key: string; value: StoredWorkspaceRecord }> | undefined
  for (const candidate of records) {
    if (!latest || compareRecord(candidate.value, latest.value) >= 0) latest = candidate
  }
  return latest
}

function snapshotFromRecords(
  records: readonly Readonly<{ key: string; value: StoredWorkspaceRecord }>[],
  problem?: WorkspacePersistenceProblem
): WorkspacePersistenceSnapshot {
  const latest = latestStoredRecord(records)
  const merged = mergeRecordCandidates(records)
  const state = {
    ...(latest?.value.state ?? EMPTY_PERSISTED_STATE),
    drafts: merged.drafts,
  }
  return {
    state,
    draftVersions: merged.versions,
    draftCandidates: merged.candidates,
    conflicts: merged.conflicts,
    maxDraftClock: merged.maxClock,
    records,
    ...(problem ? { problem } : {}),
  }
}

type SnapshotRead = Readonly<{
  snapshot: WorkspacePersistenceSnapshot
  reused: boolean
}>

function readWorkspacePersistenceSnapshotInternal(
  storage: PersistedStorage | undefined,
  owner: WorkspacePersistenceOwner,
  cache: WorkspacePersistenceReadCache | undefined
): SnapshotRead {
  if (!storage) {
    return {
      snapshot: {
        state: EMPTY_PERSISTED_STATE,
        draftVersions: {},
        draftCandidates: {},
        conflicts: {},
        maxDraftClock: 0,
        records: [],
        problem: 'storage-unavailable',
      },
      reused: false,
    }
  }
  let prefix: string
  if (
    cache &&
    cache.storage === storage &&
    cache.ownerKind === owner.kind &&
    cache.ownerId === owner.id &&
    cache.prefix
  ) {
    prefix = cache.prefix
  } else {
    prefix = workspacePersistenceRecordPrefix(owner)
    if (
      cache &&
      (cache.storage !== storage || cache.ownerKind !== owner.kind || cache.ownerId !== owner.id)
    ) {
      cache.entries = new Map()
      cache.snapshot = undefined
    }
    if (cache) {
      cache.storage = storage
      cache.prefix = prefix
      cache.ownerKind = owner.kind
      cache.ownerId = owner.id
    }
  }
  const entries = cache?.entries
  const listed = ownedStorageKeys(storage, prefix)
  if (listed.problem) {
    if (cache) cache.snapshot = undefined
    return {
      snapshot: {
        state: { ...EMPTY_PERSISTED_STATE, drafts: {} },
        draftVersions: {},
        draftCandidates: {},
        conflicts: {},
        maxDraftClock: 0,
        records: [],
        problem: 'storage-read-failed',
      },
      reused: false,
    }
  }

  let readFailed = false
  let failedKeys: Set<string> | undefined
  const uncachedRecords: Array<{ key: string; value: StoredWorkspaceRecord }> = []
  for (const key of listed.keys) {
    let raw: string | null
    try {
      raw = storage.getItem(key)
    } catch {
      readFailed = true
      ;(failedKeys ??= new Set()).add(key)
      continue
    }
    if (raw === null) {
      entries?.delete(key)
      continue
    }
    const cached = entries?.get(key)
    let entry: CachedReadEntry
    if (cached && cached.raw === raw) {
      entry = cached
      if (entry.kind === 'corrupt' || (entry.kind === 'valid' && !entry.whole))
        ensureQuarantined(storage, key, raw)
    } else {
      entry = parseStoredEntry(storage, key, raw, owner)
      entries?.set(key, entry)
    }
    if (!entries && entry.kind === 'valid') uncachedRecords.push({ key, value: entry.record })
  }

  if (entries) {
    for (const key of entries.keys()) if (!listed.keys.includes(key)) entries.delete(key)
  }

  const cachedSnapshot = cache?.snapshot
  if (cache && entries && cachedSnapshot && !readFailed) {
    const snapshotRecords = cachedSnapshot.records
    let recordIndex = 0
    let matches = true
    for (const key of listed.keys) {
      const entry = entries.get(key)
      if (!entry) {
        matches = false
        break
      }
      if (entry.kind === 'valid') {
        const record = snapshotRecords[recordIndex]
        if (!record || record.key !== key || record.value !== entry.record) {
          matches = false
          break
        }
        recordIndex += 1
      }
    }
    if (matches && recordIndex === snapshotRecords.length)
      return { snapshot: cachedSnapshot, reused: true }
  }

  const records: Array<{ key: string; value: StoredWorkspaceRecord }> = []
  if (entries) {
    for (const key of listed.keys) {
      if (failedKeys?.has(key)) continue
      const entry = entries.get(key)
      if (entry?.kind === 'valid') records.push({ key, value: entry.record })
    }
  } else {
    records.push(...uncachedRecords)
  }
  const snapshot = snapshotFromRecords(records, readFailed ? 'storage-read-failed' : undefined)
  if (cache) cache.snapshot = readFailed ? undefined : snapshot
  return { snapshot, reused: false }
}

/** Reads only records owned by this identity. The v2 key is deliberately never consulted. */
export function readWorkspacePersistenceSnapshot(
  storage: PersistedStorage | undefined,
  owner: WorkspacePersistenceOwner
): WorkspacePersistenceSnapshot {
  return readWorkspacePersistenceSnapshotInternal(storage, owner, undefined).snapshot
}

/** Same read, reusing parsed records and an unchanged snapshot from a writer/session cache. */
export function readWorkspacePersistenceSnapshotCached(
  storage: PersistedStorage | undefined,
  owner: WorkspacePersistenceOwner,
  cache: WorkspacePersistenceReadCache
): WorkspacePersistenceSnapshot {
  return readWorkspacePersistenceSnapshotInternal(storage, owner, cache).snapshot
}

function currentDraftUpdates(
  previous: Readonly<Record<string, string>>,
  nextKeys: readonly string[],
  next: Readonly<Record<string, string>>
): Array<readonly [string, string]> {
  const updates: Array<readonly [string, string]> = []
  for (const channelId of nextKeys) {
    const value = next[channelId]!
    if (previous[channelId] !== value) updates.push([channelId, value])
  }
  return updates
}

function sameStringMap(
  left: Readonly<Record<string, string>>,
  right: Readonly<Record<string, string>>
): boolean {
  if (left === right) return true
  const leftKeys = Object.keys(left)
  if (leftKeys.length !== Object.keys(right).length) return false
  for (const key of leftKeys)
    if (!Object.hasOwn(right, key) || left[key] !== right[key]) return false
  return true
}

/** Compares the persisted fields whose updates are not already tracked by `previousDrafts`. */
function samePersistedStateExceptDrafts(
  left: PersistedWorkspaceState,
  right: PersistedWorkspaceState
): boolean {
  if (
    left.activeSurface !== right.activeSurface ||
    left.selectedAgentId !== right.selectedAgentId ||
    left.selectedChannelId !== right.selectedChannelId ||
    left.selectedProjectId !== right.selectedProjectId ||
    left.selectedTaskId !== right.selectedTaskId ||
    left.selectedWorkspaceId !== right.selectedWorkspaceId ||
    left.threadRootMessageId !== right.threadRootMessageId
  )
    return false
  const leftCollapsed = left.collapsedProjectIds
  const rightCollapsed = right.collapsedProjectIds
  if (leftCollapsed !== rightCollapsed) {
    if (leftCollapsed.length !== rightCollapsed.length) return false
    for (let index = 0; index < leftCollapsed.length; index += 1)
      if (leftCollapsed[index] !== rightCollapsed[index]) return false
  }
  return sameStringMap(left.sidebarGroupBy, right.sidebarGroupBy)
}

/**
 * Creates one writer for a mounted browser document. Each save publishes a
 * fresh owner-scoped snapshot key before pruning the exact immutable records it
 * read. A concurrent tab either wrote before that scan (and is included) or
 * writes a different key afterward (and is not pruned). No read/modify/write
 * operation shares a mutable key across tabs.
 */
function candidateVersionKey(version: DraftVersion): string {
  return `${version.writerId}\u0000${version.clock}`
}

export function createWorkspacePersistenceWriter(
  storage: PersistedStorage | undefined,
  owner: WorkspacePersistenceOwner,
  writerId: string,
  initialDrafts: Readonly<Record<string, string>>,
  options: Readonly<{
    now?: () => number
    maxRecords?: number
    readCache?: WorkspacePersistenceReadCache
    initialSnapshot?: WorkspacePersistenceSnapshot
  }> = {}
): WorkspacePersistenceWriter {
  const now = options.now ?? Date.now
  const maxRecords = options.maxRecords ?? MAX_WORKSPACE_PERSISTENCE_RECORDS
  let previousDrafts = { ...initialDrafts }
  let previousDraftCount = Object.keys(initialDrafts).length
  let previousState: PersistedWorkspaceState | undefined
  // Every candidate stored when this writer starts is a draft its session restored and showed (the
  // newest one wins). Editing that draft replaces them: they are this tab's past, not another tab's
  // edit. Without this, each launch is a new writer, and the draft a closed window left behind
  // stayed a "conflict" with every later edit of the same channel, forever.
  // Only a channel whose stored newest draft is the one this writer was given counts.
  const restored = new Set<string>()
  let cache: WorkspacePersistenceReadCache | undefined
  if (storage) {
    cache = options.readCache ?? createWorkspacePersistenceReadCache()
    const stored =
      options.initialSnapshot ??
      readWorkspacePersistenceSnapshotInternal(storage, owner, cache).snapshot
    for (const [channelId, candidates] of Object.entries(stored.draftCandidates)) {
      if (initialDrafts[channelId] === undefined) continue
      if (stored.state.drafts[channelId] !== initialDrafts[channelId]) continue
      for (const { version } of candidates) restored.add(candidateVersionKey(version))
    }
  }
  let revision = 0
  let logicalClock = 0
  let cleanupFailed = false
  let lastWrittenRecord: StoredWorkspaceRecord | undefined

  const persist = ((state: PersistedWorkspaceState) => {
    if (!storage)
      return {
        saved: false,
        problem: 'storage-unavailable',
        conflicts: {},
        recordCount: 0,
      }

    const read = readWorkspacePersistenceSnapshotInternal(storage, owner, cache)
    const current = read.snapshot
    if (current.problem === 'storage-read-failed')
      return {
        saved: false,
        problem: 'storage-read-failed',
        conflicts: current.conflicts,
        recordCount: current.records.length,
      }
    if (
      current.records.length > maxRecords ||
      (cleanupFailed && current.records.length >= maxRecords)
    )
      return {
        saved: false,
        problem: 'record-limit',
        conflicts: current.conflicts,
        recordCount: current.records.length,
      }

    const nextDraftKeys = Object.keys(state.drafts)
    const updates = currentDraftUpdates(previousDrafts, nextDraftKeys, state.drafts)
    // An unchanged save that still points at the single whole record it derived from needs
    // neither a new immutable record nor a rebuild of its merged drafts.
    const singleRecord = current.records.length === 1 ? current.records[0] : undefined
    const singleEntry = singleRecord ? cache!.entries.get(singleRecord.key) : undefined
    if (
      !cleanupFailed &&
      read.reused &&
      previousState &&
      updates.length === 0 &&
      nextDraftKeys.length === previousDraftCount &&
      singleRecord &&
      singleEntry?.kind === 'valid' &&
      singleEntry.record === lastWrittenRecord &&
      singleEntry.whole &&
      samePersistedStateExceptDrafts(state, previousState)
    )
      return { saved: true, conflicts: current.conflicts, recordCount: 1 }
    let drafts: Readonly<Record<string, string>>
    let versions: Readonly<Record<string, DraftVersion>>
    let draftCandidates: Readonly<Record<string, readonly DraftCandidate[]>>
    let conflicts: WorkspaceDraftConflicts
    let maxClock: number
    if (updates.length === 0) {
      drafts = current.state.drafts
      versions = current.draftVersions
      draftCandidates = current.draftCandidates
      conflicts = current.conflicts
      maxClock = current.maxDraftClock
    } else {
      const nextDrafts: Record<string, string> = { ...current.state.drafts }
      const nextVersions: Record<string, DraftVersion> = { ...current.draftVersions }
      const nextCandidates: Record<string, readonly DraftCandidate[]> = {
        ...current.draftCandidates,
      }
      const nextConflicts: Record<string, readonly DraftCandidate[]> = { ...current.conflicts }
      let conflictOrderChanged = false
      let nextMaxClock = current.maxDraftClock
      for (const [channelId, value] of updates) {
        logicalClock = Math.max(logicalClock + 1, current.maxDraftClock + 1, Math.trunc(now()))
        const existing = current.draftCandidates[channelId] ?? []
        const channelCandidates: DraftCandidate[] = []
        for (const candidate of existing) {
          if (candidate.version.writerId === writerId) continue
          if (restored.has(candidateVersionKey(candidate.version))) continue
          channelCandidates.push(candidate)
        }
        channelCandidates.push({ value, version: { clock: logicalClock, writerId } })
        const mergedChannel = mergeChannelCandidates(channelCandidates)!
        nextDrafts[channelId] = mergedChannel.winner.value
        nextVersions[channelId] = mergedChannel.winner.version
        if (mergedChannel.conflict) {
          nextCandidates[channelId] = mergedChannel.candidates
          if (!Object.hasOwn(nextConflicts, channelId)) conflictOrderChanged = true
          nextConflicts[channelId] = mergedChannel.candidates
        } else {
          // A stored record only carries the winner when the candidates agree, so mirror what a
          // fresh read of that record would derive instead of keeping same-value alternatives.
          nextCandidates[channelId] = [
            { value: mergedChannel.winner.value, version: mergedChannel.winner.version },
          ]
          delete nextConflicts[channelId]
        }
        if (mergedChannel.maxClock > nextMaxClock) nextMaxClock = mergedChannel.maxClock
      }
      drafts = nextDrafts
      versions = nextVersions
      draftCandidates = nextCandidates
      maxClock = nextMaxClock
      if (conflictOrderChanged) {
        const ordered: Record<string, readonly DraftCandidate[]> = {}
        for (const channelId of Object.keys(nextCandidates)) {
          const candidates = nextConflicts[channelId]
          if (candidates) ordered[channelId] = candidates
        }
        conflicts = ordered
      } else {
        conflicts = nextConflicts
      }
    }
    const updatedAt = Math.max(0, Math.trunc(now()))
    // Keep the cached/previous record's nested values independent of a caller that reuses its
    // state object, while the serialized record keeps the same fields and order as before.
    const recordState: MutablePersistedWorkspaceState = { ...state, drafts }
    if (Array.isArray(recordState.collapsedProjectIds))
      recordState.collapsedProjectIds = [...recordState.collapsedProjectIds]
    if (isRecord(recordState.sidebarGroupBy))
      recordState.sidebarGroupBy = { ...recordState.sidebarGroupBy }
    const record: StoredWorkspaceRecord = {
      schemaVersion: 1,
      owner,
      writerId,
      revision: ++revision,
      updatedAt,
      state: recordState,
      draftVersions: versions,
      draftConflicts: conflicts,
    }
    const ownerPrefix = cache?.prefix ?? workspacePersistenceRecordPrefix(owner)
    const newKey = `${ownerPrefix}${encodeURIComponent(writerId)}:${record.revision}`
    let serialized: string
    try {
      serialized = JSON.stringify(record)
      storage.setItem(newKey, serialized)
    } catch {
      return {
        saved: false,
        problem: 'storage-write-failed',
        conflicts: current.conflicts,
        recordCount: current.records.length,
      }
    }

    previousDrafts = { ...state.drafts }
    previousDraftCount = nextDraftKeys.length
    previousState = recordState
    const cachedRecord: StoredWorkspaceRecord = {
      ...record,
      state: { ...EMPTY_PERSISTED_STATE, ...recordState },
    }
    lastWrittenRecord = cachedRecord
    const newEntry: CachedReadEntry = {
      raw: serialized,
      kind: 'valid',
      record: cachedRecord,
      whole: true,
    }
    const entries = cache?.entries
    let cleanupProblem = false
    for (const { key } of current.records) {
      try {
        storage.removeItem(key)
        entries?.delete(key)
      } catch {
        cleanupProblem = true
      }
    }
    cleanupFailed = cleanupProblem
    if (entries) {
      if (!cleanupProblem) {
        entries.clear()
        entries.set(newKey, newEntry)
      } else {
        entries.set(newKey, newEntry)
      }
      if (cache) {
        cache.snapshot = cleanupProblem
          ? undefined
          : {
              state: cachedRecord.state,
              draftVersions: versions,
              draftCandidates,
              conflicts,
              maxDraftClock: maxClock,
              records: [{ key: newKey, value: cachedRecord }],
            }
      }
    }

    return {
      saved: true,
      ...(cleanupProblem ? { problem: 'storage-cleanup-failed' as const } : {}),
      conflicts,
      recordCount: current.records.length + 1 - (cleanupProblem ? 0 : current.records.length),
    }
  }) as WorkspacePersistenceWriter
  return persist
}

export function browserWorkspacePersistenceStorage(): PersistedStorage | undefined {
  return browserStorage()
}

export function emptyPersistedWorkspaceState(): PersistedWorkspaceState {
  return EMPTY_PERSISTED_STATE
}
