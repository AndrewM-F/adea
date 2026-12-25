import { afterEach, beforeEach, expect, jest, test } from 'bun:test'
import { createComponent, createRenderEffect, createRoot, createSignal, flush } from 'solid-js'
import { workspaceStore } from '@adea-ai/state'

import {
  createWorkspacePersistenceWriter,
  readWorkspacePersistenceSnapshot,
  workspacePersistenceOwnerKey,
  WorkspacePersistenceProvider,
  WorkspacePersistenceGate,
  useWorkspacePersistence,
  useWorkspacePersistenceStatus,
  useContinueWorkspaceSessionOnly,
  workspacePersistenceRecordPrefix,
  type PersistedWorkspaceState,
  type WorkspacePersistenceOwner,
} from '../../src/use-workspace-persistence'
import {
  conflictsInvolving,
  emptyPersistedWorkspaceState,
  LEGACY_WORKSPACE_STORAGE_KEY,
} from '../../src/workspace-persistence-storage'
import { NEW_CONVERSATION_DRAFT } from '../../src/new-conversation-model'
import { createWorkspaceStatePersister } from '../../src/workspace-state-persister'

class MemoryStorage implements Storage {
  readonly values = new Map<string, string>()
  readonly readKeys: string[] = []
  failEnumeration = false
  failNextRead = false
  failNextWrite = false
  failWritesRemaining = 0
  failWritePrefix: string | undefined
  failWritesForPrefixRemaining = 0
  failWritesForPrefixAlways = false
  writes = 0
  beforeNextSet: (() => void) | undefined
  afterNextSet: (() => void) | undefined

  get length() {
    if (this.failEnumeration) throw new Error('storage enumeration failed')
    return this.values.size
  }

  clear() {
    this.values.clear()
  }

  getItem(key: string) {
    this.readKeys.push(key)
    if (this.failNextRead) {
      this.failNextRead = false
      throw new Error('storage read failed')
    }
    return this.values.get(key) ?? null
  }

  key(index: number) {
    if (this.failEnumeration) throw new Error('storage enumeration failed')
    return [...this.values.keys()][index] ?? null
  }

  removeItem(key: string) {
    this.values.delete(key)
  }

  setItem(key: string, value: string) {
    this.writes += 1
    const before = this.beforeNextSet
    this.beforeNextSet = undefined
    before?.()
    const failByPrefix =
      this.failWritePrefix !== undefined &&
      key.startsWith(this.failWritePrefix) &&
      (this.failWritesForPrefixAlways || this.failWritesForPrefixRemaining > 0)
    if (this.failNextWrite || this.failWritesRemaining > 0 || failByPrefix) {
      this.failNextWrite = false
      this.failWritesRemaining = Math.max(0, this.failWritesRemaining - 1)
      if (failByPrefix)
        this.failWritesForPrefixRemaining = Math.max(0, this.failWritesForPrefixRemaining - 1)
      throw new Error('storage write failed')
    }
    this.values.set(key, value)
    const after = this.afterNextSet
    this.afterNextSet = undefined
    after?.()
  }
}

type PersistenceGlobals = typeof globalThis & {
  document?: Document
  window?: Window
}

function installBrowserStorage(storage: MemoryStorage) {
  const globals = globalThis as PersistenceGlobals
  const previousWindow = globals.window
  const previousDocument = globals.document
  let failGetter = false
  const storageListeners = new Set<(event: StorageEvent) => void>()
  const fakeWindow = {
    addEventListener: (type: string, listener: EventListenerOrEventListenerObject) => {
      if (type === 'storage' && typeof listener === 'function')
        storageListeners.add(listener as (event: StorageEvent) => void)
    },
    removeEventListener: (type: string, listener: EventListenerOrEventListenerObject) => {
      if (type === 'storage' && typeof listener === 'function')
        storageListeners.delete(listener as (event: StorageEvent) => void)
    },
    dispatchStorage(key: string | null) {
      const event = { key, storageArea: storage } as StorageEvent
      for (const listener of storageListeners) listener(event)
    },
    storageListenerCount: () => storageListeners.size,
  }
  Object.defineProperty(fakeWindow, 'localStorage', {
    configurable: true,
    get() {
      if (failGetter) throw new Error('localStorage getter denied')
      return storage
    },
  })
  globals.window = fakeWindow as unknown as Window
  globals.document = {
    visibilityState: 'visible',
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  } as unknown as Document

  return {
    setGetterFailure(value: boolean) {
      failGetter = value
    },
    dispatchStorage(key: string | null) {
      fakeWindow.dispatchStorage(key)
    },
    storageListenerCount() {
      return fakeWindow.storageListenerCount()
    },
    restore() {
      if (previousWindow === undefined) delete globals.window
      else globals.window = previousWindow
      if (previousDocument === undefined) delete globals.document
      else globals.document = previousDocument
    },
  }
}

// The provider's retries and debounces are plain timers (a 1 s storage retry, for
// one). The clock is advanced through them in small steps, draining the
// microtasks each step schedules, instead of waiting in real time.
beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(() => {
  jest.useRealTimers()
})
const drain = async () => {
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve()
}
const tick = async () => {
  jest.advanceTimersByTime(0)
  await drain()
}
const sleep = async (ms: number) => {
  for (let elapsed = 0; elapsed < ms; elapsed += 10) {
    jest.advanceTimersByTime(Math.min(10, ms - elapsed))
    await drain()
  }
}

function recordState(overrides: Partial<PersistedWorkspaceState> = {}): PersistedWorkspaceState {
  return { ...emptyPersistedWorkspaceState(), ...overrides }
}

/**
 * Solid 2 builds a provider's or a Show's children when they are read. Reading the view from a
 * render effect, unwrapping each accessor the way an insert does, builds them and runs the
 * effects they create.
 */
const readInsertedValue = (value: unknown): unknown => {
  while (typeof value === 'function') value = (value as () => unknown)()
  return Array.isArray(value) ? value.map(readInsertedValue) : value
}

function readAsInserted(view: unknown) {
  createRenderEffect(
    () => readInsertedValue(view),
    () => {}
  )
}

function mountPersistenceProvider(owner: () => WorkspacePersistenceOwner | undefined) {
  let ready: (() => boolean) | undefined
  let status: ReturnType<typeof useWorkspacePersistenceStatus> | undefined
  let continueSessionOnly: ReturnType<typeof useContinueWorkspaceSessionOnly> | undefined
  const dispose = createRoot((rootDispose) => {
    const view = createComponent(WorkspacePersistenceProvider, {
      owner,
      get children() {
        return createComponent(() => {
          ready = useWorkspacePersistence()
          status = useWorkspacePersistenceStatus()
          continueSessionOnly = useContinueWorkspaceSessionOnly()
          return null
        }, {})
      },
    })
    readAsInserted(view)
    return rootDispose
  })
  return {
    dispose,
    ready: () => ready?.() ?? false,
    status: () => status?.() ?? { conflicts: {}, recordCount: 0 },
    continueSessionOnly: () => continueSessionOnly?.()(),
  }
}

function legacyWorkspaceRecord(drafts: Readonly<Record<string, string>>) {
  return JSON.stringify({
    activeSurface: 'tasks',
    drafts,
    selectedChannelId: 'legacy-channel-selection',
    selectedWorkspaceId: 'legacy-workspace-selection',
  })
}

test('ownerless legacy v2 drafts stay quarantined across account transitions', async () => {
  const storage = new MemoryStorage()
  const browser = installBrowserStorage(storage)
  const ownerA: WorkspacePersistenceOwner = { kind: 'principal', id: 'legacy-owner-a' }
  const ownerB: WorkspacePersistenceOwner = { kind: 'principal', id: 'legacy-owner-b' }
  const raw = legacyWorkspaceRecord({ channel: 'private ownerless legacy draft' })
  storage.values.set(LEGACY_WORKSPACE_STORAGE_KEY, raw)
  const [owner, setOwner] = createSignal<WorkspacePersistenceOwner | undefined>(ownerA)
  const probe = mountPersistenceProvider(owner)

  try {
    await sleep(350)
    expect(probe.ready()).toBe(true)
    expect(storage.readKeys).not.toContain(LEGACY_WORKSPACE_STORAGE_KEY)
    expect(readWorkspacePersistenceSnapshot(storage, ownerA).state.drafts).toEqual({})
    expect(workspaceStore.getState().drafts).toEqual({})
    expect(JSON.stringify(workspaceStore.getState())).not.toContain(
      'private ownerless legacy draft'
    )
    expect(storage.values.get(LEGACY_WORKSPACE_STORAGE_KEY)).toBe(raw)

    setOwner(ownerB)
    await sleep(350)
    expect(probe.ready()).toBe(true)
    expect(storage.readKeys).not.toContain(LEGACY_WORKSPACE_STORAGE_KEY)
    expect(readWorkspacePersistenceSnapshot(storage, ownerB).state.drafts).toEqual({})
    expect(workspaceStore.getState().drafts).toEqual({})
    expect(JSON.stringify(workspaceStore.getState())).not.toContain(
      'private ownerless legacy draft'
    )
    expect(storage.values.get(LEGACY_WORKSPACE_STORAGE_KEY)).toBe(raw)
  } finally {
    probe.dispose()
    workspaceStore.replaceConventionalState(emptyPersistedWorkspaceState())
    browser.restore()
  }
})

test('a failed storage read never seeds an empty snapshot and retries before becoming ready', async () => {
  const storage = new MemoryStorage()
  const browser = installBrowserStorage(storage)
  const owner: WorkspacePersistenceOwner = { kind: 'principal', id: 'principal-read-retry' }
  const seed = createWorkspacePersistenceWriter(storage, owner, 'seed-writer', {})
  expect(
    seed(
      recordState({
        activeSurface: 'tasks',
        selectedChannelId: 'saved-channel',
        selectedWorkspaceId: 'saved-workspace',
        drafts: { 'saved-channel': 'saved draft' },
      })
    ).saved
  ).toBe(true)
  const original = readWorkspacePersistenceSnapshot(storage, owner)
  const [selectedChannelId, setSelectedChannelId] = createSignal('unrelated-channel')
  storage.failEnumeration = true
  const probe = mountPersistenceProvider(() => {
    void selectedChannelId()
    return owner
  })

  try {
    const writesBeforeFailure = storage.writes
    await tick()
    expect(probe.ready()).toBe(false)
    expect(storage.writes).toBe(writesBeforeFailure)
    expect(readWorkspacePersistenceSnapshot(storage, owner).problem).toBe('storage-read-failed')

    storage.failEnumeration = false
    setSelectedChannelId('saved-channel')
    await sleep(1_100)

    expect(probe.ready()).toBe(true)
    expect(workspaceStore.getState().selectedWorkspaceId).toBe('saved-workspace')
    expect(workspaceStore.getState().activeSurface).toBe('tasks')
    expect(workspaceStore.getState().drafts['saved-channel']).toBe('saved draft')
    expect(readWorkspacePersistenceSnapshot(storage, owner).state.selectedWorkspaceId).toBe(
      original.state.selectedWorkspaceId
    )
  } finally {
    probe.dispose()
    workspaceStore.replaceConventionalState(emptyPersistedWorkspaceState())
    browser.restore()
  }
})

test('a record read failure refuses to replace the last readable snapshot', () => {
  const storage = new MemoryStorage()
  const owner: WorkspacePersistenceOwner = { kind: 'principal', id: 'principal-record-read' }
  const write = createWorkspacePersistenceWriter(storage, owner, 'writer', {})
  expect(write(recordState({ selectedWorkspaceId: 'saved-workspace' })).saved).toBe(true)
  const writesBeforeFailure = storage.writes
  storage.failNextRead = true

  const result = write(recordState({ selectedWorkspaceId: 'empty-replacement' }))

  expect(result).toMatchObject({ problem: 'storage-read-failed', saved: false })
  expect(storage.writes).toBe(writesBeforeFailure)
  expect(readWorkspacePersistenceSnapshot(storage, owner).state.selectedWorkspaceId).toBe(
    'saved-workspace'
  )
})

test('a throwing localStorage getter stays gated and retries until storage returns', async () => {
  const storage = new MemoryStorage()
  const browser = installBrowserStorage(storage)
  const owner: WorkspacePersistenceOwner = { kind: 'principal', id: 'principal-getter-retry' }
  const seed = createWorkspacePersistenceWriter(storage, owner, 'seed-getter', {})
  expect(seed(recordState({ drafts: { channel: 'restored after getter recovers' } })).saved).toBe(
    true
  )
  const writesBeforeFailure = storage.writes
  browser.setGetterFailure(true)
  const probe = mountPersistenceProvider(() => owner)

  try {
    await tick()
    expect(probe.ready()).toBe(false)
    expect(storage.writes).toBe(writesBeforeFailure)
    browser.setGetterFailure(false)
    await sleep(1_100)
    expect(probe.ready()).toBe(true)
    expect(workspaceStore.getState().drafts.channel).toBe('restored after getter recovers')
  } finally {
    probe.dispose()
    workspaceStore.replaceConventionalState(emptyPersistedWorkspaceState())
    browser.restore()
  }
})

test('session-only continuation preserves volatile edits and never writes or restores across owners', async () => {
  const storage = new MemoryStorage()
  const browser = installBrowserStorage(storage)
  const ownerA: WorkspacePersistenceOwner = { kind: 'principal', id: 'principal-session-only-a' }
  const ownerB: WorkspacePersistenceOwner = { kind: 'principal', id: 'principal-session-only-b' }
  const legacyRaw = legacyWorkspaceRecord({ channel: 'ownerless local draft' })
  storage.values.set(LEGACY_WORKSPACE_STORAGE_KEY, legacyRaw)
  const seedA = createWorkspacePersistenceWriter(storage, ownerA, 'seed-session-a', {})
  const seedB = createWorkspacePersistenceWriter(storage, ownerB, 'seed-session-b', {})
  seedA(recordState({ drafts: { channel: 'existing A draft' } }))
  seedB(recordState({ drafts: { channel: 'saved B draft' } }))
  const writesBeforeSession = storage.writes
  browser.setGetterFailure(true)
  const [owner, setOwner] = createSignal<WorkspacePersistenceOwner | undefined>(ownerA)
  const probe = mountPersistenceProvider(owner)

  try {
    await tick()
    expect(probe.ready()).toBe(false)
    expect(probe.status().problem).toBe('storage-unavailable')
    probe.continueSessionOnly()
    flush()
    expect(probe.ready()).toBe(true)
    expect(probe.status().problem).toBe('session-only')
    expect(browser.storageListenerCount()).toBe(0)
    const readsBeforeStorageEvent = storage.readKeys.length
    browser.dispatchStorage(`${workspacePersistenceRecordPrefix(ownerA)}external-record`)
    flush()
    expect(storage.readKeys).toHaveLength(readsBeforeStorageEvent)
    expect(storage.readKeys).not.toContain(LEGACY_WORKSPACE_STORAGE_KEY)
    expect(storage.values.get(LEGACY_WORKSPACE_STORAGE_KEY)).toBe(legacyRaw)
    expect(workspaceStore.getState().drafts.channel).toBeUndefined()

    workspaceStore.getState().setDraft('channel', 'volatile A draft')
    browser.setGetterFailure(false)
    await sleep(1_100)
    expect(probe.ready()).toBe(true)
    expect(probe.status().problem).toBe('session-only')
    expect(workspaceStore.getState().drafts.channel).toBe('volatile A draft')
    expect(storage.writes).toBe(writesBeforeSession)
    expect(readWorkspacePersistenceSnapshot(storage, ownerA).state.drafts.channel).toBe(
      'existing A draft'
    )

    setOwner(undefined)
    await tick()
    expect(probe.ready()).toBe(false)
    expect(workspaceStore.getState().drafts.channel).toBeUndefined()

    setOwner(ownerB)
    await tick()
    expect(probe.ready()).toBe(true)
    expect(workspaceStore.getState().drafts.channel).toBe('saved B draft')
    expect(readWorkspacePersistenceSnapshot(storage, ownerB).state.drafts.channel).toBe(
      'saved B draft'
    )
    expect(JSON.stringify(readWorkspacePersistenceSnapshot(storage, ownerB))).not.toContain(
      'volatile A draft'
    )
  } finally {
    probe.dispose()
    workspaceStore.replaceConventionalState(emptyPersistedWorkspaceState())
    browser.restore()
  }
})

test('cross-tab storage events refresh only the active owner conflict status', async () => {
  const storage = new MemoryStorage()
  const browser = installBrowserStorage(storage)
  const ownerA: WorkspacePersistenceOwner = { kind: 'principal', id: 'storage-event-owner-a' }
  const ownerB: WorkspacePersistenceOwner = { kind: 'principal', id: 'storage-event-owner-b' }
  const probe = mountPersistenceProvider(() => ownerA)

  try {
    await tick()
    expect(probe.ready()).toBe(true)
    expect(browser.storageListenerCount()).toBe(1)
    workspaceStore.getState().setDraft('shared', 'draft from this tab')
    await sleep(350)

    const otherOwnerWrite = createWorkspacePersistenceWriter(storage, ownerB, 'other-owner', {})
    otherOwnerWrite(recordState({ drafts: { shared: 'private other-owner draft' } }))
    const otherOwnerKey = [...storage.values.keys()].find((key) =>
      key.startsWith(workspacePersistenceRecordPrefix(ownerB))
    )
    expect(otherOwnerKey).toBeDefined()
    const readsBeforeUnrelatedEvent = storage.readKeys.length
    browser.dispatchStorage(otherOwnerKey!)
    flush()
    expect(storage.readKeys).toHaveLength(readsBeforeUnrelatedEvent)
    expect(probe.status().conflicts.shared).toBeUndefined()

    const sameOwnerWrite = createWorkspacePersistenceWriter(storage, ownerA, 'other-tab', {})
    sameOwnerWrite(recordState({ drafts: { shared: 'draft from other tab' } }))
    const sameOwnerKey = [...storage.values.keys()].find((key) =>
      key.startsWith(workspacePersistenceRecordPrefix(ownerA))
    )
    expect(sameOwnerKey).toBeDefined()
    browser.dispatchStorage(sameOwnerKey!)
    flush()
    expect(
      probe
        .status()
        .conflicts.shared?.map(({ value }) => value)
        .toSorted()
    ).toEqual(['draft from other tab', 'draft from this tab'].toSorted())
  } finally {
    probe.dispose()
    workspaceStore.replaceConventionalState(emptyPersistedWorkspaceState())
    browser.restore()
  }
})

test('older copies show the text of a Roam chat, and not what is kept beside it', () => {
  const copies = [{ value: 'typed', version: { clock: 1, writerId: 'me' } }]
  expect(
    Object.keys(conflictsInvolving({ 'roam:s:1': copies, 'roam-beside:roam:s:1': copies }, 'me'))
  ).toEqual(['roam:s:1'])
})

test('a window that opens over copies two other windows left shows no conflict', async () => {
  const storage = new MemoryStorage()
  const browser = installBrowserStorage(storage)
  const owner: WorkspacePersistenceOwner = { kind: 'principal', id: 'pop-out-opens' }
  // Two earlier windows each edited the same channel: storage keeps both copies.
  createWorkspacePersistenceWriter(
    storage,
    owner,
    'closed-window',
    {},
    { now: () => 100 }
  )(recordState({ drafts: { 'new-conversation': 'hi' } }))
  createWorkspacePersistenceWriter(
    storage,
    owner,
    'main-window',
    {},
    { now: () => 200 }
  )(recordState({ drafts: { 'new-conversation': '' } }))
  expect(Object.keys(readWorkspacePersistenceSnapshot(storage, owner).conflicts)).toEqual([
    'new-conversation',
  ])
  const probe = mountPersistenceProvider(() => owner)

  try {
    await tick()
    expect(probe.ready()).toBe(true)
    expect(probe.status().conflicts).toEqual({})
    // Another window writes again: still nothing this window edited.
    const other = createWorkspacePersistenceWriter(storage, owner, 'main-window-2', {})
    other(recordState({ drafts: { 'new-conversation': 'typed in main' } }))
    const key = [...storage.values.keys()].find((name) =>
      name.startsWith(workspacePersistenceRecordPrefix(owner))
    )
    browser.dispatchStorage(key!)
    flush()
    expect(probe.status().conflicts).toEqual({})
  } finally {
    probe.dispose()
    workspaceStore.replaceConventionalState(emptyPersistedWorkspaceState())
    browser.restore()
  }
})

test('an active session retries a failed draft write while idle', async () => {
  const storage = new MemoryStorage()
  const browser = installBrowserStorage(storage)
  const owner: WorkspacePersistenceOwner = { kind: 'principal', id: 'principal-active-write-retry' }
  const probe = mountPersistenceProvider(() => owner)

  try {
    await tick()
    expect(probe.ready()).toBe(true)
    storage.failWritesRemaining = 1
    workspaceStore.getState().setDraft('channel', 'persisted by scheduled retry')
    await sleep(1_500)
    expect(readWorkspacePersistenceSnapshot(storage, owner).state.drafts.channel).toBe(
      'persisted by scheduled retry'
    )
    expect(probe.status().problem).toBeUndefined()
  } finally {
    probe.dispose()
    workspaceStore.replaceConventionalState(emptyPersistedWorkspaceState())
    browser.restore()
  }
})

test('owner-sensitive children stay unmounted until persistence restores successfully', async () => {
  const storage = new MemoryStorage()
  const browser = installBrowserStorage(storage)
  const owner: WorkspacePersistenceOwner = { kind: 'principal', id: 'principal-gate-read' }
  storage.failEnumeration = true
  let mounts = 0
  const disposeContent = createRoot((rootDispose) => {
    const view = createComponent(WorkspacePersistenceProvider, {
      owner: () => owner,
      get children() {
        return createComponent(() => {
          return createComponent(WorkspacePersistenceGate, {
            fallback: null,
            get children() {
              return createComponent(() => {
                mounts += 1
                return null
              }, {})
            },
          })
        }, {})
      },
    })
    readAsInserted(view)
    return rootDispose
  })

  try {
    await tick()
    expect(mounts).toBe(0)

    storage.failEnumeration = false
    await sleep(1_100)
    expect(mounts).toBe(1)
  } finally {
    disposeContent()
    workspaceStore.replaceConventionalState(emptyPersistedWorkspaceState())
    browser.restore()
  }
})

test('a failed final storage write stays pending and succeeds on the next flush', () => {
  const storage = new MemoryStorage()
  const owner: WorkspacePersistenceOwner = { kind: 'principal', id: 'principal-write-retry' }
  const write = createWorkspacePersistenceWriter(storage, owner, 'writer', {})
  const persister = createWorkspaceStatePersisterForTest((state) => write(state).saved)
  const state = recordState({ drafts: { channel: 'last unsent draft' } })

  storage.failNextWrite = true
  persister.save(state)
  persister.flush()
  expect(readWorkspacePersistenceSnapshot(storage, owner).state.drafts).toEqual({})

  persister.flush()
  expect(readWorkspacePersistenceSnapshot(storage, owner).state.drafts).toEqual({
    channel: 'last unsent draft',
  })
})

test('two writers preserve divergent drafts when the second commits before the first publishes', () => {
  const storage = new MemoryStorage()
  const owner: WorkspacePersistenceOwner = { kind: 'principal', id: 'principal-race-before' }
  const writerA = createWorkspacePersistenceWriter(
    storage,
    owner,
    'writer-a',
    {},
    { now: () => 100 }
  )
  const writerB = createWorkspacePersistenceWriter(
    storage,
    owner,
    'writer-b',
    {},
    { now: () => 100 }
  )
  let resultB: ReturnType<typeof writerB> | undefined

  // A has already scanned the empty store. Before A publishes its immutable
  // record, B publishes and prunes the records A saw (none). A must not prune
  // B's unobserved record when it resumes.
  storage.beforeNextSet = () => {
    resultB = writerB(recordState({ drafts: { channel: 'draft from B' } }))
  }
  const resultA = writerA(recordState({ drafts: { channel: 'draft from A' } }))

  expect(resultA.saved).toBe(true)
  expect(resultB?.saved).toBe(true)
  const snapshot = readWorkspacePersistenceSnapshot(storage, owner)
  expect(snapshot.draftCandidates.channel?.map(({ value }) => value).toSorted()).toEqual([
    'draft from A',
    'draft from B',
  ])
  expect(snapshot.conflicts.channel?.map(({ value }) => value).toSorted()).toEqual([
    'draft from A',
    'draft from B',
  ])
})

test('two writers preserve divergent drafts when the second scans the first published record', () => {
  const storage = new MemoryStorage()
  const owner: WorkspacePersistenceOwner = { kind: 'principal', id: 'principal-race-after' }
  const writerA = createWorkspacePersistenceWriter(
    storage,
    owner,
    'writer-a',
    {},
    { now: () => 100 }
  )
  const writerB = createWorkspacePersistenceWriter(
    storage,
    owner,
    'writer-b',
    {},
    { now: () => 100 }
  )
  let resultB: ReturnType<typeof writerB> | undefined

  // B runs after A's setItem has committed but before A prunes its scanned
  // keys. B must merge A's candidate into its own replacement record.
  storage.afterNextSet = () => {
    resultB = writerB(recordState({ drafts: { channel: 'draft from B' } }))
  }
  const resultA = writerA(recordState({ drafts: { channel: 'draft from A' } }))

  expect(resultA.saved).toBe(true)
  expect(resultB?.saved).toBe(true)
  const snapshot = readWorkspacePersistenceSnapshot(storage, owner)
  expect(snapshot.draftCandidates.channel?.map(({ value }) => value).toSorted()).toEqual([
    'draft from A',
    'draft from B',
  ])
  expect(snapshot.conflicts.channel?.map(({ value }) => value).toSorted()).toEqual([
    'draft from A',
    'draft from B',
  ])
  expect(snapshot.state.drafts.channel).toBe('draft from B')
})

test('workspace records and conflicting drafts remain isolated by owner', () => {
  const storage = new MemoryStorage()
  const ownerA: WorkspacePersistenceOwner = { kind: 'principal', id: 'principal-isolation-a' }
  const ownerB: WorkspacePersistenceOwner = { kind: 'principal', id: 'principal-isolation-b' }
  const writerA = createWorkspacePersistenceWriter(
    storage,
    ownerA,
    'writer-a',
    {},
    { now: () => 100 }
  )
  const writerB = createWorkspacePersistenceWriter(
    storage,
    ownerB,
    'writer-b',
    {},
    { now: () => 100 }
  )

  expect(writerA(recordState({ drafts: { sameChannelId: 'A private draft' } })).saved).toBe(true)
  expect(writerB(recordState({ drafts: { sameChannelId: 'B private draft' } })).saved).toBe(true)

  const snapshotA = readWorkspacePersistenceSnapshot(storage, ownerA)
  const snapshotB = readWorkspacePersistenceSnapshot(storage, ownerB)
  expect(snapshotA.state.drafts).toEqual({ sameChannelId: 'A private draft' })
  expect(snapshotB.state.drafts).toEqual({ sameChannelId: 'B private draft' })
  expect(snapshotA.conflicts).toEqual({})
  expect(snapshotB.conflicts).toEqual({})
})

test('an owner transition flushes pending drafts only into the retired owner record', async () => {
  const storage = new MemoryStorage()
  const browser = installBrowserStorage(storage)
  const ownerA: WorkspacePersistenceOwner = { kind: 'principal', id: 'principal-a-transition' }
  const ownerB: WorkspacePersistenceOwner = { kind: 'principal', id: 'principal-b-transition' }
  const seedA1 = createWorkspacePersistenceWriter(
    storage,
    ownerA,
    'seed-a1',
    {},
    { now: () => 100 }
  )
  const seedA2 = createWorkspacePersistenceWriter(
    storage,
    ownerA,
    'seed-a2',
    {},
    { now: () => 100 }
  )
  seedA1(recordState({ drafts: { 'channel-a': 'A old candidate one' } }))
  seedA2(recordState({ drafts: { 'channel-a': 'A old candidate two' } }))
  const [owner, setOwner] = createSignal<WorkspacePersistenceOwner | undefined>(ownerA)
  const probe = mountPersistenceProvider(owner)

  try {
    await tick()
    expect(probe.ready()).toBe(true)
    workspaceStore.getState().setDraft('channel-a', 'A private unsent draft')
    // The owner switch is the final flush for A. A transient failure must not
    // cause the pending draft to be written under B or discarded on teardown.
    storage.failWritesRemaining = 2
    setOwner(ownerB)
    await tick()

    const retiredFailureStatus = probe.status()
    expect(retiredFailureStatus.problem).toBe('storage-write-failed')
    expect(JSON.stringify(retiredFailureStatus)).not.toContain('A old candidate')
    await sleep(1_100)
    const snapshotA = readWorkspacePersistenceSnapshot(storage, ownerA)
    const snapshotB = readWorkspacePersistenceSnapshot(storage, ownerB)
    expect(snapshotA.state.drafts['channel-a']).toBe('A private unsent draft')
    expect(snapshotB.state.drafts['channel-a']).toBeUndefined()
    expect(storage.failNextWrite).toBe(false)
    expect(
      [...storage.values.entries()]
        .filter(([key]) => key.startsWith(workspacePersistenceOwnerKey(ownerB)))
        .every(([, value]) => !value.includes('A private unsent draft'))
    ).toBe(true)
    expect(probe.ready()).toBe(true)
    expect(probe.status().problem).toBeUndefined()
    expect(JSON.stringify(probe.status())).not.toContain('A old candidate')
  } finally {
    probe.dispose()
    workspaceStore.replaceConventionalState(emptyPersistedWorkspaceState())
    browser.restore()
  }
})

test('returning to an owner waits for its old retry before accepting newer navigation state', async () => {
  const storage = new MemoryStorage()
  const browser = installBrowserStorage(storage)
  const ownerA: WorkspacePersistenceOwner = { kind: 'principal', id: 'principal-return-retry-a' }
  const ownerB: WorkspacePersistenceOwner = { kind: 'principal', id: 'principal-return-retry-b' }
  createWorkspacePersistenceWriter(
    storage,
    ownerA,
    'seed-return-a',
    {}
  )(recordState({ selectedWorkspaceId: 'A persisted selection' }))
  createWorkspacePersistenceWriter(
    storage,
    ownerB,
    'seed-return-b',
    {}
  )(recordState({ selectedWorkspaceId: 'B persisted selection' }))
  const [owner, setOwner] = createSignal<WorkspacePersistenceOwner | undefined>(ownerA)
  const probe = mountPersistenceProvider(owner)

  try {
    await tick()
    expect(probe.ready()).toBe(true)
    workspaceStore.getState().setSelectedWorkspaceId('A queued stale selection')
    // A's two owner-close writes fail. Closing B consumes the next two too,
    // leaving the delayed retries to persist after the switch back to A.
    storage.failWritesRemaining = 4
    setOwner(ownerB)
    await tick()
    expect(probe.ready()).toBe(true)

    setOwner(ownerA)
    await tick()
    expect(probe.ready()).toBe(false)
    expect(probe.status().problem).toBe('storage-write-failed')

    await sleep(1_100)
    expect(probe.ready()).toBe(true)
    expect(workspaceStore.getState().selectedWorkspaceId).toBe('A queued stale selection')
    workspaceStore.getState().setSelectedWorkspaceId('A new selection')
    await sleep(350)

    expect(readWorkspacePersistenceSnapshot(storage, ownerA).state.selectedWorkspaceId).toBe(
      'A new selection'
    )
    expect(readWorkspacePersistenceSnapshot(storage, ownerB).state.selectedWorkspaceId).toBe(
      'B persisted selection'
    )
    await sleep(1_100)
    expect(readWorkspacePersistenceSnapshot(storage, ownerA).state.selectedWorkspaceId).toBe(
      'A new selection'
    )
  } finally {
    probe.dispose()
    workspaceStore.replaceConventionalState(emptyPersistedWorkspaceState())
    browser.restore()
  }
})

test('session-only continuation pauses a persistently failing retired owner queue', async () => {
  const storage = new MemoryStorage()
  const browser = installBrowserStorage(storage)
  const ownerA: WorkspacePersistenceOwner = { kind: 'principal', id: 'principal-paused-queue-a' }
  const ownerB: WorkspacePersistenceOwner = { kind: 'principal', id: 'principal-paused-queue-b' }
  createWorkspacePersistenceWriter(
    storage,
    ownerA,
    'seed-paused-a',
    {}
  )(recordState({ drafts: { channel: 'A saved draft' } }))
  createWorkspacePersistenceWriter(
    storage,
    ownerB,
    'seed-paused-b',
    {}
  )(recordState({ drafts: { channel: 'B saved draft' } }))
  const [owner, setOwner] = createSignal<WorkspacePersistenceOwner | undefined>(ownerA)
  const probe = mountPersistenceProvider(owner)
  let disposed = false

  try {
    await tick()
    expect(probe.ready()).toBe(true)
    workspaceStore.getState().setDraft('channel', 'A pending draft')
    storage.failWritePrefix = workspacePersistenceOwnerKey(ownerA)
    storage.failWritesForPrefixAlways = true

    setOwner(ownerB)
    await tick()
    expect(probe.ready()).toBe(true)
    setOwner(ownerA)
    await tick()
    expect(probe.ready()).toBe(false)
    expect(probe.status().problem).toBe('storage-write-failed')

    probe.continueSessionOnly()
    flush()
    expect(probe.ready()).toBe(true)
    expect(probe.status().problem).toBe('session-only')
    const writesAtSessionStart = storage.writes
    const savedRecordsAtSessionStart = new Map(storage.values)
    workspaceStore.getState().setDraft('channel', 'A volatile session draft')
    await sleep(1_100)

    expect(storage.writes).toBe(writesAtSessionStart)
    expect(storage.values).toEqual(savedRecordsAtSessionStart)
    expect(workspaceStore.getState().drafts.channel).toBe('A volatile session draft')

    // Leaving the explicitly volatile owner resumes its queued persistence
    // retry. The simulated storage failure keeps saved records unchanged.
    probe.dispose()
    disposed = true
    await sleep(1_100)
    expect(storage.writes).toBeGreaterThan(writesAtSessionStart)
    expect(storage.values).toEqual(savedRecordsAtSessionStart)
    expect(workspaceStore.getState().drafts.channel).toBeUndefined()
  } finally {
    if (!disposed) probe.dispose()
    workspaceStore.replaceConventionalState(emptyPersistedWorkspaceState())
    browser.restore()
  }
})

function createWorkspaceStatePersisterForTest(write: (state: PersistedWorkspaceState) => boolean) {
  // Import lazily so this file exercises the same trailing persister the
  // provider owns, while keeping the test's storage writer injectable.
  return createWorkspaceStatePersister(write)
}

test('a draft left by an earlier session is replaced when this session edits it, not kept as a conflict', () => {
  const storage = new MemoryStorage()
  const owner: WorkspacePersistenceOwner = { kind: 'principal', id: 'principal-relaunch' }
  const earlier = createWorkspacePersistenceWriter(
    storage,
    owner,
    'launch-1',
    {},
    { now: () => 100 }
  )
  expect(earlier(recordState({ drafts: { channel: 'left from yesterday' } })).saved).toBe(true)

  // The app relaunches: a new writer restores the stored draft and the user edits it.
  const restored = readWorkspacePersistenceSnapshot(storage, owner)
  const later = createWorkspacePersistenceWriter(
    storage,
    owner,
    'launch-2',
    restored.state.drafts,
    { now: () => 200 }
  )
  const result = later(recordState({ drafts: { channel: 'hi' } }))

  expect(result.saved).toBe(true)
  expect(result.conflicts).toEqual({})
  const snapshot = readWorkspacePersistenceSnapshot(storage, owner)
  expect(snapshot.conflicts).toEqual({})
  expect(snapshot.state.drafts.channel).toBe('hi')
})

test('a record with one part this version cannot read still gives back its drafts', () => {
  const owner: WorkspacePersistenceOwner = { kind: 'principal', id: 'principal-newer' }
  const damage: ((record: any) => void)[] = [
    (record) => (record.state.activeSurface = 'a-newer-surface'),
    (record) => (record.state.sidebarGroupBy = { workspace: 'a-newer-grouping' }),
    (record) => (record.state.drafts.other = { text: 'rich' }),
    (record) => (record.draftVersions = null),
    (record) => (record.draftConflicts = { channel: [{ value: 'one copy' }] }),
  ]
  for (const change of damage) {
    const storage = new MemoryStorage()
    const earlier = createWorkspacePersistenceWriter(storage, owner, 'newer-app', {})
    earlier(recordState({ drafts: { channel: 'typed' }, selectedChannelId: 'channel' }))
    const [key] = storage.values.keys()
    const record = JSON.parse(storage.values.get(key!)!)
    change(record)
    const raw = JSON.stringify(record)
    storage.values.set(key!, raw)

    const restored = readWorkspacePersistenceSnapshot(storage, owner)
    expect(restored.state.drafts).toEqual({ channel: 'typed' })
    expect(restored.state.selectedChannelId).toBe('channel')

    // Saving prunes the record; what could not be read is kept beside it.
    const write = createWorkspacePersistenceWriter(storage, owner, 'this', restored.state.drafts)
    expect(write(restored.state).saved).toBe(true)
    expect(storage.values.get(`${key}:quarantine:v1`)).toBe(raw)
    expect(readWorkspacePersistenceSnapshot(storage, owner).state.drafts.channel).toBe('typed')
  }
})

test('a New conversation draft of one workspace does not open in another after a reload', async () => {
  const storage = new MemoryStorage()
  const browser = installBrowserStorage(storage)
  const owner: WorkspacePersistenceOwner = { kind: 'principal', id: 'new-conversation-draft-owner' }
  let mount = mountPersistenceProvider(() => owner)
  try {
    await tick()
    expect(mount.ready()).toBe(true)
    workspaceStore.getState().switchWorkspace('workspace-work')
    await tick()
    workspaceStore.getState().setDraft(NEW_CONVERSATION_DRAFT, 'Only for Work')
    workspaceStore.getState().setDraft('channel-work', 'Kept with its channel')
    await sleep(500)
    // Through a third workspace at once, before anything is saved in between.
    workspaceStore.getState().switchWorkspace('workspace-third')
    await tick()
    workspaceStore.getState().switchWorkspace('workspace-home')
    await sleep(500)

    // The window closes and opens again.
    mount.dispose()
    await tick()
    mount = mountPersistenceProvider(() => owner)
    await tick()

    expect(mount.ready()).toBe(true)
    expect(workspaceStore.snapshot().selectedWorkspaceId).toBe('workspace-home')
    expect(workspaceStore.snapshot().drafts[NEW_CONVERSATION_DRAFT] ?? '').toBe('')
    expect(workspaceStore.snapshot().drafts['channel-work']).toBe('Kept with its channel')
  } finally {
    mount.dispose()
    browser.restore()
  }
})

test('opening the signed-in workspace keeps a New conversation draft of this computer’s own', async () => {
  const browser = installBrowserStorage(new MemoryStorage())
  const local: WorkspacePersistenceOwner = { kind: 'device-local', id: 'this-computer' }
  const account: WorkspacePersistenceOwner = { kind: 'principal', id: 'signed-in-person' }
  let mount = mountPersistenceProvider(() => local)
  try {
    await tick()
    workspaceStore.getState().switchWorkspace('this-computer')
    workspaceStore.getState().setDraft(NEW_CONVERSATION_DRAFT, 'Half a sentence')
    // The desktop unmounts the local workspace, opens the signed-in one, then mounts it.
    mount.dispose()
    workspaceStore.getState().switchWorkspace('workspace-work')
    mount = mountPersistenceProvider(() => account)
    await tick()
    expect(workspaceStore.snapshot().drafts[NEW_CONVERSATION_DRAFT] ?? '').toBe('')

    mount.dispose()
    mount = mountPersistenceProvider(() => local)
    await tick()
    expect(workspaceStore.snapshot().drafts[NEW_CONVERSATION_DRAFT]).toBe('Half a sentence')
  } finally {
    mount.dispose()
    browser.restore()
  }
})
