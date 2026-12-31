import {
  createContext,
  createComponent,
  createEffect,
  createRoot,
  createSignal,
  onSettled,
  Show,
  useContext,
  type Accessor,
  type Component,
} from 'solid-js'
import { type JSX } from '@solidjs/web'
import { workspaceStore, type WorkspaceState } from '@adea-ai/state'

import { createWorkspaceStatePersister } from './workspace-state-persister'
import {
  browserWorkspacePersistenceStorage,
  conflictsInvolving,
  createWorkspacePersistenceReadCache,
  createWorkspacePersistenceWriter,
  emptyPersistedWorkspaceState,
  readWorkspacePersistenceSnapshotCached,
  workspacePersistenceRecordPrefix,
  type PersistedWorkspaceState,
  type WorkspacePersistenceOwner,
  type WorkspacePersistenceStatus,
} from './workspace-persistence-storage'

export {
  MAX_WORKSPACE_PERSISTENCE_RECORDS,
  createWorkspacePersistenceWriter,
  readWorkspacePersistenceSnapshot,
  validatePersistedState,
  workspacePersistenceOwnerKey,
  workspacePersistenceRecordKey,
  workspacePersistenceRecordPrefix,
} from './workspace-persistence-storage'
export type {
  DraftCandidate,
  DraftVersion,
  PersistedWorkspaceState,
  WorkspaceDraftConflicts,
  WorkspacePersistenceOwner,
  WorkspacePersistenceProblem,
  WorkspacePersistenceSnapshot,
  WorkspacePersistenceStatus,
  WorkspacePersistenceWriteResult,
} from './workspace-persistence-storage'

const NEVER_READY: Accessor<boolean> = () => false
const EMPTY_STATUS: WorkspacePersistenceStatus = { conflicts: {}, recordCount: 0 }
const STORAGE_READ_RETRY_MS = 1_000
const ACTIVE_WRITE_RETRY_LIMIT = 3

type PersistenceContextValue = Readonly<{
  ready: Accessor<boolean>
  status: Accessor<WorkspacePersistenceStatus>
  continueSessionOnly: Accessor<() => void>
}>

type PersistenceLease = Readonly<{
  update(owner: WorkspacePersistenceOwner | undefined): void
  continueSessionOnly(): void
  dispose(): void
}>

type PersistenceSession = Readonly<{
  ownerKey: string
  unsubscribe: () => void
  cleanupListeners: () => void
  deactivate: () => void
  flush: () => boolean
  flushLatest: () => boolean
}>

type RetiredPersistenceSession = Readonly<{
  ownerKey: string
  flush: () => boolean
}>

// Optional: the hooks below fail closed outside the provider, so the default is null.
const PersistenceContext = createContext<PersistenceContextValue | null>(null)

function ownerToken(owner: WorkspacePersistenceOwner | undefined): string | undefined {
  if (!owner || !owner.id.trim()) return undefined
  return JSON.stringify([owner.kind, owner.id])
}

/**
 * Resolve the local persistence owner from the host's stable principal or
 * durable device-local workspace identity. A guest principal deliberately uses
 * the same key before and after a same-id claim; a claim onto an existing
 * account naturally selects that account's separate key.
 */
export function resolveWorkspacePersistenceOwner(
  input: Readonly<{
    principalId?: string | null
    deviceLocal?: boolean
    deviceLocalWorkspaceId?: string
  }>
): WorkspacePersistenceOwner | undefined {
  if (input.deviceLocal) {
    const id = input.deviceLocalWorkspaceId?.trim()
    return id ? { kind: 'device-local', id } : undefined
  }
  const id = input.principalId?.trim()
  return id ? { kind: 'principal', id } : undefined
}

// From a plain snapshot of the state (a store listener's, or `workspaceStore.snapshot()`). The
// nested collections are immutable in Solid snapshots; the storage writer copies them only on an
// actual write, so debounced/unchanged saves do not clone a large drafts map.
function persistedState(state: WorkspaceState): PersistedWorkspaceState {
  return {
    activeSurface: state.activeSurface,
    collapsedProjectIds: state.collapsedProjectIds,
    drafts: state.drafts,
    selectedAgentId: state.selectedAgentId,
    selectedChannelId: state.selectedChannelId,
    selectedProjectId: state.selectedProjectId,
    selectedTaskId: state.selectedTaskId,
    selectedWorkspaceId: state.selectedWorkspaceId,
    sidebarGroupBy: state.sidebarGroupBy,
    threadRootMessageId: state.threadRootMessageId,
  }
}

const resetPersistedState = () =>
  workspaceStore.replaceConventionalState(emptyPersistedWorkspaceState())

function createPersistenceCoordinator() {
  const leases = new Map<
    symbol,
    {
      owner: WorkspacePersistenceOwner | undefined
      setReady: (ready: boolean) => void
      setStatus: (status: WorkspacePersistenceStatus) => void
    }
  >()
  let activeOwnerKey: string | undefined
  let sessionOnlyOwnerKey: string | undefined
  let currentSession: PersistenceSession | undefined
  let currentStatus = EMPTY_STATUS
  let storageReadRetry: ReturnType<typeof setTimeout> | undefined
  const retiredSessions = new Map<number, RetiredPersistenceSession>()
  let nextRetiredSessionId = 0
  let retiredRetry: ReturnType<typeof setTimeout> | undefined
  let activeWriteRetry: ReturnType<typeof setTimeout> | undefined

  const cancelStorageReadRetry = () => {
    if (storageReadRetry === undefined) return
    clearTimeout(storageReadRetry)
    storageReadRetry = undefined
  }

  const cancelActiveWriteRetry = () => {
    if (activeWriteRetry === undefined) return
    clearTimeout(activeWriteRetry)
    activeWriteRetry = undefined
  }

  const publishReady = (ready: boolean) => {
    for (const lease of leases.values()) lease.setReady(ready)
  }
  const publishStatus = (status: WorkspacePersistenceStatus) => {
    currentStatus = status
    const visibleStatus =
      retiredSessions.size > 0 &&
      status.problem !== 'storage-read-failed' &&
      status.problem !== 'storage-unavailable' &&
      status.problem !== 'session-only'
        ? { ...status, problem: 'storage-write-failed' as const }
        : status
    for (const lease of leases.values()) lease.setStatus(visibleStatus)
  }

  const hasRunnableRetiredSessions = () => {
    for (const session of retiredSessions.values())
      if (session.ownerKey !== sessionOnlyOwnerKey) return true
    return false
  }

  const cancelRetiredRetryIfPaused = () => {
    if (hasRunnableRetiredSessions() || retiredRetry === undefined) return
    clearTimeout(retiredRetry)
    retiredRetry = undefined
  }

  const scheduleRetiredRetry = () => {
    if (retiredRetry !== undefined || !hasRunnableRetiredSessions()) return
    retiredRetry = setTimeout(() => {
      retiredRetry = undefined
      let stillPending = false
      for (const [id, session] of retiredSessions) {
        if (session.ownerKey === sessionOnlyOwnerKey) {
          stillPending = true
          continue
        }
        if (session.flush()) retiredSessions.delete(id)
        else stillPending = true
      }
      publishStatus(currentStatus)
      reconcile()
      if (stillPending) scheduleRetiredRetry()
    }, STORAGE_READ_RETRY_MS)
  }

  const flushRetiredSessions = () => {
    for (const [id, session] of retiredSessions) {
      if (session.ownerKey === sessionOnlyOwnerKey) continue
      if (session.flush()) retiredSessions.delete(id)
    }
    publishStatus(currentStatus)
    if (retiredSessions.size > 0) scheduleRetiredRetry()
  }

  const closeSession = () => {
    const session = currentSession
    currentSession = undefined
    if (!session) return
    session.unsubscribe()
    session.cleanupListeners()
    cancelActiveWriteRetry()
    // A retired owner's write result must not publish conflicts/status into
    // the newly active owner's UI while its queued flush is retried.
    session.deactivate()
    // The session's writer captured its owner and key. A delayed flush from
    // this point can only save to that previous owner's record namespace.
    // Retry once at the owner boundary so a transient final-write failure does
    // not discard the old owner's pending snapshot when the session is retired.
    if (!session.flushLatest() && !session.flushLatest()) {
      retiredSessions.set(++nextRetiredSessionId, session)
      publishStatus(currentStatus)
      scheduleRetiredRetry()
    }
  }

  const hasRetiredOwner = (key: string) => {
    for (const session of retiredSessions.values()) if (session.ownerKey === key) return true
    return false
  }

  const activate = (owner: WorkspacePersistenceOwner, key: string): boolean => {
    resetPersistedState()
    const storage = browserWorkspacePersistenceStorage()
    const readCache = createWorkspacePersistenceReadCache()
    const snapshot = readWorkspacePersistenceSnapshotCached(storage, owner, readCache)
    if (!storage || snapshot.problem === 'storage-read-failed') {
      // Do not restore defaults or write a fresh record when local storage is
      // unavailable or the owner's records could not be read: a newer empty
      // snapshot could supersede saved state. Keep the surface gated and retry.
      const problem = snapshot.problem ?? 'storage-unavailable'
      publishStatus({
        conflicts: {},
        recordCount: snapshot.records.length,
        problem,
      })
      publishReady(false)
      storageReadRetry = setTimeout(() => {
        storageReadRetry = undefined
        reconcile()
      }, STORAGE_READ_RETRY_MS)
      return false
    }
    workspaceStore.getState().restoreConventionalState(snapshot.state)

    const writerId = createWriterId()
    const write = createWorkspacePersistenceWriter(
      storage,
      owner,
      writerId,
      snapshot.state.drafts,
      { readCache, initialSnapshot: snapshot }
    )
    let sessionActive = true
    let remainingWriteRetries = ACTIVE_WRITE_RETRY_LIMIT
    let persister: ReturnType<typeof createWorkspaceStatePersister<PersistedWorkspaceState>>
    const scheduleActiveWriteRetry = () => {
      if (!sessionActive || activeWriteRetry !== undefined || remainingWriteRetries <= 0) return
      remainingWriteRetries -= 1
      activeWriteRetry = setTimeout(() => {
        activeWriteRetry = undefined
        if (!sessionActive) return
        persister.flush()
      }, STORAGE_READ_RETRY_MS)
    }
    persister = createWorkspaceStatePersister<PersistedWorkspaceState>((pending) => {
      const result = write(persistedState(pending as WorkspaceState))
      if (sessionActive) {
        publishStatus({
          conflicts: conflictsInvolving(result.conflicts, writerId),
          recordCount: result.recordCount,
          ...(result.problem ? { problem: result.problem } : {}),
        })
        if (!result.saved) scheduleActiveWriteRetry()
        else {
          remainingWriteRetries = ACTIVE_WRITE_RETRY_LIMIT
          cancelActiveWriteRetry()
        }
      }
      return result.saved
    })
    const writeNow = (state: WorkspaceState | PersistedWorkspaceState) => {
      remainingWriteRetries = ACTIVE_WRITE_RETRY_LIMIT
      cancelActiveWriteRetry()
      persister.save(state)
    }
    writeNow(snapshot.state)
    // The store owns the subscription, so a lease may reconcile from an onSettled or an effect
    // (where no primitive may be made); `unsubscribe` ends it with the session.
    const unsubscribe = workspaceStore.subscribe(writeNow)
    const flushLatest = () => {
      writeNow(workspaceStore.snapshot())
      return persister.flush()
    }
    if (typeof window !== 'undefined') {
      const recordPrefix = workspacePersistenceRecordPrefix(owner)
      const flushWhenHidden = () => {
        if (document.visibilityState === 'hidden') {
          flushLatest()
          flushRetiredSessions()
        }
      }
      const flushOnPageHide = () => {
        flushLatest()
        flushRetiredSessions()
      }
      const refreshOwnerStatus = (event: StorageEvent) => {
        if (
          !sessionActive ||
          currentSession?.ownerKey !== key ||
          activeOwnerKey !== key ||
          sessionOnlyOwnerKey === key ||
          event.storageArea !== storage ||
          (event.key !== null && !event.key.startsWith(recordPrefix))
        )
          return

        const latest = readWorkspacePersistenceSnapshotCached(storage, owner, readCache)
        if (latest.problem) {
          publishStatus({
            ...currentStatus,
            recordCount: latest.records.length,
            problem: latest.problem,
          })
          return
        }

        // Another tab may have a newer draft in the same channel. Surface its
        // conflict candidates when this tab edited that channel too, but leave
        // this tab's live store untouched; the owner can choose what to restore
        // without losing an in-memory edit.
        publishStatus({
          conflicts: conflictsInvolving(latest.conflicts, writerId),
          recordCount: latest.records.length,
          ...(currentStatus.problem ? { problem: currentStatus.problem } : {}),
        })
      }
      window.addEventListener('pagehide', flushOnPageHide)
      window.addEventListener('storage', refreshOwnerStatus)
      document.addEventListener('visibilitychange', flushWhenHidden)
      currentSession = {
        ownerKey: key,
        unsubscribe,
        cleanupListeners: () => {
          window.removeEventListener('pagehide', flushOnPageHide)
          window.removeEventListener('storage', refreshOwnerStatus)
          document.removeEventListener('visibilitychange', flushWhenHidden)
        },
        deactivate: () => {
          sessionActive = false
        },
        flush: persister.flush,
        flushLatest,
      }
    } else {
      currentSession = {
        ownerKey: key,
        unsubscribe,
        cleanupListeners: () => undefined,
        deactivate: () => {
          sessionActive = false
        },
        flush: persister.flush,
        flushLatest,
      }
    }
    activeOwnerKey = key
    // A window that just opened has edited nothing: copies other windows left are not its conflict.
    publishStatus({
      conflicts: conflictsInvolving(snapshot.conflicts, writerId),
      recordCount: snapshot.records.length,
      ...(snapshot.problem ? { problem: snapshot.problem } : {}),
    })
    return true
  }

  // The coordinator's own bookkeeping, run from a lease's onSettled or effect. It reads the
  // store only through `workspaceStore.snapshot()`, so it never subscribes the caller.
  const reconcile = () => {
    cancelStorageReadRetry()
    const entries = [...leases.values()]
    if (entries.length === 0) {
      publishReady(false)
      if (currentSession) {
        closeSession()
        activeOwnerKey = undefined
        resetPersistedState()
        publishStatus(EMPTY_STATUS)
      }
      return
    }

    const tokens = entries.map(({ owner }) => ownerToken(owner))
    const targetToken = tokens[0]
    const consistent = Boolean(targetToken) && tokens.every((token) => token === targetToken)
    if (!consistent || !targetToken) {
      publishReady(false)
      if (currentSession) {
        closeSession()
        activeOwnerKey = undefined
        resetPersistedState()
        publishStatus(EMPTY_STATUS)
      }
      if (sessionOnlyOwnerKey !== undefined) {
        sessionOnlyOwnerKey = undefined
        resetPersistedState()
        publishStatus(EMPTY_STATUS)
        scheduleRetiredRetry()
      }
      return
    }

    if (targetToken === activeOwnerKey && currentSession) {
      publishStatus(currentStatus)
      publishReady(true)
      return
    }

    if (targetToken === sessionOnlyOwnerKey) {
      publishReady(true)
      return
    }

    publishReady(false)
    closeSession()
    activeOwnerKey = undefined
    if (sessionOnlyOwnerKey !== undefined) {
      sessionOnlyOwnerKey = undefined
      resetPersistedState()
      scheduleRetiredRetry()
    }
    publishStatus(EMPTY_STATUS)
    const owner = entries[0]!.owner!
    if (hasRetiredOwner(targetToken)) {
      // Do not reopen this owner's UI while its previous session can still
      // publish a stale full snapshot. Drain the owner-bound retry first; then
      // restore from its final record and let new edits start a fresh session.
      publishStatus({ conflicts: {}, recordCount: 0, problem: 'storage-write-failed' })
      scheduleRetiredRetry()
      return
    }
    if (activate(owner, targetToken)) publishReady(true)
  }

  return {
    register(
      owner: WorkspacePersistenceOwner | undefined,
      setReady: (ready: boolean) => void,
      setStatus: (status: WorkspacePersistenceStatus) => void
    ): PersistenceLease {
      const id = Symbol('workspace-persistence-owner')
      leases.set(id, { owner, setReady, setStatus })
      setReady(false)
      setStatus(currentStatus)
      reconcile()
      return {
        update(nextOwner) {
          const entry = leases.get(id)
          if (!entry || ownerToken(entry.owner) === ownerToken(nextOwner)) return
          entry.owner = nextOwner
          reconcile()
        },
        continueSessionOnly() {
          const entries = [...leases.values()]
          const tokens = entries.map(({ owner: leaseOwner }) => ownerToken(leaseOwner))
          const targetToken = ownerToken(leases.get(id)?.owner)
          if (
            !targetToken ||
            tokens.length === 0 ||
            tokens.some((token) => token !== targetToken) ||
            (currentStatus.problem !== 'storage-unavailable' &&
              currentStatus.problem !== 'storage-read-failed' &&
              !(
                currentStatus.problem === 'storage-write-failed' &&
                !currentSession &&
                hasRetiredOwner(targetToken)
              ))
          )
            return
          closeSession()
          cancelStorageReadRetry()
          activeOwnerKey = undefined
          sessionOnlyOwnerKey = targetToken
          resetPersistedState()
          publishReady(true)
          publishStatus({ ...currentStatus, conflicts: {}, problem: 'session-only' })
          cancelRetiredRetryIfPaused()
        },
        dispose() {
          if (!leases.delete(id)) return
          setReady(false)
          if (leases.size === 0 && sessionOnlyOwnerKey !== undefined) {
            sessionOnlyOwnerKey = undefined
            resetPersistedState()
            publishStatus(EMPTY_STATUS)
            scheduleRetiredRetry()
          }
          reconcile()
        },
      }
    },
  }
}

// Created outside a component owner so one short-lived mount cannot dispose
// the shared persistence coordinator while another view still uses it.
const persistenceCoordinator = createRoot(createPersistenceCoordinator)

function createWriterId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
      return crypto.randomUUID()
  } catch {
    // Non-secure or constrained webviews can omit randomUUID.
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
}

/** One app-level persistence owner shared by the three workspace hook sites. */
export function WorkspacePersistenceProvider(props: {
  owner: Accessor<WorkspacePersistenceOwner | undefined>
  children: JSX.Element
}) {
  const [ready, setReady] = createSignal(false)
  const [status, setStatus] = createSignal<WorkspacePersistenceStatus>(EMPTY_STATUS)
  // The function form computes the initial value, so it returns the no-op to hold.
  const [continueSessionOnly, setContinueSessionOnly] = createSignal<() => void>(
    () => () => undefined
  )
  let lease: PersistenceLease | undefined

  onSettled(() => {
    if (typeof window === 'undefined') return
    lease = persistenceCoordinator.register(props.owner(), setReady, setStatus)
    setContinueSessionOnly(() => () => lease?.continueSessionOnly())
    // The coordinator synchronously flushes and resets shared state at teardown.
    // A cleanup returned from onSettled runs in Solid's imperative callback scope.
    return () => {
      lease?.dispose()
      lease = undefined
    }
  })
  createEffect(
    () => props.owner(),
    (owner) => {
      lease?.update(owner)
    }
  )

  return createComponent(PersistenceContext, {
    value: { ready, status, continueSessionOnly },
    get children() {
      return props.children
    },
  })
}

/** Returns false outside the host's owner provider; unscoped callers fail closed. */
export function useWorkspacePersistence(): Accessor<boolean> {
  return useContext(PersistenceContext)?.ready ?? NEVER_READY
}

/**
 * `Show` with element children. `createComponent` types a component from its last overload (a
 * render callback), so the element-children overload is named here.
 */
const ShowWhen = Show as Component<{
  when: boolean
  fallback?: JSX.Element
  children: JSX.Element
}>

/** Keeps owner-sensitive workspace content unmounted until its cache is safe. */
export function WorkspacePersistenceGate(props: { fallback: JSX.Element; children: JSX.Element }) {
  const ready = useWorkspacePersistence()
  return createComponent(ShowWhen, {
    get when() {
      return ready()
    },
    // A boolean `when`: keyed or not, the content mounts each time it turns true.
    get fallback() {
      return props.fallback
    },
    get children() {
      return props.children
    },
  })
}

/** Persistence and conflict state for the workspace host's recovery notice. */
export function useWorkspacePersistenceStatus(): Accessor<WorkspacePersistenceStatus> {
  return useContext(PersistenceContext)?.status ?? (() => EMPTY_STATUS)
}

/** Explicitly continues in volatile memory after the user accepts session-only use. */
export function useContinueWorkspaceSessionOnly(): Accessor<() => void> {
  return useContext(PersistenceContext)?.continueSessionOnly ?? (() => () => undefined)
}
