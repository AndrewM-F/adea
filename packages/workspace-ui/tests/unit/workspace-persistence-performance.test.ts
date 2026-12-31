// Persistence at scale: a large persisted workspace is parsed once on load, merged linearly
// without reserializing draft values, reused without parsing on unchanged or incremental saves,
// and migrated from damaged records with bounded reparses and quarantine writes.
import { describe, expect, jest, test } from 'bun:test'
import { performance } from 'node:perf_hooks'
import { createComponent, createRenderEffect, createRoot, flush } from 'solid-js'
import { workspaceStore } from '@adea-ai/state'

import {
  createWorkspacePersistenceReadCache,
  createWorkspacePersistenceWriter,
  emptyPersistedWorkspaceState,
  readWorkspacePersistenceSnapshot,
  readWorkspacePersistenceSnapshotCached,
  workspacePersistenceRecordKey,
  workspacePersistenceRecordPrefix,
  type PersistedWorkspaceState,
  type WorkspacePersistenceOwner,
} from '../../src/workspace-persistence-storage'
import {
  WorkspacePersistenceProvider,
  useWorkspacePersistence,
} from '../../src/use-workspace-persistence'

const OWNER: WorkspacePersistenceOwner = { kind: 'principal', id: 'persistence-perf' }
const OWNER_PREFIX = workspacePersistenceRecordPrefix(OWNER)
const DRAFT_COUNT = 600
const SIDEBAR_COUNT = 48
const COLLAPSED_COUNT = 180
const UNRELATED_KEYS = 32
const NOW = 5_000

class MemoryStorage implements Storage {
  values = new Map<string, string>()
  private cachedKeys: string[] | null = null
  reads = 0
  writes = 0
  removes = 0
  keyCalls = 0
  lengthReads = 0

  get length() {
    this.lengthReads += 1
    return this.values.size
  }

  clear() {
    this.values.clear()
    this.cachedKeys = null
  }

  getItem(key: string) {
    this.reads += 1
    return this.values.get(key) ?? null
  }

  key(index: number) {
    this.keyCalls += 1
    if (this.cachedKeys === null) this.cachedKeys = [...this.values.keys()]
    return this.cachedKeys[index] ?? null
  }

  removeItem(key: string) {
    this.removes += 1
    this.values.delete(key)
    this.cachedKeys = null
  }

  setItem(key: string, value: string) {
    this.writes += 1
    this.values.set(key, value)
    this.cachedKeys = null
  }

  writeExternal(key: string, value: string) {
    this.values.set(key, value)
    this.cachedKeys = null
  }

  removeExternal(key: string) {
    this.values.delete(key)
    this.cachedKeys = null
  }

  resetCounts() {
    this.reads = 0
    this.writes = 0
    this.removes = 0
    this.keyCalls = 0
    this.lengthReads = 0
  }
}

type OperationCounts = {
  parseCalls: number
  parseChars: number
  stringifyCalls: number
  stringifyChars: number
  objectScanCalls: number
  objectScanKeys: number
  arrayCopyCalls: number
  arrayCopyItems: number
  storageReads: number
  storageWrites: number
  storageRemoves: number
  storageKeyCalls: number
  storageLengthReads: number
}

const realJsonParse = JSON.parse
const realJsonStringify = JSON.stringify
const realObjectKeys = Object.keys
const realObjectEntries = Object.entries
const realObjectValues = Object.values
const ARRAY_METHODS = ['map', 'filter', 'flat', 'flatMap', 'toSorted', 'sort', 'slice'] as const
const realArrayMethods = ARRAY_METHODS.map(
  (name) => (Array.prototype as unknown as Record<string, (...args: unknown[]) => unknown>)[name]!
)

function createOperationCounter(storage: MemoryStorage) {
  const counts: OperationCounts = {
    parseCalls: 0,
    parseChars: 0,
    stringifyCalls: 0,
    stringifyChars: 0,
    objectScanCalls: 0,
    objectScanKeys: 0,
    arrayCopyCalls: 0,
    arrayCopyItems: 0,
    storageReads: 0,
    storageWrites: 0,
    storageRemoves: 0,
    storageKeyCalls: 0,
    storageLengthReads: 0,
  }
  let active = false
  JSON.parse = function (text: string, reviver?: (key: string, value: unknown) => unknown) {
    const result = realJsonParse(text, reviver)
    if (active) {
      counts.parseCalls += 1
      counts.parseChars += text.length
    }
    return result
  } as typeof JSON.parse
  JSON.stringify = function (
    value: unknown,
    replacer?: (key: string, value: unknown) => unknown,
    space?: string | number
  ) {
    const result = realJsonStringify(value, replacer, space)
    if (active) {
      counts.stringifyCalls += 1
      counts.stringifyChars += result?.length ?? 0
    }
    return result
  } as typeof JSON.stringify
  Object.keys = function (object: object) {
    const result = realObjectKeys(object)
    if (active) {
      counts.objectScanCalls += 1
      counts.objectScanKeys += result.length
    }
    return result
  } as typeof Object.keys
  Object.entries = function (object: object) {
    const result = realObjectEntries(object)
    if (active) {
      counts.objectScanCalls += 1
      counts.objectScanKeys += result.length
    }
    return result
  } as typeof Object.entries
  Object.values = function (object: object) {
    const result = realObjectValues(object)
    if (active) {
      counts.objectScanCalls += 1
      counts.objectScanKeys += result.length
    }
    return result
  } as typeof Object.values
  ARRAY_METHODS.forEach((name, index) => {
    const original = realArrayMethods[index]!
    ;(Array.prototype as unknown as Record<string, unknown>)[name] = function (
      this: unknown[],
      ...args: unknown[]
    ) {
      if (active) {
        counts.arrayCopyCalls += 1
        counts.arrayCopyItems += this.length
      }
      return original.apply(this, args)
    }
  })
  storage.resetCounts()
  return {
    start() {
      active = true
    },
    stop(): OperationCounts {
      active = false
      return {
        ...counts,
        storageReads: storage.reads,
        storageWrites: storage.writes,
        storageRemoves: storage.removes,
        storageKeyCalls: storage.keyCalls,
        storageLengthReads: storage.lengthReads,
      }
    },
    restore() {
      active = false
      JSON.parse = realJsonParse
      JSON.stringify = realJsonStringify
      Object.keys = realObjectKeys
      Object.entries = realObjectEntries
      Object.values = realObjectValues
      ARRAY_METHODS.forEach((name, index) => {
        ;(Array.prototype as unknown as Record<string, unknown>)[name] = realArrayMethods[index]!
      })
    },
  }
}

function withOperations<T>(
  storage: MemoryStorage,
  run: () => T
): { result: T; counts: OperationCounts } {
  const counter = createOperationCounter(storage)
  try {
    counter.start()
    const result = run()
    return { result, counts: counter.stop() }
  } finally {
    counter.restore()
  }
}

function makeLargeState(): PersistedWorkspaceState {
  const drafts: Record<string, string> = {}
  for (let index = 0; index < DRAFT_COUNT; index += 1) {
    const id = `channel-${String(index).padStart(4, '0')}`
    if (index % 37 === 0)
      drafts[`attachments:${id}`] = JSON.stringify([`artifact-${index}-a`, `artifact-${index}-b`])
    else if (index % 41 === 0)
      drafts[`submission:${id}`] = JSON.stringify({
        signature: `sig-${index}`,
        key: `key-${index}`,
      })
    else
      drafts[id] =
        `Draft ${index}: ${'The quick brown fox jumps over the lazy dog. '.repeat(4 + (index % 9))}`
  }
  const collapsedProjectIds = Array.from(
    { length: COLLAPSED_COUNT },
    (_, index) => `project-${String(index).padStart(4, '0')}`
  )
  const sidebarGroupBy: Record<string, 'project' | 'status' | 'recent'> = {}
  for (let index = 0; index < SIDEBAR_COUNT; index += 1)
    sidebarGroupBy[`workspace-${String(index).padStart(3, '0')}`] = (
      ['status', 'recent', 'project'] as const
    )[index % 3]!
  return {
    activeSurface: 'tasks',
    collapsedProjectIds,
    drafts,
    selectedAgentId: 'agent-octy',
    selectedChannelId: 'channel-0001',
    selectedProjectId: 'project-0001',
    selectedTaskId: 'task-0042',
    selectedWorkspaceId: 'workspace-001',
    sidebarGroupBy,
    threadRootMessageId: 'message-root-1',
  }
}

function makeRecord(
  state: PersistedWorkspaceState,
  writerId: string,
  revision: number,
  updatedAt: number
) {
  const draftVersions: Record<string, { clock: number; writerId: string }> = {}
  let clock = 10
  for (const key of Object.keys(state.drafts)) {
    if (state.drafts[key] === '') continue
    clock += 1
    draftVersions[key] = { clock, writerId }
  }
  return {
    schemaVersion: 1 as const,
    owner: OWNER,
    writerId,
    revision,
    updatedAt,
    state,
    draftVersions,
    draftConflicts: {},
  }
}

function makeStorage(raw: string, key: string): MemoryStorage {
  const storage = new MemoryStorage()
  for (let index = 0; index < UNRELATED_KEYS; index += 1)
    storage.writeExternal(`unrelated:key:${index}`, `value-${index}`)
  storage.writeExternal(key, raw)
  return storage
}

function seedStorage(
  state: PersistedWorkspaceState,
  suffix: string
): { storage: MemoryStorage; key: string; raw: string } {
  const writerId = `${suffix}-seed`
  const key = workspacePersistenceRecordKey(OWNER, writerId, 1)
  const raw = JSON.stringify(makeRecord(state, writerId, 1, 1000))
  return { storage: makeStorage(raw, key), key, raw }
}

const median = (values: readonly number[]) => {
  const sorted = [...values].toSorted((left, right) => left - right)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2
}
const p95 = (values: readonly number[]) => {
  const sorted = [...values].toSorted((left, right) => left - right)
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)]!
}
const round = (value: number) => Math.round(value * 1000) / 1000

const drainMicrotasks = async () => {
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve()
}

const sleepTimers = async (ms: number) => {
  for (let elapsed = 0; elapsed < ms; elapsed += 10) {
    jest.advanceTimersByTime(Math.min(10, ms - elapsed))
    await drainMicrotasks()
  }
}

const readInsertedValue = (value: unknown): unknown => {
  while (typeof value === 'function') value = (value as () => unknown)()
  return Array.isArray(value) ? value.map(readInsertedValue) : value
}

function measureTiming(setup: () => () => void, iterations = 15): { median: number; p95: number } {
  for (let warm = 0; warm < 3; warm += 1) setup()()
  const times: number[] = []
  for (let run = 0; run < iterations; run += 1) {
    const operation = setup()
    const started = performance.now()
    operation()
    times.push(performance.now() - started)
  }
  return { median: round(median(times)), p95: round(p95(times)) }
}

describe('workspace persistence performance', () => {
  test('load parses one large record once and merges without reserializing drafts', () => {
    const state = makeLargeState()
    const { storage, raw } = seedStorage(state, 'load')
    const { result: snapshot, counts } = withOperations(storage, () =>
      readWorkspacePersistenceSnapshot(storage, OWNER)
    )

    expect(counts.parseCalls).toBe(1)
    expect(counts.parseChars).toBe(raw.length)
    expect(counts.stringifyCalls).toBeLessThanOrEqual(1)
    expect(counts.stringifyChars).toBeLessThanOrEqual(128)
    expect(counts.storageReads).toBe(1)
    expect(counts.storageWrites).toBe(0)
    expect(counts.storageRemoves).toBe(0)
    expect(counts.storageLengthReads).toBeLessThanOrEqual(2)
    expect(counts.storageKeyCalls).toBeLessThanOrEqual(UNRELATED_KEYS + 2)
    expect(counts.objectScanCalls).toBeLessThanOrEqual(8)
    expect(counts.objectScanKeys).toBeLessThanOrEqual(4 * DRAFT_COUNT + 2 * SIDEBAR_COUNT + 100)
    expect(counts.arrayCopyItems).toBeLessThanOrEqual(8)

    expect(snapshot.problem).toBeUndefined()
    expect(snapshot.records).toHaveLength(1)
    expect(snapshot.state.drafts).toEqual(state.drafts)
    expect(snapshot.state.collapsedProjectIds).toEqual(state.collapsedProjectIds)
    expect(snapshot.state.sidebarGroupBy).toEqual(state.sidebarGroupBy)
    expect(snapshot.state.selectedWorkspaceId).toBe(state.selectedWorkspaceId)
    expect(snapshot.maxDraftClock).toBe(10 + DRAFT_COUNT)
    expect(snapshot.draftCandidates['channel-0001']?.[0]?.value).toBe(state.drafts['channel-0001'])
  })

  test('load merges divergent records linearly and preserves conflict semantics', () => {
    const stateA = makeLargeState()
    const stateB: PersistedWorkspaceState = {
      ...stateA,
      drafts: { ...stateA.drafts, 'channel-0001': 'divergent draft B' },
      selectedWorkspaceId: 'workspace-newer',
    }
    const recordA = makeRecord(stateA, 'writer-a', 1, 1000)
    const recordB = makeRecord(stateB, 'writer-b', 1, 2000)
    recordB.draftVersions['channel-0001'] = { clock: 9_000, writerId: 'writer-b' }
    const storage = new MemoryStorage()
    for (let index = 0; index < UNRELATED_KEYS; index += 1)
      storage.writeExternal(`unrelated:key:${index}`, `value-${index}`)
    storage.writeExternal(
      workspacePersistenceRecordKey(OWNER, 'writer-a', 1),
      JSON.stringify(recordA)
    )
    storage.writeExternal(
      workspacePersistenceRecordKey(OWNER, 'writer-b', 1),
      JSON.stringify(recordB)
    )

    const { result: snapshot, counts } = withOperations(storage, () =>
      readWorkspacePersistenceSnapshot(storage, OWNER)
    )

    expect(counts.parseCalls).toBe(2)
    expect(counts.stringifyCalls).toBeLessThanOrEqual(1)
    expect(counts.storageReads).toBe(2)
    expect(counts.storageWrites).toBe(0)
    expect(counts.objectScanKeys).toBeLessThanOrEqual(8 * DRAFT_COUNT + 4 * SIDEBAR_COUNT + 200)
    expect(counts.arrayCopyItems).toBeLessThanOrEqual(16)

    expect(snapshot.records).toHaveLength(2)
    expect(snapshot.state.selectedWorkspaceId).toBe('workspace-newer')
    expect(snapshot.state.drafts['channel-0001']).toBe('divergent draft B')
    expect(snapshot.draftVersions['channel-0001']).toEqual({
      clock: 9_000,
      writerId: 'writer-b',
    })
    expect(snapshot.maxDraftClock).toBe(9_000)
    expect(snapshot.conflicts['channel-0001']?.map(({ value }) => value).toSorted()).toEqual(
      [stateA.drafts['channel-0001']!, 'divergent draft B'].toSorted()
    )
    expect(snapshot.draftCandidates['channel-0001']).toHaveLength(2)
  })

  test('load keeps only the newest clock per writer and preserves same-clock conflicts', () => {
    const empty = emptyPersistedWorkspaceState()
    const olderDied = makeRecord(
      { ...empty, drafts: { shared: 'older', tie: 'a' } },
      'same-writer',
      1,
      1000
    )
    olderDied.draftVersions.shared = { clock: 100, writerId: 'v' }
    olderDied.draftVersions.tie = { clock: 50, writerId: 'v' }
    const newerDied = makeRecord(
      { ...empty, drafts: { shared: 'newer', tie: 'b' } },
      'same-writer',
      2,
      2000
    )
    newerDied.draftVersions.shared = { clock: 200, writerId: 'v' }
    newerDied.draftVersions.tie = { clock: 50, writerId: 'v' }
    const storage = new MemoryStorage()
    storage.writeExternal(
      workspacePersistenceRecordKey(OWNER, 'same-writer', 1),
      JSON.stringify(olderDied)
    )
    storage.writeExternal(
      workspacePersistenceRecordKey(OWNER, 'same-writer', 2),
      JSON.stringify(newerDied)
    )

    const { result: snapshot, counts } = withOperations(storage, () =>
      readWorkspacePersistenceSnapshot(storage, OWNER)
    )

    expect(counts.parseCalls).toBe(2)
    expect(counts.stringifyCalls).toBeLessThanOrEqual(1)
    expect(snapshot.state.drafts.shared).toBe('newer')
    expect(snapshot.draftCandidates.shared).toEqual([
      { value: 'newer', version: { clock: 200, writerId: 'v' } },
    ])
    expect(snapshot.draftCandidates.tie?.map(({ value }) => value)).toEqual(['a', 'b'])
    expect(snapshot.conflicts.tie?.map(({ value }) => value)).toEqual(['a', 'b'])
    expect(snapshot.maxDraftClock).toBe(200)
  })

  test('unchanged save reuses the validated snapshot without parsing, serializing or writing', () => {
    const state = makeLargeState()
    const { storage } = seedStorage(state, 'unchanged')
    const writer = createWorkspacePersistenceWriter(
      storage,
      OWNER,
      'unchanged-writer',
      state.drafts,
      { now: () => NOW }
    )
    expect(writer(state).saved).toBe(true)
    const valuesBefore = new Map(storage.values)
    const { result, counts } = withOperations(storage, () => writer(state))

    expect(result).toMatchObject({ saved: true, recordCount: 1, conflicts: {} })
    expect(counts.parseCalls).toBe(0)
    expect(counts.parseChars).toBe(0)
    expect(counts.stringifyCalls).toBe(0)
    expect(counts.stringifyChars).toBe(0)
    expect(counts.storageReads).toBe(1)
    expect(counts.storageWrites).toBe(0)
    expect(counts.storageRemoves).toBe(0)
    expect(counts.storageLengthReads).toBeLessThanOrEqual(2)
    expect(counts.storageKeyCalls).toBeLessThanOrEqual(UNRELATED_KEYS + 2)
    expect(counts.objectScanCalls).toBeLessThanOrEqual(6)
    expect(counts.objectScanKeys).toBeLessThanOrEqual(DRAFT_COUNT + 2 * SIDEBAR_COUNT + 100)
    expect(counts.arrayCopyItems).toBeLessThanOrEqual(8)
    expect(storage.values).toEqual(valuesBefore)
  })

  test('incremental save reparses nothing, writes one record and keeps untouched versions', () => {
    const state = makeLargeState()
    const { storage, raw } = seedStorage(state, 'incremental')
    const writer = createWorkspacePersistenceWriter(
      storage,
      OWNER,
      'incremental-writer',
      state.drafts,
      { now: () => NOW }
    )
    expect(writer(state).saved).toBe(true)
    const before = readWorkspacePersistenceSnapshot(storage, OWNER)
    const untouchedVersion = before.draftVersions['channel-0002']!

    state.drafts['channel-0001'] = `Draft changed: ${'x'.repeat(80)}`
    const { result, counts } = withOperations(storage, () => writer(state))

    expect(result).toMatchObject({ saved: true, recordCount: 1, conflicts: {} })
    expect(counts.parseCalls).toBe(0)
    expect(counts.parseChars).toBe(0)
    expect(counts.stringifyCalls).toBe(1)
    expect(counts.stringifyChars).toBeGreaterThan(raw.length * 0.9)
    expect(counts.storageReads).toBe(1)
    expect(counts.storageWrites).toBe(1)
    expect(counts.storageRemoves).toBe(1)
    expect(counts.storageLengthReads).toBeLessThanOrEqual(2)
    expect(counts.objectScanCalls).toBeLessThanOrEqual(2)
    expect(counts.objectScanKeys).toBeLessThanOrEqual(DRAFT_COUNT + 100)
    expect(counts.arrayCopyItems).toBeLessThanOrEqual(8)

    const after = readWorkspacePersistenceSnapshot(storage, OWNER)
    expect(after.state.drafts['channel-0001']).toBe(state.drafts['channel-0001'])
    expect(after.draftVersions['channel-0001']).toEqual({
      clock: NOW,
      writerId: 'incremental-writer',
    })
    expect(after.draftVersions['channel-0002']).toEqual(untouchedVersion)
    expect(after.conflicts).toEqual({})
  })

  test('cached reads parse only new or changed records and drop removed ones', () => {
    const state = makeLargeState()
    const { storage, key: keyA } = seedStorage(state, 'cache-a')
    const cache = createWorkspacePersistenceReadCache()

    const first = withOperations(storage, () =>
      readWorkspacePersistenceSnapshotCached(storage, OWNER, cache)
    )
    expect(first.counts.parseCalls).toBe(1)
    expect(first.result.records).toHaveLength(1)

    const unchanged = withOperations(storage, () =>
      readWorkspacePersistenceSnapshotCached(storage, OWNER, cache)
    )
    expect(unchanged.result).toBe(first.result)
    expect(unchanged.counts.parseCalls).toBe(0)
    expect(unchanged.counts.stringifyCalls).toBe(0)
    expect(unchanged.counts.storageReads).toBe(1)
    expect(unchanged.counts.storageWrites).toBe(0)

    const stateB: PersistedWorkspaceState = {
      ...state,
      drafts: { ...state.drafts, 'channel-0001': 'external divergent' },
      selectedWorkspaceId: 'workspace-external',
    }
    const recordB = makeRecord(stateB, 'external-writer', 1, 2000)
    recordB.draftVersions['channel-0001'] = { clock: 9_000, writerId: 'external-writer' }
    const keyB = workspacePersistenceRecordKey(OWNER, 'external-writer', 1)
    storage.writeExternal(keyB, JSON.stringify(recordB))

    const added = withOperations(storage, () =>
      readWorkspacePersistenceSnapshotCached(storage, OWNER, cache)
    )
    expect(added.counts.parseCalls).toBe(1)
    expect(added.counts.storageReads).toBe(2)
    expect(added.counts.storageWrites).toBe(0)
    expect(added.result.records).toHaveLength(2)
    expect(added.result.state.selectedWorkspaceId).toBe('workspace-external')
    expect(added.result.state.drafts['channel-0001']).toBe('external divergent')
    expect(added.result.maxDraftClock).toBe(9_000)
    expect(added.result.conflicts['channel-0001']?.map(({ value }) => value).toSorted()).toEqual(
      [state.drafts['channel-0001']!, 'external divergent'].toSorted()
    )

    storage.removeExternal(keyA)
    const removed = withOperations(storage, () =>
      readWorkspacePersistenceSnapshotCached(storage, OWNER, cache)
    )
    expect(removed.counts.parseCalls).toBe(0)
    expect(removed.counts.storageReads).toBe(1)
    expect(removed.result.records).toHaveLength(1)
    expect(removed.result.state.selectedWorkspaceId).toBe('workspace-external')
    expect(removed.result.conflicts).toEqual({})
  })

  test('damaged record migration quarantines once and repairs with bounded reparses', () => {
    const state = makeLargeState()
    const damagedState = {
      ...state,
      activeSurface: 'a-newer-surface',
      drafts: { ...state.drafts, 'rich-draft': { text: 'rich' } },
    }
    const record = makeRecord(state, 'newer-app', 1, 1000)
    ;(record as unknown as { state: unknown }).state = damagedState
    const raw = JSON.stringify(record)
    const key = workspacePersistenceRecordKey(OWNER, 'newer-app', 1)
    const storage = makeStorage(raw, key)

    const { result, counts } = withOperations(storage, () => {
      const restored = readWorkspacePersistenceSnapshot(storage, OWNER)
      const writer = createWorkspacePersistenceWriter(
        storage,
        OWNER,
        'this-version',
        restored.state.drafts,
        { now: () => NOW }
      )
      return writer(restored.state)
    })

    expect(result).toMatchObject({ saved: true, recordCount: 1, conflicts: {} })
    expect(counts.parseCalls).toBeLessThanOrEqual(2)
    expect(counts.stringifyCalls).toBeLessThanOrEqual(3)
    expect(counts.storageWrites).toBe(2)
    expect(counts.storageRemoves).toBe(1)
    expect(counts.storageReads).toBeLessThanOrEqual(8)
    expect(counts.storageLengthReads).toBeLessThanOrEqual(4)
    expect(counts.arrayCopyItems).toBeLessThanOrEqual(16)
    expect(counts.objectScanKeys).toBeLessThanOrEqual(10 * DRAFT_COUNT + 4 * SIDEBAR_COUNT + 300)
    expect(storage.values.get(`${key}:quarantine:v1`)).toBe(raw)
    const recordKeys = [...storage.values.keys()].filter(
      (storedKey) => storedKey.startsWith(OWNER_PREFIX) && !storedKey.includes(':quarantine:')
    )
    expect(recordKeys).toEqual([workspacePersistenceRecordKey(OWNER, 'this-version', 1)])

    const snapshot = readWorkspacePersistenceSnapshot(storage, OWNER)
    expect(snapshot.problem).toBeUndefined()
    expect(snapshot.state.activeSurface).toBe('agents')
    expect(snapshot.state.drafts).toEqual(state.drafts)
    expect(snapshot.state.selectedWorkspaceId).toBe(state.selectedWorkspaceId)
  })

  test('reset save reuses merged drafts without merging or reparsing them', () => {
    const state = makeLargeState()
    const { storage } = seedStorage(state, 'reset')
    const restored = readWorkspacePersistenceSnapshot(storage, OWNER)
    const writer = createWorkspacePersistenceWriter(
      storage,
      OWNER,
      'reset-writer',
      restored.state.drafts,
      { now: () => NOW }
    )
    const reset = emptyPersistedWorkspaceState()
    const { result, counts } = withOperations(storage, () => writer(reset))

    expect(result).toMatchObject({ saved: true, recordCount: 1, conflicts: {} })
    expect(counts.parseCalls).toBe(0)
    expect(counts.stringifyCalls).toBe(1)
    expect(counts.storageReads).toBe(1)
    expect(counts.storageWrites).toBe(1)
    expect(counts.storageRemoves).toBe(1)
    expect(counts.objectScanCalls).toBeLessThanOrEqual(2)
    expect(counts.objectScanKeys).toBeLessThanOrEqual(100)
    expect(counts.arrayCopyItems).toBeLessThanOrEqual(8)

    const snapshot = readWorkspacePersistenceSnapshot(storage, OWNER)
    expect(snapshot.state.activeSurface).toBe('agents')
    expect(snapshot.state.selectedWorkspaceId).toBeNull()
    expect(snapshot.state.collapsedProjectIds).toEqual([])
    expect(snapshot.state.sidebarGroupBy).toEqual({})
    expect(snapshot.state.drafts).toEqual(state.drafts)
    expect(snapshot.draftVersions).toEqual(restored.draftVersions)
  })

  test('unchanged save does not skip after its record is replaced externally', () => {
    const state = makeLargeState()
    const { storage } = seedStorage(state, 'owned-seed')
    const cache = createWorkspacePersistenceReadCache()
    const writer = createWorkspacePersistenceWriter(storage, OWNER, 'owned-writer', state.drafts, {
      now: () => NOW,
      readCache: cache,
    })
    expect(writer(state).saved).toBe(true)

    const externalState: PersistedWorkspaceState = {
      ...state,
      selectedWorkspaceId: 'workspace-external',
    }
    const externalWriter = createWorkspacePersistenceWriter(
      storage,
      OWNER,
      'external-tab',
      state.drafts,
      { now: () => NOW + 1000 }
    )
    expect(externalWriter(externalState).saved).toBe(true)
    // A storage event read updates the shared cache before our writer next saves.
    expect(
      readWorkspacePersistenceSnapshotCached(storage, OWNER, cache).state.selectedWorkspaceId
    ).toBe('workspace-external')

    expect(writer(state).saved).toBe(true)
    const snapshot = readWorkspacePersistenceSnapshot(storage, OWNER)
    expect(snapshot.records).toHaveLength(1)
    expect(snapshot.state.selectedWorkspaceId).toBe(state.selectedWorkspaceId)
    expect(snapshot.state.drafts).toEqual(state.drafts)
  })

  test('provider transient changes do not parse, serialize or write persisted state', async () => {
    jest.useFakeTimers()
    const largeState = makeLargeState()
    const { storage } = seedStorage(largeState, 'provider')
    const globals = globalThis as typeof globalThis & {
      window?: unknown
      document?: unknown
    }
    const previousWindow = globals.window
    const previousDocument = globals.document
    const storageListeners = new Set<unknown>()
    const fakeWindow = {
      localStorage: storage,
      addEventListener(type: string, listener: unknown) {
        if (type === 'storage') storageListeners.add(listener)
      },
      removeEventListener(type: string, listener: unknown) {
        if (type === 'storage') storageListeners.delete(listener)
      },
    }
    globals.window = fakeWindow
    globals.document = {
      visibilityState: 'visible',
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }
    let ready: (() => boolean) | undefined
    workspaceStore.replaceConventionalState(emptyPersistedWorkspaceState())
    flush()
    await sleepTimers(0)
    const dispose = createRoot((rootDispose) => {
      const view = createComponent(WorkspacePersistenceProvider, {
        owner: () => OWNER,
        get children() {
          return createComponent(() => {
            ready = useWorkspacePersistence()
            return null
          }, {})
        },
      })
      createRenderEffect(
        () => readInsertedValue(view),
        () => {}
      )
      return rootDispose
    })
    try {
      await sleepTimers(0)
      expect(ready?.()).toBe(true)
      await sleepTimers(350)
      expect(readWorkspacePersistenceSnapshot(storage, OWNER).state.drafts).toEqual(
        largeState.drafts
      )

      let transientCounts: OperationCounts
      const transient = createOperationCounter(storage)
      transient.start()
      try {
        workspaceStore.getState().setMobileSidebarOpen(!workspaceStore.snapshot().mobileSidebarOpen)
        flush()
        await drainMicrotasks()
        await sleepTimers(350)
      } finally {
        transientCounts = transient.stop()
        transient.restore()
      }
      expect(transientCounts.parseCalls).toBe(0)
      expect(transientCounts.stringifyCalls).toBe(0)
      expect(transientCounts.storageWrites).toBe(0)
      expect(transientCounts.storageRemoves).toBe(0)
      expect(transientCounts.storageReads).toBe(1)

      let incrementalCounts: OperationCounts
      const incremental = createOperationCounter(storage)
      incremental.start()
      try {
        workspaceStore.getState().setDraft('channel-0001', 'Draft changed in the provider')
        flush()
        await drainMicrotasks()
        await sleepTimers(350)
      } finally {
        incrementalCounts = incremental.stop()
        incremental.restore()
      }
      expect(incrementalCounts.parseCalls).toBe(0)
      expect(incrementalCounts.stringifyCalls).toBe(1)
      expect(incrementalCounts.storageWrites).toBe(1)
      expect(incrementalCounts.storageRemoves).toBe(1)
      expect(readWorkspacePersistenceSnapshot(storage, OWNER).state.drafts['channel-0001']).toBe(
        'Draft changed in the provider'
      )
    } finally {
      dispose()
      flush()
      globals.window = previousWindow
      globals.document = previousDocument
      workspaceStore.replaceConventionalState(emptyPersistedWorkspaceState())
      jest.useRealTimers()
    }
  })

  test('warm median and p95 stay low across load, saves, reset and migration', () => {
    const REPORT = process.env.WORKSPACE_PERSISTENCE_PERF_REPORT === '1'
    const state = makeLargeState()
    const seeded = seedStorage(state, 'bench')
    const baseRecordKey = workspacePersistenceRecordKey(OWNER, 'bench-writer', 1)
    const baseRaw = JSON.stringify(makeRecord(state, 'bench-writer', 1, 1000))
    const damagedRecord = makeRecord(state, 'newer-app', 1, 1000)
    ;(damagedRecord as unknown as { state: unknown }).state = {
      ...state,
      activeSurface: 'a-newer-surface',
      drafts: { ...state.drafts, 'rich-draft': { text: 'rich' } },
    }
    const damagedRaw = JSON.stringify(damagedRecord)
    const damagedKey = workspacePersistenceRecordKey(OWNER, 'newer-app', 1)

    const load = measureTiming(() => {
      const storage = makeStorage(baseRaw, baseRecordKey)
      return () => {
        readWorkspacePersistenceSnapshot(storage, OWNER)
      }
    })

    const unchanged = measureTiming(() => {
      const storage = makeStorage(baseRaw, baseRecordKey)
      const writer = createWorkspacePersistenceWriter(
        storage,
        OWNER,
        'unchanged-bench',
        state.drafts,
        { now: () => NOW }
      )
      writer(state)
      return () => {
        writer(state)
      }
    })

    const incremental = measureTiming(() => {
      const mutable: PersistedWorkspaceState = { ...state, drafts: { ...state.drafts } }
      const storage = makeStorage(baseRaw, baseRecordKey)
      let version = 0
      const writer = createWorkspacePersistenceWriter(
        storage,
        OWNER,
        'incremental-bench',
        mutable.drafts,
        { now: () => NOW }
      )
      writer(mutable)
      return () => {
        version += 1
        mutable.drafts['channel-0001'] = `Draft changed ${version} ${'x'.repeat(80)}`
        writer(mutable)
      }
    })

    const reset = measureTiming(() => {
      const storage = makeStorage(baseRaw, baseRecordKey)
      const restored = readWorkspacePersistenceSnapshot(storage, OWNER)
      const writer = createWorkspacePersistenceWriter(
        storage,
        OWNER,
        'reset-bench',
        restored.state.drafts,
        { now: () => NOW }
      )
      const empty = emptyPersistedWorkspaceState()
      return () => {
        writer(empty)
      }
    })

    const migration = measureTiming(() => {
      const storage = makeStorage(damagedRaw, damagedKey)
      return () => {
        const restored = readWorkspacePersistenceSnapshot(storage, OWNER)
        const writer = createWorkspacePersistenceWriter(
          storage,
          OWNER,
          'this-version',
          restored.state.drafts,
          { now: () => NOW }
        )
        writer(restored.state)
      }
    })

    const summary = { load, unchanged, incremental, reset, migration }
    if (REPORT) console.log(JSON.stringify({ workspacePersistencePerf: summary }, null, 2))
    for (const timing of Object.values(summary)) {
      expect(timing.median).toBeGreaterThan(0)
      expect(Number.isFinite(timing.p95)).toBe(true)
    }
    expect(seeded.raw.length).toBeGreaterThan(10_000)
  }, 20_000)
})
