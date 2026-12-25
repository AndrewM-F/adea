import { isSidebarGroupMode } from '@adea-ai/types'
import {
  browserStorage,
  readPersisted,
  type PersistedStorage,
  type WorkspaceState,
} from '@adea-ai/state'

import { isComposerKeepKey } from './composer-keep'
import { keepDamagedCopy } from './damaged-copy'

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

/** Validates persisted workspace state before it reaches the Solid store. */
export function validatePersistedState(
  parsed: unknown
): Partial<PersistedWorkspaceState> | undefined {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const candidate = parsed as Record<string, unknown>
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
    if (!Array.isArray(ids) || !ids.every((entry) => typeof entry === 'string')) return undefined
    restored.collapsedProjectIds = ids as readonly string[]
  }
  if ('drafts' in candidate) {
    const drafts = candidate.drafts
    if (
      drafts === null ||
      typeof drafts !== 'object' ||
      Array.isArray(drafts) ||
      !Object.values(drafts as Record<string, unknown>).every((entry) => typeof entry === 'string')
    )
      return undefined
    restored.drafts = drafts as Readonly<Record<string, string>>
  }
  if ('sidebarGroupBy' in candidate) {
    const groupBy = candidate.sidebarGroupBy
    if (
      groupBy === null ||
      typeof groupBy !== 'object' ||
      Array.isArray(groupBy) ||
      !Object.values(groupBy as Record<string, unknown>).every(isSidebarGroupMode)
    )
      return undefined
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
  let restored: Partial<PersistedWorkspaceState> = {}
  for (const [field, value] of Object.entries(parsed)) {
    const readable =
      field === 'drafts' && isRecord(value)
        ? Object.fromEntries(Object.entries(value).filter(([, text]) => typeof text === 'string'))
        : value
    restored = { ...restored, ...validatePersistedState({ [field]: readable }) }
  }
  return restored
}

function validateDraftVersions(value: unknown): Readonly<Record<string, DraftVersion>> | undefined {
  if (!isRecord(value)) return undefined
  const versions: Record<string, DraftVersion> = {}
  for (const [channelId, version] of Object.entries(value)) {
    if (!validDraftVersion(version)) return undefined
    versions[channelId] = { clock: version.clock, writerId: version.writerId }
  }
  return versions
}

function validateDraftConflicts(value: unknown): WorkspaceDraftConflicts | undefined {
  if (!isRecord(value)) return undefined
  const conflicts: Record<string, readonly DraftCandidate[]> = {}
  for (const [channelId, entries] of Object.entries(value)) {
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

function candidatesInRecord(record: StoredWorkspaceRecord): Record<string, DraftCandidate[]> {
  const candidates: Record<string, DraftCandidate[]> = {}
  for (const [channelId, value] of Object.entries(record.state.drafts)) {
    candidates[channelId] = [
      {
        value,
        version: record.draftVersions[channelId] ?? {
          clock: Math.max(0, Math.trunc(record.updatedAt)),
          writerId: record.writerId,
        },
      },
    ]
  }
  for (const [channelId, conflicts] of Object.entries(record.draftConflicts)) {
    candidates[channelId] = [...(candidates[channelId] ?? []), ...conflicts]
  }
  return candidates
}

function uniqueCandidates(candidates: readonly DraftCandidate[]): DraftCandidate[] {
  const unique = new Map<string, DraftCandidate>()
  for (const candidate of candidates) {
    const key = JSON.stringify([
      candidate.version.clock,
      candidate.version.writerId,
      candidate.value,
    ])
    unique.set(key, candidate)
  }
  return [...unique.values()]
}

function mergeCandidates(
  candidateSets: readonly Readonly<Record<string, readonly DraftCandidate[]>>[]
): Readonly<{
  drafts: Readonly<Record<string, string>>
  versions: Readonly<Record<string, DraftVersion>>
  candidates: Readonly<Record<string, readonly DraftCandidate[]>>
  conflicts: WorkspaceDraftConflicts
  maxClock: number
}> {
  const gathered: Record<string, DraftCandidate[]> = {}
  for (const set of candidateSets) {
    for (const [channelId, values] of Object.entries(set)) {
      gathered[channelId] = [...(gathered[channelId] ?? []), ...values]
    }
  }

  const drafts: Record<string, string> = {}
  const versions: Record<string, DraftVersion> = {}
  const candidates: Record<string, readonly DraftCandidate[]> = {}
  const conflicts: Record<string, readonly DraftCandidate[]> = {}
  let maxClock = 0
  for (const [channelId, values] of Object.entries(gathered)) {
    // A later edit from the same tab supersedes that tab's earlier edit. Edits
    // from different tabs remain independent candidates until explicitly
    // reconciled by the user.
    const latestByWriter = new Map<string, DraftCandidate[]>()
    for (const candidate of uniqueCandidates(values)) {
      maxClock = Math.max(maxClock, candidate.version.clock)
      const prior = latestByWriter.get(candidate.version.writerId) ?? []
      const highestClock = Math.max(-1, ...prior.map(({ version }) => version.clock))
      if (candidate.version.clock > highestClock)
        latestByWriter.set(candidate.version.writerId, [candidate])
      else if (candidate.version.clock === highestClock)
        latestByWriter.set(candidate.version.writerId, [...prior, candidate])
    }
    const all = uniqueCandidates([...latestByWriter.values()].flat()).toSorted((left, right) => {
      const version = compareDraftVersion(left.version, right.version)
      return version || left.value.localeCompare(right.value)
    })
    const winner = all.at(-1)
    if (!winner) continue
    drafts[channelId] = winner.value
    versions[channelId] = winner.version
    candidates[channelId] = all
    if (new Set(all.map(({ value }) => value)).size > 1) conflicts[channelId] = all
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
  const involved = Object.entries(conflicts).filter(
    ([key, candidates]) =>
      !isComposerKeepKey(key) &&
      !key.startsWith(ROAM_BESIDE_DRAFT) &&
      candidates.some(({ version }) => version.writerId === writerId)
  )
  return involved.length === Object.keys(conflicts).length
    ? conflicts
    : Object.fromEntries(involved)
}

function storageKeys(storage: PersistedStorage): {
  keys: string[]
  problem?: WorkspacePersistenceProblem
} {
  const enumerable = storage as StorageWithKeys
  try {
    if (typeof enumerable.key !== 'function' || typeof enumerable.length !== 'number')
      return { keys: [], problem: 'storage-read-failed' }
    const keys: string[] = []
    for (let index = 0; index < enumerable.length; index += 1) {
      const key = enumerable.key(index)
      if (key && !key.includes(':quarantine:')) keys.push(key)
    }
    return { keys }
  } catch {
    return { keys: [], problem: 'storage-read-failed' }
  }
}

/** Reads only records owned by this identity. The v2 key is deliberately never consulted. */
export function readWorkspacePersistenceSnapshot(
  storage: PersistedStorage | undefined,
  owner: WorkspacePersistenceOwner
): WorkspacePersistenceSnapshot {
  if (!storage) {
    return {
      state: EMPTY_PERSISTED_STATE,
      draftVersions: {},
      draftCandidates: {},
      conflicts: {},
      maxDraftClock: 0,
      records: [],
      problem: 'storage-unavailable',
    }
  }
  const prefix = workspacePersistenceRecordPrefix(owner)
  const listed = storageKeys(storage)
  const records: Array<{ key: string; value: StoredWorkspaceRecord }> = []
  let readFailed = listed.problem !== undefined
  const observed: PersistedStorage = {
    getItem(key) {
      try {
        return storage.getItem(key)
      } catch {
        readFailed = true
        return null
      }
    },
    setItem(key, value) {
      storage.setItem(key, value)
    },
    removeItem(key) {
      storage.removeItem(key)
    },
  }
  for (const key of listed.keys) {
    if (!key.startsWith(prefix)) continue
    const result = readPersisted(observed, key, (parsed) => validateStoredRecord(parsed, owner))
    if (!result.value) continue
    records.push({ key, value: result.value.record })
    // The next save prunes the records it read, so what this one could not take is copied first.
    if (!result.value.whole) keepDamagedCopy(storage, key)
  }

  const latest = records.toSorted((left, right) => compareRecord(left.value, right.value)).at(-1)
  const merged = mergeCandidates(records.map(({ value }) => candidatesInRecord(value)))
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
    ...(readFailed ? { problem: 'storage-read-failed' as const } : {}),
  }
}

function currentDraftUpdates(
  previous: Readonly<Record<string, string>>,
  next: Readonly<Record<string, string>>
): Readonly<Record<string, string>> {
  return Object.fromEntries(
    Object.entries(next).filter(([channelId, value]) => previous[channelId] !== value)
  )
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
  options: Readonly<{ now?: () => number; maxRecords?: number }> = {}
): WorkspacePersistenceWriter {
  const now = options.now ?? Date.now
  const maxRecords = options.maxRecords ?? MAX_WORKSPACE_PERSISTENCE_RECORDS
  let previousDrafts = { ...initialDrafts }
  // Every candidate stored when this writer starts is a draft its session restored and showed (the
  // newest one wins). Editing that draft replaces them: they are this tab's past, not another tab's
  // edit. Without this, each launch is a new writer, and the draft a closed window left behind
  // stayed a "conflict" with every later edit of the same channel, forever.
  // Only a channel whose stored newest draft is the one this writer was given counts.
  const restored = new Set<string>()
  if (storage) {
    const stored = readWorkspacePersistenceSnapshot(storage, owner)
    for (const [channelId, candidates] of Object.entries(stored.draftCandidates)) {
      if (initialDrafts[channelId] === undefined) continue
      if (stored.state.drafts[channelId] !== initialDrafts[channelId]) continue
      for (const { version } of candidates) restored.add(candidateVersionKey(version))
    }
  }
  let revision = 0
  let logicalClock = 0
  let cleanupFailed = false

  const persist = ((state: PersistedWorkspaceState) => {
    if (!storage)
      return {
        saved: false,
        problem: 'storage-unavailable',
        conflicts: {},
        recordCount: 0,
      }

    const current = readWorkspacePersistenceSnapshot(storage, owner)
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

    const updates = currentDraftUpdates(previousDrafts, state.drafts)
    const nextCandidates: Record<string, readonly DraftCandidate[]> = {
      ...current.draftCandidates,
    }
    for (const [channelId, value] of Object.entries(updates)) {
      logicalClock = Math.max(logicalClock + 1, current.maxDraftClock + 1, Math.trunc(now()))
      nextCandidates[channelId] = [
        ...(nextCandidates[channelId] ?? []).filter(
          ({ version }) =>
            version.writerId !== writerId && !restored.has(candidateVersionKey(version))
        ),
        { value, version: { clock: logicalClock, writerId } },
      ]
    }
    const merged = mergeCandidates([nextCandidates])
    const updatedAt = Math.max(0, Math.trunc(now()))
    const record: StoredWorkspaceRecord = {
      schemaVersion: 1,
      owner,
      writerId,
      revision: ++revision,
      updatedAt,
      state: { ...state, drafts: merged.drafts },
      draftVersions: merged.versions,
      draftConflicts: merged.conflicts,
    }
    const newKey = workspacePersistenceRecordKey(owner, writerId, record.revision)
    try {
      storage.setItem(newKey, JSON.stringify(record))
    } catch {
      return {
        saved: false,
        problem: 'storage-write-failed',
        conflicts: current.conflicts,
        recordCount: current.records.length,
      }
    }

    previousDrafts = { ...state.drafts }
    let cleanupProblem = false
    for (const { key } of current.records) {
      try {
        storage.removeItem(key)
      } catch {
        cleanupProblem = true
      }
    }
    cleanupFailed = cleanupProblem

    return {
      saved: true,
      ...(cleanupProblem ? { problem: 'storage-cleanup-failed' as const } : {}),
      conflicts: merged.conflicts,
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
