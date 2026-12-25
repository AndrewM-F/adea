import {
  createEffect,
  createMemo,
  createRoot,
  createStore,
  deep,
  getOwner,
  reconcile,
  runWithOwner,
  snapshot,
  type Accessor,
  type Owner,
} from 'solid-js'
import type { SidebarGroupMode, WorkspaceViewMode } from '@adea-ai/types'

/** The workspace sidebar's grouping of the active workspace (ADR 0011). */
export type SidebarGroupBy = SidebarGroupMode

export type WorkspaceState = {
  cameraViewMode: WorkspaceViewMode
  selectedWorkspaceId: string | null
  selectedProjectId: string | null
  selectedChannelId: string | null
  selectedTaskId: string | null
  selectedAgentId: string | null
  selectedRuntimeNodeId: string | null
  selectedDevProjectId: string | null
  selectedRuntimeSessionId: string | null
  selectedDevPaneId: string | null
  threadRootMessageId: string | null
  activeSurface: 'agents' | 'conversation' | 'synced' | 'tasks'
  /**
   * Agent view shows a new, empty conversation in place of the selected one until its first
   * message is sent. Panels beside the chat (Threads) follow the conversation shown, not the
   * selection underneath it. Transient: never persisted.
   */
  newConversationOpen: boolean
  /**
   * Collapsed cloud projects. Dev, Chat and Virtual render the same cloud
   * project ids, so one set serves every view's sidebar.
   */
  collapsedProjectIds: readonly string[]
  /** The sidebar grouping chosen for each workspace, keyed by workspace id. */
  sidebarGroupBy: Readonly<Record<string, SidebarGroupBy>>
  devFocusMode: boolean
  drafts: Readonly<Record<string, string>>
  /**
   * What is attached to each conversation's draft, by artifact id. It leaves with the drafts when
   * the workspace or the person changes, but is never persisted.
   */
  draftAttachments: Readonly<Record<string, readonly string[]>>
  /** Transient invalidation markers; never persisted or interpreted as authorization. */
  conversationAudienceEpochs: Readonly<Record<string, number>>
  invalidateConversationAudience: (workspaceId: string) => void
  mobileSidebarOpen: boolean
  globalPanel: 'plugins' | 'search' | 'settings' | null
  setCameraViewMode: (mode: WorkspaceViewMode) => void
  setSelectedWorkspaceId: (workspaceId: string | null) => void
  switchWorkspace: (
    workspaceId: string | null,
    options?: { preserveDevSelection?: boolean }
  ) => void
  setSelectedProjectId: (projectId: string | null) => void
  setSelectedChannelId: (channelId: string | null) => void
  setSelectedTaskId: (taskId: string | null) => void
  setSelectedAgentId: (agentId: string | null) => void
  setSelectedRuntimeNodeId: (runtimeNodeId: string | null) => void
  setSelectedDevProjectId: (projectId: string | null) => void
  setSelectedRuntimeSessionId: (runtimeSessionId: string | null) => void
  setSelectedDevPaneId: (paneId: string | null) => void
  setThreadRootMessageId: (messageId: string | null) => void
  setActiveSurface: (surface: WorkspaceState['activeSurface']) => void
  setNewConversationOpen: (open: boolean) => void
  setDraft: (channelId: string, value: string) => void
  changeDraftAttachments: (
    channelId: string,
    change: (artifactIds: readonly string[]) => readonly string[]
  ) => void
  setMobileSidebarOpen: (open: boolean) => void
  setGlobalPanel: (panel: WorkspaceState['globalPanel']) => void
  toggleProjectCollapsed: (projectId: string) => void
  setSidebarGroupBy: (workspaceId: string, groupBy: SidebarGroupBy) => void
  setDevFocusMode: (focusMode: boolean) => void
  restoreConventionalState: (
    state: Partial<
      Pick<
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
    >
  ) => void
}

// The load-time viewport that seeded `mobileSidebarOpen`, captured once at
// module init beside the seed itself. Consumers (the workspace sidebar's
// viewport guard) need the seed moment, not the current media state, to tell
// a stale desktop-expanded seed from a navigation the user opened while the
// shell was still mounting.
const wideViewportAtLoad =
  typeof window === 'undefined' ? false : window.matchMedia('(min-width: 48rem)').matches

export { wideViewportAtLoad }

/** The draft of a conversation not started yet; each workspace has its own. */
export const NEW_CONVERSATION_DRAFT = 'new-conversation'

/**
 * Drafts across a workspace switch. A conversation's draft is keyed by its id and simply stays; the
 * new-conversation draft goes aside for the workspace it was typed in, and the other one's returns.
 */
function draftsInWorkspace(
  drafts: Readonly<Record<string, string>>,
  from: string | null,
  to: string | null
): Readonly<Record<string, string>> {
  if (from === null || from === to) return drafts
  const next: Record<string, string> = { ...drafts }
  // Its text, and what the composer keeps beside it under `<kind>:new-conversation`. Emptied rather
  // than removed, so the saved record learns of it too.
  for (const [key, value] of Object.entries(drafts)) {
    if (key !== NEW_CONVERSATION_DRAFT && !key.endsWith(`:${NEW_CONVERSATION_DRAFT}`)) continue
    next[`${key}:${from}`] = value
    next[key] = ''
  }
  for (const [key, value] of Object.entries(drafts))
    if (key.endsWith(`${NEW_CONVERSATION_DRAFT}:${to}`))
      next[key.slice(0, -`:${to}`.length)] = value
  return next
}

function initialState(): WorkspaceState {
  // `set` writes a shallow merge into the Solid store, matching the previous
  // store's set semantics for every action below. Solid 2 applies store writes
  // on the next flush, so an action that derives its write from the current
  // state reads it from the setter's draft, which already holds writes queued
  // earlier in the same tick.
  const set = (partial: Partial<WorkspaceState>) =>
    setStore((draft) => {
      Object.assign(draft, partial)
    })

  return {
    cameraViewMode: 'orthographic',
    selectedWorkspaceId: null,
    selectedProjectId: null,
    selectedChannelId: null,
    selectedTaskId: null,
    selectedAgentId: null,
    selectedRuntimeNodeId: null,
    selectedDevProjectId: null,
    selectedRuntimeSessionId: null,
    selectedDevPaneId: null,
    threadRootMessageId: null,
    activeSurface: 'agents',
    newConversationOpen: false,
    collapsedProjectIds: [],
    sidebarGroupBy: {},
    devFocusMode: false,
    drafts: {},
    draftAttachments: {},
    conversationAudienceEpochs: {},
    invalidateConversationAudience: (workspaceId) =>
      // One write, so a reader never sees the new epoch beside the replaced
      // audience's selection.
      setStore((draft) => {
        draft.conversationAudienceEpochs = {
          ...draft.conversationAudienceEpochs,
          [workspaceId]: (draft.conversationAudienceEpochs[workspaceId] ?? 0) + 1,
        }
        // During bootstrap the active workspace is resolved by the provider while
        // the explicit workspace selection is still null.
        if (draft.selectedWorkspaceId === workspaceId || draft.selectedWorkspaceId === null) {
          draft.selectedChannelId = null
          draft.threadRootMessageId = null
        }
      }),
    mobileSidebarOpen: wideViewportAtLoad,
    globalPanel: null,
    setCameraViewMode: (cameraViewMode) => set({ cameraViewMode }),
    setSelectedWorkspaceId: (selectedWorkspaceId) => set({ selectedWorkspaceId }),
    switchWorkspace: (selectedWorkspaceId, options) =>
      setStore((draft) => {
        Object.assign(draft, {
          activeSurface: 'agents',
          newConversationOpen: false,
          cameraViewMode: 'orthographic',
          collapsedProjectIds: [],
          devFocusMode: false,
          drafts: draftsInWorkspace(
            snapshot(draft.drafts),
            draft.selectedWorkspaceId,
            selectedWorkspaceId
          ),
          draftAttachments: {},
          globalPanel: null,
          selectedAgentId: null,
          selectedChannelId: null,
          selectedProjectId: null,
          selectedTaskId: null,
          selectedWorkspaceId,
          selectedRuntimeNodeId: null,
          // A summary-arrival reconcile that seeded a Dev deep link (recovering
          // a stale/archived session) must not wipe the freshly recovered
          // selection; user-initiated switches reset it with everything else.
          ...(options?.preserveDevSelection
            ? {}
            : {
                selectedDevProjectId: null,
                selectedRuntimeSessionId: null,
                selectedDevPaneId: null,
              }),
          threadRootMessageId: null,
        } satisfies Partial<WorkspaceState>)
      }),
    setSelectedProjectId: (selectedProjectId) => set({ selectedProjectId }),
    setSelectedChannelId: (selectedChannelId) =>
      set({ selectedChannelId, threadRootMessageId: null }),
    setSelectedTaskId: (selectedTaskId) => set({ selectedTaskId }),
    setSelectedAgentId: (selectedAgentId) => set({ selectedAgentId }),
    setSelectedRuntimeNodeId: (selectedRuntimeNodeId) =>
      set({
        selectedRuntimeNodeId,
        selectedDevProjectId: null,
        selectedRuntimeSessionId: null,
        selectedDevPaneId: null,
        devFocusMode: false,
      }),
    setSelectedDevProjectId: (selectedDevProjectId) =>
      set({ selectedDevProjectId, selectedRuntimeSessionId: null, selectedDevPaneId: null }),
    setSelectedRuntimeSessionId: (selectedRuntimeSessionId) =>
      set({ selectedRuntimeSessionId, selectedDevPaneId: null }),
    setSelectedDevPaneId: (selectedDevPaneId) => set({ selectedDevPaneId }),
    setThreadRootMessageId: (threadRootMessageId) => set({ threadRootMessageId }),
    setActiveSurface: (activeSurface) => set({ activeSurface }),
    setNewConversationOpen: (newConversationOpen) => set({ newConversationOpen }),
    // Merged, not a copied map: a keystroke writes one property instead of
    // copying, unwrapping and merging every draft.
    // An emptied draft keeps its key, so the persisted record learns it was cleared.
    setDraft: (channelId, value) =>
      setStore((draft) => {
        ;(draft.drafts as Record<string, string>)[channelId] = value
      }),
    changeDraftAttachments: (channelId, change) =>
      setStore((draft) => {
        const attachments = draft.draftAttachments as Record<string, readonly string[]>
        attachments[channelId] = change([...(attachments[channelId] ?? [])])
      }),
    setMobileSidebarOpen: (mobileSidebarOpen) => set({ mobileSidebarOpen }),
    setGlobalPanel: (globalPanel) => set({ globalPanel }),
    toggleProjectCollapsed: (projectId) =>
      setStore((draft) => {
        const collapsedProjectIds = draft.collapsedProjectIds
        draft.collapsedProjectIds = collapsedProjectIds.includes(projectId)
          ? collapsedProjectIds.filter((id) => id !== projectId)
          : [...collapsedProjectIds, projectId]
      }),
    // Per workspace on purpose: switching workspaces keeps each one's grouping.
    setSidebarGroupBy: (workspaceId, groupBy) =>
      setStore((draft) => {
        draft.sidebarGroupBy = { ...draft.sidebarGroupBy, [workspaceId]: groupBy }
      }),
    setDevFocusMode: (devFocusMode) => set({ devFocusMode }),
    restoreConventionalState: (state) => set(state),
  }
}

const initial = initialState()
const [state, setStore] = createStore<WorkspaceState>(initial)

type WorkspaceActionKey = {
  [K in keyof WorkspaceState]: WorkspaceState[K] extends (...args: never[]) => unknown ? K : never
}[keyof WorkspaceState]

// The actions never change, so they are served as plain functions: calling `getState().setX()`
// from an effect apply or a query function reads no reactive field. The store still holds them,
// so a snapshot of the state keeps its shape.
const actions = Object.fromEntries(
  Object.entries(initial).filter(([, value]) => typeof value === 'function')
) as Pick<WorkspaceState, WorkspaceActionKey>
const view = new Proxy(state, {
  get(target, property, receiver) {
    if (typeof property === 'string' && Object.hasOwn(actions, property))
      return actions[property as WorkspaceActionKey]
    return Reflect.get(target, property, receiver === view ? target : receiver)
  },
})

// Subscriptions are owned here, not by whoever subscribes: a subscriber may be an effect apply
// or an `onSettled`, where no reactive primitive may be created, and a subscription lives until
// its `unsubscribe`, not until the caller's scope ends.
const subscriptions = createRoot(() => getOwner() as Owner)

/**
 * The one workspace state container. It is a Solid store, so consumers select
 * the fields they need through `useWorkspaceState` and only those fields
 * re-render. Writes follow Solid 2: `getState()` shows them after the next
 * flush (a microtask, or `flush()`), and a write from a component body or a
 * computation throws in development.
 */
export const workspaceStore = {
  /**
   * The state. Its fields are the store's own, so a read inside a tracking scope (JSX, a memo, an
   * effect's compute) follows them; its actions are plain functions, callable from anywhere.
   */
  getState: (): WorkspaceState => view,
  /**
   * The state as last written, as a plain object: writes queued in this tick included, nothing
   * tracked. For code that records the state rather than reacting to it (persistence, a fence
   * check); reactive readers use `useWorkspaceState` or read `getState()` in a tracking scope.
   */
  snapshot(): WorkspaceState {
    // Solid 2 exposes pending writes in the setter's draft, not the committed proxy.
    // Reading the draft here stages no writes and keeps the snapshot untracked.
    let current!: WorkspaceState
    setStore((draft) => {
      current = snapshot(draft)
    })
    return current
  },
  setState(next: Partial<WorkspaceState>, replace = false): void {
    setStore((draft) => {
      if (replace) reconcile(next as WorkspaceState, null)(draft)
      else Object.assign(draft, next)
    })
  },
  /** Replaces the persisted workspace substate, removing stale nested owner data. */
  replaceConventionalState(
    next: Partial<
      Pick<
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
    >
  ): void {
    const { drafts, sidebarGroupBy, ...rest } = next
    setStore((draft) => {
      if (drafts !== undefined) {
        reconcile(drafts, null)(draft.drafts)
        draft.draftAttachments = {}
      }
      if (sidebarGroupBy !== undefined) reconcile(sidebarGroupBy, null)(draft.sidebarGroupBy)
      Object.assign(draft, rest)
    })
  },
  /**
   * Calls the listener with a plain snapshot of the state once the current
   * writes have flushed, then again after every flush that changed any field.
   * The listener runs outside the tracking scope, so it may write other state.
   */
  subscribe(listener: (state: WorkspaceState) => void): () => void {
    return runWithOwner(subscriptions, () =>
      createRoot((rootDispose) => {
        createEffect(
          () => deep(state),
          (plain) => {
            // An apply's return value is its cleanup, so never hand back the listener's.
            listener(plain)
          }
        )
        return rootDispose
      })
    )
  },
}

// Up to 48rem, that width included, the sidebar is a sheet over the page, which a narrowed window
// closes. A window made wide again gets back the sidebar it had: this listener is added before any
// sidebar's own, so it still sees it open. It asks the sidebar's own query: at exactly 48rem
// `min-width` matches too, and the sheet opened over the page.
if (typeof window !== 'undefined') {
  let openWhenWide = false
  window.matchMedia('(max-width: 48rem)').addEventListener?.('change', (event) => {
    if (event.matches) openWhenWide = workspaceStore.snapshot().mobileSidebarOpen
    else if (openWhenWide) workspaceStore.getState().setMobileSidebarOpen(true)
  })
}

/** Selects one field (or derived value) from the workspace store. */
export function useWorkspaceState<T>(selector: (state: WorkspaceState) => T): Accessor<T> {
  return createMemo(() => selector(state))
}

export {
  browserStorage,
  readPersisted,
  writePersisted,
  type PersistedRead,
  type PersistedStorage,
} from './persisted-storage'
