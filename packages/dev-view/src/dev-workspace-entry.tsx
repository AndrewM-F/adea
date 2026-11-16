/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * Licensed under the Apache License, Version 2.0.
 *
 * Shell decomposition and hierarchy semantics are substantially translated
 * from KiroCrew website/src/pages/ChatSidebar.tsx,
 * website/src/pages/chat/SidePanel.tsx, and website/src/hooks/panelTabRegistry.ts
 * (Apache-2.0), revision
 * 283e136c0f902e965a535a7c9548c57c7504fed0. Modified for Solid, Adea's
 * runtime authority boundaries, accessibility, and unavailable typed seams.
 * See NOTICE and docs/research/dev-view-donor-audit.md.
 */
import type { TerminalAgentTools } from './terminal/adea-view'
import {
  browserStorage,
  useWorkspaceState,
  workspaceStore,
  wideViewportAtLoad,
} from '@adea-ai/state'
import type {
  DevCapability,
  DevUtilityPane,
  DevUtilityPreference,
  DevStreamFrame,
  PaneLeaf,
  Scope,
} from '@adea-ai/types/dev-runtime'
import '@adea-ai/app-ui/dev-view.css'
import { notifyInfo } from '@adea-ai/app-ui/lib/notify'
import { cn } from '@adea-ai/app-ui/lib/utils'
import {
  Columns2,
  Rows2,
  FolderTree,
  MessageSquareText,
  TerminalSquare,
  GitBranch,
  PanelRightClose,
  PanelRightOpen,
  SquareX,
  Undo2,
  X,
} from 'lucide-solid'
import {
  Show,
  Suspense,
  batch,
  createEffect,
  createMemo,
  createSignal,
  getOwner,
  lazy,
  onCleanup,
  onMount,
  runWithOwner,
  untrack,
  type Accessor,
  type JSX,
} from 'solid-js'
import { Portal } from 'solid-js/web'
import { sessionSurfaceFor, sessionSurfacePreferences, setSessionSurface } from './session-surface'

import { createDevKeyboardController } from './keyboard'
import { createProjectionLoad } from './projection-load'
import { DevEmptyView } from './dev-empty-view'
import { KeyringNotice } from './keyring-notice'
import {
  closePane,
  countLeaves,
  createLayoutState,
  focusPane,
  highestPaneIdNumber,
  listLeaves,
  neighborLeaf,
  normalizeLayout,
  resizeSplit,
  splitPane,
  splitPaneFitting,
  splitPaneDisabled,
  undoClosePane,
  movePane,
  type DevLayoutState,
} from './layout/operations'
import type { LayoutStorage } from './layout/storage'
import {
  MAX_DEV_TABS,
  addTab,
  closeTab as closeTabOf,
  devTabsEnabled,
  initialTabSet,
  leavesOf,
  neighborTabId,
  readTabSet,
  selectTab,
  summarizeTab,
  tabSetStorageKey,
  writeTabSet,
  type DevTabLayout,
  type DevTabSet,
} from './layout/tabs'
import type { DevProjectNames, DevRuntimeService, DevWorkspaceProjection } from './platform'
import type { CanonicalRuntimeBinding } from './utility-context'
import { createSharedDevUtilityOwner, type SharedDevUtilityOwner } from './utility-owner'
import { defaultLeftUtilitySize, utilityPaneById } from './utility-preferences'
import { UtilityResizeHandle } from './utility-resize-handle'
import type { TerminalStreamSocket } from './terminal/transport'
import type { ShellObservation } from './terminal/blocks'
import type { OpenTerminalOptions } from './terminal/open-terminal'
import {
  createExclusiveRunner,
  launchWithin,
  isTerminalPlaceholderLeaf,
  replaceLeaf,
  endedTerminalLeafId,
  terminalReachable,
  terminalsLeftBehind,
  terminatesOnLastClose,
} from './terminal/terminal-close'
import type { ClipboardOutcome } from './terminal/clipboard'
import {
  resolveTerminalLeafView,
  sameSessionBinding,
  sameTerminalLeafView,
} from './terminal/terminal-leaf-view'
import {
  resolveDevSelection,
  sameDevSelection,
  type DevSelection,
  type DevSelectionReason,
} from './selection'
import { ArchiveShelf } from './sidebar/archive-shelf'
import {
  devBindingsFromProjection,
  type DevNavBinding,
  type DevNavLocationTarget,
} from './sidebar/dev-nav-model'
import type { FilesExternalOpen, FilesOpenRequest } from './files/files-pane'
import {
  activateEditorTab,
  closeEditorTab,
  openEditorTab,
  pinEditorTab,
  rememberRecentFile,
  setEditorTabDirty,
} from './editor/editor-tabs'
import {
  EMPTY_EDITOR_PANES,
  activeEditorPaneTab,
  dropEditorPane,
  editorPaneTabs,
  firstUnsaved,
  focusEditorPane,
  pruneEditorPanes,
  splitEditorPane,
  targetEditorLeaf,
  unsavedOnlyIn,
  updateEditorPane,
  type EditorPanesState,
} from './editor/editor-panes'
import type { EditorTabsState } from './editor/editor-tabs'
import { DevWorkspaceSidebar, type DevWorkspaceNavHost } from './sidebar/dev-workspace-sidebar'
import { agentPathMention, dispatchInsertText, findInsertTextReceiver } from './insert-text'
import { Button } from '@adea-ai/ui/components/ui/button'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Heading, Text } from '@adea-ai/ui/components/ui/typography'

// Keep the sidebar and runtime controls independent of the central split
// renderer. Its resize dependency is loaded when the panes actually mount.
const DevTabStrip = lazy(() =>
  import('./layout/tab-strip').then((module) => ({ default: module.DevTabStrip }))
)
const DevLayoutView = lazy(() =>
  import('./layout/layout-view').then((module) => ({ default: module.DevLayoutView }))
)

// Test transport and fake output are development-only, never production code.
const FixtureTerminalPane = import.meta.env.DEV
  ? lazy(() =>
      import('./terminal/fixture-terminal-pane').then((module) => ({
        default: module.FixtureTerminalPane,
      }))
    )
  : undefined

/** The sidebar's display model for one bound project. `name` is the display
 *  label: the host-supplied cloud project name, or the short project id.
 *  Fixtures also carry their worktree records (checkout first). */
export type DevProjectFixture = DevNavBinding

/** A URL-owning host's current deep-link request (`?devProject=`/`?devSession=`). */
type DevWorkspaceDeepLinkSelection = Readonly<{
  projectId?: string
  sessionId?: string
}>

export type DevWorkspaceEntryProps = Readonly<{
  runtime: DevRuntimeService
  /** Optional shell-owned utility identity shared with Chat/Virtual surfaces. */
  utilityOwner?: SharedDevUtilityOwner
  /** The global shell owns the right host and its toolbar control. */
  utilityHostOwnedByShell?: boolean
  /** E2E/development fixtures only; production consumes the runtime projection. */
  projects?: readonly DevProjectFixture[]
  /**
   * Display names keyed by cloud project id. The register stores only local
   * bindings; names come from the cloud project list the host already holds.
   * Absent entries render the short project id.
   */
  projectNames?: DevProjectNames
  storage?: LayoutStorage
  toolbarMount?: HTMLElement
  /**
   * Mount for the bundled utility sidebar's top-bar toggle, placed after the
   * host's own actions so the control is the top bar's trailing icon. Absent
   * hosts render it inside the Dev toolbar instead.
   */
  sidebarActionMount?: HTMLElement
  /** Global contextual-sidebar toggle to restore focus after mobile dismissal. */
  sidebarOpener?: () => HTMLElement | undefined
  /**
   * The router's deep-link request, handed over by the URL-owning host. A
   * present param wins over the store's corresponding field, so a link (or a
   * back/forward step) re-requests its selection while a param the host has
   * not written leaves the store in charge. Absent hosts run on the store.
   */
  deepLinkSelection?: () => DevWorkspaceDeepLinkSelection | undefined
  /**
   * Reports the resolved selection whenever it changes, so the URL-owning
   * host can converge the address bar with one guarded navigation (write
   * only when it actually differs) and presentation hints can follow the
   * resolution. Pairs with `deepLinkSelection`; neither side mirrors the
   * other through effects.
   */
  onSelectionChange?: (
    selection: Readonly<{
      projectId: string
      sessionId: string | null
    }>
  ) => void
  /**
   * Reports the selected project's name and checked-out branch for the host's
   * top-bar breadcrumbs, and `undefined` while nothing is selected or once Dev
   * unmounts. Presentation only: branch names stay on the client.
   */
  onBreadcrumbChange?: (
    crumb: Readonly<{ projectId: string; projectName: string; branch?: string }> | undefined
  ) => void
  /**
   * The cloud workspace the sidebar renders (ADR 0011): workspaces, the
   * project list the local bindings join by id, cross-workspace counts and
   * the cloud project mutations. Absent hosts render the bindings alone.
   */
  workspaceNav?: DevWorkspaceNavHost
  /**
   * The host's native folder picker for the sidebar's authorize step, when
   * the host has one; the typed path input remains the fallback.
   */
  pickFolder?: () => Promise<string | null | undefined>
  /** Voice input and a file picker for terminal agent toolbars, when the host has them. */
  terminalAgentTools?: TerminalAgentTools
  /** The person's chosen code editor on this machine; see `DevWorkspaceSidebarProps.openInEditor`. */
  openInEditor?: () => Readonly<{ id: string; label: string }> | undefined
  /** The person's chosen terminal app on this machine; see `DevWorkspaceSidebarProps.openInTerminal`. */
  openInTerminal?: () => Readonly<{ id: string; label: string }> | undefined
  /** Offers "Open externally" on Files rows (desktop); see `FilesExternalOpen`. */
  externalOpen?: FilesExternalOpen
  /**
   * The host's consented external-link handoff (desktop: the shell opens the
   * URL in the system browser). Terminal links (URLs and OSC 8) open through
   * it; only http and https links are offered. Absent, links report that
   * opening is unavailable.
   */
  openExternalUrl?: (url: string) => Promise<void>
  /**
   * The host's chat surface for one session: the same RuntimeSession's
   * structured transcript, composer and lead handoff. It replaces the
   * session's primary terminal pane while that session's surface is Chat
   * (Settings › Agents › Session UI, or the pane toolbar's flip). Absent, Dev
   * view offers terminals only.
   */
  renderSessionChat?: (session: DevSessionChatTarget) => JSX.Element
  /**
   * Starts the person's default CLI harness (the remembered harness and model) in a new terminal
   * of a session the sidebar just created, and resolves with that terminal or why none opened.
   * Absent, or when it fails, a new session opens the device's default shell instead.
   */
  launchHarnessTerminal?: (
    session: DevSessionChatTarget,
    /**
     * Aborts at Dev view's deadline. Aborted before the launch is dispatched, the host must
     * answer `ok: false` at once and never dispatch; after dispatch it ignores the signal.
     */
    options?: Readonly<{ signal?: AbortSignal }>
  ) => Promise<DevHarnessTerminalLaunch>
  /**
   * The host's first run (identity, managed Pi, model access, first
   * conversation), shown in the center while the runtime has no session.
   * `fallback` is Dev view's own empty state.
   */
  renderFirstRun?: (
    context: Readonly<{
      fallback: JSX.Element
      onAddProject: () => void
      /** Opens New session for a project. */
      onNewSession: (projectId: string) => void
      projectCount: number
      /** Re-reads the projects and sessions, so a session the host just created is listed. */
      refresh: () => Promise<unknown>
    }>
  ) => JSX.Element
}>

/** What a host's harness launch into a new terminal ended with. */
export type DevHarnessTerminalLaunch =
  | Readonly<{ ok: true; terminalId: string }>
  | Readonly<{ ok: false; message: string }>

/** The session a chat surface renders. */
export type DevSessionChatTarget = Readonly<{
  scope: Scope
  projectId: string
  runtimeSessionId: string
  /** The project's display name, read live; absent until the projection names it. */
  readonly projectName?: string
  /** The branch the session's worktree has checked out, read live, when known. */
  readonly branch?: string
}>

/** The read capability each utility pane depends on for its provider state. */
const PANE_CAPABILITY: Record<DevUtilityPane, DevCapability> = {
  files: 'dev.files.read',
  source_control: 'dev.git.read',
  browser: 'dev.browser.read',
  devices: 'dev.device.read',
  agents: 'dev.session.read',
  history: 'dev.session.read',
}

/** Every pane opens at one shared width — no custom width per tab type. */

const initialLayout = () =>
  createLayoutState<PaneLeaf>({
    kind: 'leaf',
    id: 'dev-terminal',
    pane: 'terminal',
  })

/** How long a projection observation stays fresh for selection rendering. */
const PROJECTION_FRESHNESS_MS = 60_000
/** How long a new session's pane says its first terminal is starting before offering the button. */
const FIRST_TERMINAL_WAIT_MS = 20_000
/** How long the default harness launch may take before Dev view stops waiting on it. */
const HARNESS_LAUNCH_WAIT_MS = 15_000

/** A launch that threw, as the refusal Dev view announces. */
const launchFailure = (error: unknown): DevHarnessTerminalLaunch => ({
  ok: false,
  message: error instanceof Error && error.message ? error.message : 'it did not start',
})

const RECOVERY_COPY: Record<DevSelectionReason, string> = {
  project_missing: 'That project link is no longer available. The first live project is selected.',
  session_missing: 'That session link is no longer available. A live session is selected.',
  session_archived:
    'That session is archived. A live session is selected — restore it from Archived sessions.',
  session_revoked: 'That session is no longer active. A live session is selected.',
  stale_generation:
    'That link points to an older session generation. The current session is selected.',
  cross_scope:
    'That link belongs to a different account, workspace, or runtime node. The active scope is selected.',
  project_empty:
    'This project has no live sessions. Start one with New session, or restore one from Archived sessions.',
}

// The standalone fallback uses the same lazy host as the global shell without
// downloading its right-side chrome when Dev is mounted inside that shell.
const SharedDevUtilityHost = lazy(() =>
  import('./utility-host').then((module) => ({ default: module.SharedDevUtilityHost }))
)
/*
 * #399: Files/Source Control utility panes and the central editor leaf ride
 * their own lazy chunks inside the Dev boundary, exactly like the browser and
 * device panes; the editor's CodeMirror family loads one dynamic import
 * deeper still (inside the editor slice).
 */
const FilesPane = lazy(() =>
  import('./files/files-pane').then((module) => ({ default: module.FilesPane }))
)
const SourceControlPane = lazy(() =>
  import('./source-control/source-control-pane').then((module) => ({
    default: module.SourceControlPane,
  }))
)
const EditorDeck = lazy(() =>
  import('./editor/editor-deck').then((module) => ({ default: module.EditorDeck }))
)
const LocationFilesPane = lazy(() =>
  import('./locations/folder-panel').then((module) => ({ default: module.LocationFilesPane }))
)
const LocationChangesPane = lazy(() =>
  import('./locations/folder-panel').then((module) => ({ default: module.LocationChangesPane }))
)
const LocationTerminalPane = lazy(() =>
  import('./locations/location-terminal-pane').then((module) => ({
    default: module.LocationTerminalPane,
  }))
)
const RuntimeTerminalPane = lazy(() =>
  import('./terminal/runtime-terminal-pane').then((module) => ({
    default: module.RuntimeTerminalPane,
  }))
)

const loadTerminals = () => import('./terminal/runtime-terminal-pane')

/**
 * Moves focus to a pane. `typing` is for keyboard moves: the pane's terminal takes the keys, so
 * the next thing typed goes to its program instead of nowhere.
 */
function focusPaneElement(leafId: string, options: { typing?: boolean } = {}) {
  requestAnimationFrame(() => {
    const target = [...document.querySelectorAll<HTMLElement>('[data-pane-id]')].find(
      (element) => element.dataset.paneId === leafId
    )
    const input = options.typing
      ? target?.querySelector<HTMLElement>('.xterm-helper-textarea')
      : undefined
    ;(input ?? target)?.focus()
  })
}

function sameRuntimeScope(left: Scope, right: Scope | undefined): boolean {
  return Boolean(
    right &&
    left.accountId === right.accountId &&
    left.workspaceId === right.workspaceId &&
    left.runtimeNodeId === right.runtimeNodeId
  )
}

/** Fixture-only stream used by headless owner-journey coverage. It models the
 * authenticated terminal contract, including one bounded reconnect, without
 * creating a PTY or claiming production runtime authority. */
function createFixtureTerminalConnect() {
  let attempts = 0
  return (handlers: {
    onFrame: (frame: DevStreamFrame) => void
    onClose: () => void
  }): TerminalStreamSocket => {
    const attempt = ++attempts
    let open = true
    const reconnectTimer = setTimeout(() => {
      if (attempt !== 1 || !open) return
      open = false
      handlers.onClose()
    }, 250)
    queueMicrotask(() => {
      if (!open) return
      handlers.onFrame({
        type: 'opened',
        protocol: 'terminal-bytes-v1',
        generation: 1,
        nextSequence: attempt === 1 ? '0' : '1',
      })
      handlers.onFrame({
        type: 'data',
        sequence: attempt === 1 ? '0' : '1',
        bytes: new TextEncoder().encode(
          attempt === 1
            ? 'fixture terminal connected\\r\\n$ '
            : 'fixture terminal reconnected\\r\\n$ '
        ),
      })
    })
    return {
      get open() {
        return open
      },
      bufferedAmount: 0,
      send: (_frame) => undefined,
      close: () => {
        if (!open) return
        open = false
        clearTimeout(reconnectTimer)
      },
    }
  }
}

function createFixtureTerminalObservations() {
  return (handler: (observation: ShellObservation) => void) => {
    queueMicrotask(() => {
      const at = new Date().toISOString()
      handler({ kind: 'preexec', command: 'printf fixture', at, sequence: '0' })
      handler({ kind: 'cwd', cwd: '/fixture/runtime', at })
      handler({ kind: 'precmd', exitCode: 0, at: new Date().toISOString(), sequence: '0' })
    })
    return () => undefined
  }
}

export function DevWorkspaceEntry(props: DevWorkspaceEntryProps) {
  const utilityOwner =
    props.utilityOwner ?? createSharedDevUtilityOwner(props.runtime, props.storage)
  if (!props.utilityHostOwnedByShell) utilityOwner.setView('dev')
  if (!props.utilityOwner) onCleanup(() => utilityOwner.dispose())
  let nextPaneId = 0
  const fixtureTerminalObservations = import.meta.env.DEV
    ? createFixtureTerminalObservations()
    : undefined
  // #399: the files the central editor leaf shows, as one line of tabs. Selecting a file
  // focuses (or creates) the one editor leaf beside the active terminal and opens the file there
  // in the preview tab; editing or opening it again keeps it (see editor/editor-tabs.ts).
  // Every editor pane keeps its own tabs (Zed); plain opens land in the one last focused.
  const [editorPanes, setEditorPanes] = createSignal<EditorPanesState>(EMPTY_EDITOR_PANES)
  const activeEditorFile = () => activeEditorPaneTab(editorPanes())?.file
  // One memo per editor leaf, made once under the workspace's owner, so a leaf re-renders only
  // when it gains its first tab or loses its last.
  const workspaceOwner = getOwner()
  const editorPaneOpenMemos = new Map<string, Accessor<boolean>>()
  const editorPaneOpen = (leafId: string): boolean => {
    let open = editorPaneOpenMemos.get(leafId)
    if (!open) {
      open = runWithOwner(workspaceOwner, () =>
        createMemo(() => editorPaneTabs(editorPanes(), leafId).tabs.length > 0)
      )!
      editorPaneOpenMemos.set(leafId, open)
    }
    return open()
  }
  // Files opened recently, newest first, per worktree: quick open lists them first.
  const [recentFiles, setRecentFiles] = createSignal<ReadonlyMap<string, readonly string[]>>(
    new Map()
  )
  const [projection, setProjection] = createSignal<DevWorkspaceProjection | undefined>()
  // Production renders the authoritative flat projection with host-supplied
  // names; fixture mode renders the readonly E2E input as given.
  // Names come from the host's cloud project list; an explicit map wins.
  const projectNames = createMemo(() => {
    const hosted =
      props.projectNames ??
      (props.workspaceNav?.projects
        ? new Map(props.workspaceNav.projects.map((project) => [project.id, project.name]))
        : undefined)
    // A project added on this device with no hosted record is named after its repository.
    const local = projection()?.projects.filter((project) => project.localName)
    if (!local?.length) return hosted
    const merged = new Map(hosted ?? [])
    for (const project of local)
      if (!merged.get(project.id)?.trim()) merged.set(project.id, project.localName!)
    return merged
  })
  const projectedProjects = createMemo(() => {
    const current = projection()
    return current ? devBindingsFromProjection(current, projectNames()) : []
  })
  const projects = () => props.projects ?? projectedProjects()
  const selectedProjectState = useWorkspaceState((state) => state.selectedDevProjectId)
  const selectedSessionState = useWorkspaceState((state) => state.selectedRuntimeSessionId)
  // The effective selection request: a present deep-link param wins over the
  // store's field, per field. An empty param value counts as absent, matching
  // the URLSearchParams semantics the host hands over.
  const deepLinkRequest = () => {
    const request = props.deepLinkSelection?.()
    if (!request) return undefined
    const projectId = request.projectId || undefined
    const sessionId = request.sessionId || undefined
    if (!projectId && !sessionId) return undefined
    return { projectId, sessionId }
  }
  const requestedProjectId = () => deepLinkRequest()?.projectId ?? selectedProjectState()
  const requestedSessionId = () => {
    const request = deepLinkRequest()
    // A deep-linked project request switches projects, so it resets the
    // session request exactly like a sidebar project switch does; a
    // session-only link refines the active project.
    if (request?.projectId) return request.sessionId ?? null
    return request?.sessionId ?? selectedSessionState()
  }
  const focusMode = useWorkspaceState((state) => state.devFocusMode)
  const compactSidebarOpen = useWorkspaceState((state) => state.mobileSidebarOpen)
  const utilityPreferences = utilityOwner.utilityPreferences
  const [layout, setLayout] = createSignal<DevLayoutState>(initialLayout())
  const firstUnboundTerminalLeafId = createMemo(
    () =>
      listLeaves(layout().center).find(
        (leaf) => leaf.pane === 'terminal' && leaf.resourceId === undefined
      )?.id
  )
  /**
   * How the last terminal close ended its instance: `freed` when the runtime
   * confirmed the terminate, `kept` when management was unavailable or the
   * command failed, `undefined` while no closed instance is pending. Drives
   * the closed pane's truthful hint copy.
   */
  const [terminalCloseOutcome, setTerminalCloseOutcome] = createSignal<
    'freed' | 'kept' | undefined
  >(undefined)
  const [newTerminalPending, setNewTerminalPending] = createSignal(false)
  const newTerminalWith = createExclusiveRunner()
  /** Sessions whose harness launch passed its deadline after dispatch and has not answered yet. */
  const harnessLaunchInFlight = new Set<string>()
  // Creating and ending terminals loads on first use; the shell owns the guards.
  const openTerminalLazily = (options: Omit<OpenTerminalOptions, 'execute'>) =>
    loadTerminals().then(
      (terminals) =>
        terminals.openTerminal({
          ...options,
          runtime: props.runtime,
          execute: (command) => props.runtime.execute(command),
        }),
      () => 'The runtime could not open a new terminal.'
    )
  const [announcement, setAnnouncement] = createSignal('')
  const [capabilities, setCapabilities] = createSignal<
    ReadonlyMap<DevCapability, { granted: boolean; reason?: string }>
  >(new Map())
  const [capabilitySnapshotStatus, setCapabilitySnapshotStatus] = createSignal<
    'loading' | 'ready' | 'unavailable'
  >('loading')
  /**
   * A latched recovery notice: set the first time a requested selection needs
   * recovery, kept visible across the URL/store convergence, and cleared only
   * when the user makes an explicit selection.
   */
  const [recoveryNotice, setRecoveryNotice] = createSignal('')
  // The right utility slot's panes share one bundled sidebar, so its single
  // top-bar toggle reopens the pane that was visible before the collapse.
  const [runtimeBindingReady, setRuntimeBindingReady] = createSignal(false)
  const runtimeState = createMemo(() => props.runtime.state())
  const fixtureMode = () => props.projects !== undefined

  const activeScope = () => props.runtime.preferenceScope?.()

  /** Production path: the authoritative projection, reloaded on demand (latest load wins). */
  const readProjection = createProjectionLoad({
    read: (scope) => props.runtime.projection!(scope),
    apply: setProjection,
  })
  const loadProjection = async () => {
    if (props.projects !== undefined) return
    const scope = activeScope()
    if (!scope || !props.runtime.projection) return
    await readProjection(scope)
  }

  onMount(() => {
    if (props.projects !== undefined) {
      utilityOwner.setArchiveShelfFixture(
        props.projects.flatMap((project) =>
          project.sessions
            .filter((session) => session.state === 'archived')
            .map((session) => ({
              id: session.id,
              projectId: project.id,
              title: session.title,
              archivedAt: 'fixture',
              ...(typeof session.generation === 'number' ? { generation: session.generation } : {}),
            }))
        )
      )
      return
    }
    const ready = props.runtime.ready
    if (ready) {
      void ready.then(() => {
        setRuntimeBindingReady(true)
        void utilityOwner.refreshArchiveShelf()
        return loadProjection()
      })
    } else {
      setRuntimeBindingReady(true)
      void utilityOwner.refreshArchiveShelf()
      void loadProjection()
    }
  })

  const capabilityOf = (pane: DevUtilityPane) => capabilities().get(PANE_CAPABILITY[pane])
  /** The scope the capability map on screen was read for. */
  let capabilitiesScope: Scope | undefined

  createEffect(() => {
    if (props.runtime.ready && !runtimeBindingReady()) return
    const scope = activeScope()
    if (!scope || fixtureMode()) {
      capabilitiesScope = undefined
      setCapabilities(new Map())
      setCapabilitySnapshotStatus('unavailable')
      return
    }
    let current = true
    // Revalidating the same scope keeps the last snapshot on screen: blanking it
    // dropped every terminal pane to "Connecting…" until the read returned.
    if (!capabilitiesScope || !sameRuntimeScope(capabilitiesScope, scope)) {
      setCapabilities(new Map())
      setCapabilitySnapshotStatus('loading')
    }
    onCleanup(() => {
      current = false
    })
    void props.runtime
      .capabilitySnapshot(scope)
      .then((snapshot) => {
        if (!current || !sameRuntimeScope(scope, activeScope())) return
        if (!sameRuntimeScope(scope, snapshot.scope)) {
          capabilitiesScope = undefined
          setCapabilities(new Map())
          setCapabilitySnapshotStatus('unavailable')
          return
        }
        const next = new Map<DevCapability, { granted: boolean; reason?: string }>()
        for (const capability of snapshot.granted) next.set(capability, { granted: true })
        for (const entry of snapshot.unavailable)
          next.set(entry.capability, { granted: false, reason: entry.reason })
        capabilitiesScope = scope
        setCapabilities(next)
        setCapabilitySnapshotStatus('ready')
      })
      .catch(() => {
        if (!current || !sameRuntimeScope(scope, activeScope())) return
        capabilitiesScope = undefined
        setCapabilities(new Map())
        setCapabilitySnapshotStatus('unavailable')
      })
  })

  // Selection always resolves inside the active scope's projection; a stale,
  // archived, revoked, or cross-project ID recovers visibly and is corrected
  // once. Fixture selections resolve against the fixture projection.
  const selection = createMemo(
    (): DevSelection =>
      resolveDevSelection({
        projects: projects().map((project) => ({
          id: project.id,
          sessions: project.sessions.map((session) => ({
            id: session.id,
            archived: session.state === 'archived',
            generation: session.generation,
          })),
        })),
        requestedProjectId: requestedProjectId(),
        requestedSessionId: requestedSessionId(),
        scope: activeScope(),
        observedAt: projection()?.observedAt,
        staleAfterMs: PROJECTION_FRESHNESS_MS,
      }),
    undefined,
    { equals: sameDevSelection }
  )
  const selectedProject = () => {
    const result = selection()
    return result.status === 'empty' ? '' : result.projectId
  }
  const selectedSession = () => {
    const result = selection()
    return result.status === 'empty' ? '' : result.runtimeSessionId
  }

  // The selected session's own worktree. Files and Source Control resolve
  // their worktree from this rather than taking the first ready one on the
  // node, which staged and committed against a different worktree than the one
  // being displayed whenever a node had more than one.
  const selectedSessionRecord = createMemo(
    () => {
      const sessionId = selectedSession()
      if (!sessionId) return undefined
      // The record comes from the same list the selection resolved against, so
      // fixture mounts (no runtime projection) still publish a canonical
      // binding with the session's generation.
      for (const project of projects())
        for (const session of project.sessions) if (session.id === sessionId) return session
      return undefined
    },
    undefined,
    {
      // A projection reload hands back a new record for the same session; only
      // the fields the panes bind to count as a change.
      equals: sameSessionBinding,
    }
  )
  const selectedSessionWorktreeId = createMemo(
    () => selectedSessionRecord()?.worktreeId || undefined
  )
  // Chat needs a host surface and a selected session; otherwise the session stays a terminal.
  const sessionSurface = () =>
    props.renderSessionChat && selectedSession()
      ? sessionSurfaceFor(sessionSurfacePreferences(), selectedSession())
      : 'terminal'
  // Chat is a view over the session, not a pane: it covers the whole center while the
  // session's terminals stay mounted (hidden) behind it, so flipping back is instant and
  // never closes or restarts a terminal.
  const chatTarget = createMemo<DevSessionChatTarget | undefined>(
    () => {
      const scope = activeScope()
      const projectId = selectedProject()
      const runtimeSessionId = selectedSession()
      if (sessionSurface() !== 'chat' || !scope || !projectId || !runtimeSessionId) return undefined
      return {
        scope,
        projectId,
        runtimeSessionId,
        // Getters, so a rename or a checkout updates the chat without remounting it.
        get projectName() {
          return selectedProjectLabel()
        },
        get branch() {
          const crumb = selectedBreadcrumb()
          return crumb?.projectId === projectId ? crumb.branch : undefined
        },
      }
    },
    undefined,
    {
      equals: (previous, next) =>
        previous === next ||
        (previous !== undefined &&
          next !== undefined &&
          previous.scope === next.scope &&
          previous.projectId === next.projectId &&
          previous.runtimeSessionId === next.runtimeSessionId),
    }
  )
  const chatShown = () => chatTarget() !== undefined

  /** Files' "Add to agent": mentions the path in the chat in front, else the focused terminal. */
  function addPathToAgent(relativePath: string): boolean {
    const center = document.getElementById('dev-center')
    if (!center) return false
    const chat = chatShown() ? center.querySelector('[data-dev-center-chat]') : undefined
    const focusedId = layout().focusedLeafId
    const focused = [...center.querySelectorAll<HTMLElement>('[data-pane-id]')].find(
      (element) => element.dataset.paneId === focusedId
    )
    const receiver = findInsertTextReceiver(center, [chat, focused])
    return receiver ? dispatchInsertText(receiver, agentPathMention(relativePath)) : false
  }
  const flipSessionSurface = () => {
    const sessionId = selectedSession()
    if (!sessionId) return
    const next = sessionSurface() === 'chat' ? 'terminal' : 'chat'
    setSessionSurface(sessionId, next)
    setAnnouncement(next === 'chat' ? 'Session shown as chat' : 'Session shown as terminal')
  }
  const selectedProjectLabel = createMemo(() => {
    const projectId = selectedProject()
    if (!projectId) return undefined
    return projects().find((project) => project.id === projectId)?.name
  })
  // The top bar's Workspace › Project › branch path follows the sidebar's
  // selected leaf: its project and the branch that leaf has checked out.
  const [selectedBreadcrumb, setSelectedBreadcrumb] = createSignal<
    Readonly<{ projectId: string; projectName: string; branch?: string }> | undefined
  >(undefined, {
    equals: (previous, next) =>
      previous?.projectId === next?.projectId &&
      previous?.projectName === next?.projectName &&
      previous?.branch === next?.branch,
  })
  createEffect(() => props.onBreadcrumbChange?.(selectedBreadcrumb()))
  onCleanup(() => props.onBreadcrumbChange?.(undefined))
  const selectedCanonicalBinding = (): CanonicalRuntimeBinding | undefined => {
    const current = selection()
    const scope = activeScope()
    const session = selectedSessionRecord()
    const projectId = current.status === 'empty' ? undefined : current.projectId
    const generation = session?.generation
    if (!scope || !projectId || !session || !Number.isSafeInteger(generation) || generation! < 1)
      return undefined
    return {
      scope,
      projectId,
      runtimeSessionId: session.id,
      sessionGeneration: generation!,
      worktreeId: session.worktreeId,
    }
  }
  createEffect(() => {
    utilityOwner.selectDevSession(selectedCanonicalBinding())
  })
  createEffect(() => {
    // A session switch invalidates any recorded close outcome: the closed
    // pane's hint must describe the runtime the pane now points at, not the
    // previous session's terminal.
    selectedSession()
    setTerminalCloseOutcome(undefined)
  })
  createEffect(() => {
    // A defaulting mount (no requested IDs) is silent; recovery notices apply
    // only when a stored or deep-linked selection actually failed to resolve.
    const hadRequest = Boolean(requestedProjectId() || requestedSessionId())
    const result = selection()
    if (result.status !== 'recovered') return
    if (hadRequest) {
      // Latch the visible notice before the reporting effect below records
      // the corrected selection, so the banner cannot unmount in the same
      // tick it appeared.
      if (!recoveryNotice()) {
        setRecoveryNotice(RECOVERY_COPY[result.reason])
        // A toast, not a bar over the panes: the panes keep their place and the whole sentence
        // shows at the toast's width. One per latched recovery.
        notifyInfo(RECOVERY_COPY[result.reason], { key: 'dev-selection-recovery' })
      }
      setAnnouncement(RECOVERY_COPY[result.reason])
    }
  })

  // The Dev selection family in the shared store is this surface's own record
  // of what it resolved; Dev View is its single writer (sidebar picks,
  // recovery, and this reporting pass for deep-linked requests). The host
  // receives the same report so a URL-owning shell converges the address bar
  // with one guarded navigation, and presentation consumers (resources
  // control, desktop chat hints) keep reading the store.
  createEffect(() => {
    const result = selection()
    if (result.status === 'empty') return
    // A project_empty recovery keeps the requested session record — the
    // selection did not move to a live session.
    const sessionId = result.runtimeSessionId || requestedSessionId() || null
    untrack(() => {
      const store = workspaceStore.getState()
      if (store.selectedDevProjectId !== result.projectId)
        store.setSelectedDevProjectId(result.projectId)
      if (sessionId && store.selectedRuntimeSessionId !== sessionId)
        store.setSelectedRuntimeSessionId(sessionId)
      props.onSelectionChange?.({ projectId: result.projectId, sessionId })
    })
  })

  const visiblePaneOf = (side: 'left' | 'right') =>
    utilityPreferences().find((item) => item.side === side && item.visible)
  const panesOfSide = (side: 'left' | 'right') =>
    utilityPreferences()
      .filter((item) => item.side === side)
      .toSorted((first, second) => first.order - second.order)

  const schedulePreferences = (state = layout()) => {
    const expected = selectedCanonicalBinding()
    utilityOwner.updateLayoutPreferences(
      {
        center: state.center,
        focusMode: focusMode(),
        focusTargetId: state.focusedLeafId,
      },
      expected ?? null
    )
  }
  // Terminals a pane found exited. Their panes show "This terminal has ended." and count as empty.
  const [endedTerminals, setEndedTerminals] = createSignal<ReadonlySet<string>>(new Set())
  const noteTerminalEnded = (terminalId: string) => {
    if (!endedTerminals().has(terminalId))
      setEndedTerminals(new Set([...endedTerminals(), terminalId]))
  }
  // A restored layout keeps its saved pane ids; new ids are numbered above them.
  nextPaneId = Math.max(nextPaneId, highestPaneIdNumber(layout()))
  const updateLayout = (update: (state: DevLayoutState) => DevLayoutState) => {
    const before = layout()
    const next = update(before)
    setLayout(next)
    endTerminalsLeftBehind(before, next)
    schedulePreferences(next)
    return next
  }

  // ── Tabs (Appearance, off by default) ──────────────────────────────────────
  // The layout above is always the showing tab's; the set keeps the others. With tabs off
  // nothing below runs and the center is the one layout it always was.
  const tabsOn = () => devTabsEnabled() && !fixtureMode()
  const [tabSet, setTabSet] = createSignal<DevTabSet>(initialTabSet())
  const tabStorage = (): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | undefined =>
    props.storage ?? browserStorage()
  const tabStorageKey = createMemo(() => {
    const scope = activeScope()
    const projectId = selectedProject()
    const runtimeSessionId = selectedSession()
    return scope && projectId && runtimeSessionId
      ? tabSetStorageKey(scope, projectId, runtimeSessionId)
      : undefined
  })
  createEffect(() => {
    const key = tabStorageKey()
    const set = key && tabsOn() ? readTabSet(tabStorage(), key) : initialTabSet()
    // New pane ids are numbered above every saved tab's, as they are above the showing layout's.
    for (const tab of set.tabs)
      if (tab.center)
        nextPaneId = Math.max(
          nextPaneId,
          highestPaneIdNumber(createLayoutState<PaneLeaf>(tab.center))
        )
    setTabSet(set)
  })
  const liveTabLayout = (): DevTabLayout => ({
    center: layout().center,
    focusTargetId: layout().focusedLeafId,
  })
  const commitTabs = (set: DevTabSet, show?: DevTabLayout) => {
    setTabSet(set)
    const key = tabStorageKey()
    if (key) writeTabSet(tabStorage(), key, set)
    if (!show) return
    const restored = normalizeLayout(createLayoutState<PaneLeaf>(show.center))
    const next = { ...restored, focusedLeafId: show.focusTargetId ?? restored.focusedLeafId }
    nextPaneId = Math.max(nextPaneId, highestPaneIdNumber(next))
    setLayout(next)
    schedulePreferences(next)
  }
  /**
   * A tab that stops showing loses its Reopen pane history, so the terminals only that history
   * could bring back are ended, as they are when a split or move clears it.
   */
  const endUndoneTerminals = () => {
    const live = layout()
    if (live.closed.length > 0) endTerminalsLeftBehind(live, { ...live, closed: [] })
  }
  /**
   * Opens a tab holding one pane and shows it. Returns the pane's id, or undefined at the limit.
   * A terminal tab starts on the empty pane a new terminal fills.
   */
  const openTab = (pane: 'terminal' | 'editor' = 'terminal'): string | undefined => {
    if (
      firstUnsaved(
        editorPanes(),
        listLeaves(layout().center).map((leaf) => leaf.id)
      )
    ) {
      setAnnouncement('Save or discard the open changes first')
      return undefined
    }
    if (tabSet().tabs.length >= MAX_DEV_TABS) {
      setAnnouncement('Close a tab to open another.')
      return undefined
    }
    const suffix = ++nextPaneId
    const id = pane === 'editor' ? `dev-editor-${suffix}` : `dev-placeholder-${suffix}`
    endUndoneTerminals()
    commitTabs(addTab(tabSet(), liveTabLayout()), { center: { kind: 'leaf', id, pane } })
    setTerminalCloseOutcome(undefined)
    return id
  }
  const showTab = (id: string): boolean => {
    if (
      firstUnsaved(
        editorPanes(),
        listLeaves(layout().center).map((leaf) => leaf.id)
      )
    ) {
      setAnnouncement('Save or discard the open changes first')
      return false
    }
    const change = selectTab(tabSet(), id, liveTabLayout())
    if (!change) return false
    endUndoneTerminals()
    commitTabs(change.set, change.show)
    setTerminalCloseOutcome(undefined)
    focusPaneElement(layout().focusedLeafId, { typing: true })
    return true
  }
  /** Closing a tab closes its panes one by one, under the same rule as closing them by hand. */
  const closeTab = (id: string) => {
    const live = layout()
    const result = closeTabOf(tabSet(), id, liveTabLayout())
    if (!result) return
    const closed = result.closed
      ? result.show
        ? live
        : createLayoutState<PaneLeaf>(result.closed)
      : undefined
    if (closed) {
      const leaves = listLeaves(closed.center)
      const unsaved = firstUnsaved(
        editorPanes(),
        leaves.map((leaf) => leaf.id)
      )
      if (unsaved) {
        if (id !== tabSet().activeId && !showTab(id)) return
        setEditorPanes((state) =>
          updateEditorPane(state, unsaved.leafId, (tabs) => activateEditorTab(tabs, unsaved.key))
        )
        updateLayout((state) => focusPane(state, unsaved.leafId))
        setAnnouncement('Save or discard the open changes first')
        return
      }
      // The session's primary terminal ends under the last-pane rule.
      let state = closed
      for (const leaf of listLeaves(closed.center)) {
        const before = state
        state = closePane(state, leaf.id, () => `dev-placeholder-${++nextPaneId}`)
        maybeTerminateClosedTerminal(before, leaf)
      }
    }
    commitTabs(result.set, result.show)
    // Every other terminal of the tab has no pane left anywhere, so it is ended too. The check
    // runs after the tab is gone from the screen.
    if (closed)
      endTerminalsLeftBehind(
        closed,
        createLayoutState<PaneLeaf>({
          kind: 'leaf',
          id: `dev-placeholder-${++nextPaneId}`,
          pane: 'terminal',
        })
      )
    if (result.show) focusPaneElement(layout().focusedLeafId, { typing: true })
    setAnnouncement('Tab closed')
  }
  const tabItems = createMemo(() => {
    const set = tabSet()
    return set.tabs.map((tab) => ({
      id: tab.id,
      summary:
        tab.id === set.activeId || !tab.center
          ? summarizeTab(layout().center, layout().focusedLeafId)
          : summarizeTab(tab.center, tab.focusTargetId),
    }))
  })
  /** This machine's CLI agents, for the New tab menu. */
  const listTabHarnesses = async () => {
    const scope = activeScope()
    if (!scope) return []
    const { listLaunchableHarnesses } = await import('./terminal/harness-launch')
    return listLaunchableHarnesses({
      execute: (command) => props.runtime.execute(command),
      scope,
    })
  }
  /** A command to run in a terminal as it opens: the agent picked for a new tab. */
  const [initialCommands, setInitialCommands] = createSignal<ReadonlyMap<string, string>>(new Map())
  /**
   * Each terminal pane's working directory relative to its worktree root, as its shell last
   * reported it. The Files tree follows the focused terminal's, so a `cd` reveals that folder.
   */
  const [terminalFolders, setTerminalFolders] = createSignal<
    ReadonlyMap<string, string | undefined>
  >(new Map())
  const focusedTerminalFolder = () => terminalFolders().get(layout().focusedLeafId)
  const canManageTerminal = () => capabilities().get('dev.terminal.manage')?.granted === true
  /**
   * Ends the split terminals a layout change left with no pane and no way to reopen one. Until
   * then a closed pane's terminal keeps running, so Reopen pane brings it back as it was.
   */
  const endTerminalsLeftBehind = (before: DevLayoutState, after: DevLayoutState) => {
    const scope = activeScope()
    const runtimeSessionId = selectedSession()
    const worktreeId = selectedSessionWorktreeId()
    if (!scope || !runtimeSessionId || !worktreeId || fixtureMode() || !canManageTerminal()) return
    const left = terminalsLeftBehind({
      before,
      after,
      primaryTerminalId: selectedSessionRecord()?.terminalId,
    }).filter((terminalId) => !endedTerminals().has(terminalId))
    if (left.length === 0) return
    // The cleanup is decided here and sent later, after the terminal's record is read. In between
    // the same terminal can get a pane again (the default harness is asked for and its live run is
    // shown): it is asked once more right before the terminate, and left alone when it has one.
    const stillLeftBehind = (terminalId: string) =>
      selectedSession() === runtimeSessionId && !terminalReachable(layout(), terminalId)
    void loadTerminals().then((terminals) => {
      for (const terminalId of left) {
        if (!stillLeftBehind(terminalId)) continue
        // Resolved within this session only; a terminal that is already gone answers false.
        void terminals
          .terminateSessionTerminal({
            execute: (command) => props.runtime.execute(command),
            scope,
            runtimeSessionId,
            worktreeId,
            terminalId,
            stillWanted: () => stillLeftBehind(terminalId),
          })
          .catch(() => false)
      }
    })
  }
  /**
   * Real close semantics for the last terminal leaf: when closing a leaf
   * empties the center onto the placeholder and that leaf carried the
   * session's primary terminal, end the runtime instance (management
   * capability permitting) instead of leaving it running headless. Closing
   * one of several leaves never terminates. The outcome feeds the closed
   * pane's hint, so the copy never claims a free the runtime did not
   * confirm.
   */
  const maybeTerminateClosedTerminal = (
    stateBefore: DevLayoutState,
    closedLeaf: PaneLeaf | undefined
  ) => {
    if (!closedLeaf) return
    const scope = activeScope()
    const runtimeSessionId = selectedSession()
    const worktreeId = selectedSessionWorktreeId()
    const primaryTerminalId = selectedSessionRecord()?.terminalId
    if (
      !scope ||
      !runtimeSessionId ||
      !worktreeId ||
      !canManageTerminal() ||
      !terminatesOnLastClose({
        leafCountBefore: countLeaves(stateBefore.center),
        closedLeaf,
        primaryTerminalId,
      })
    )
      return
    const terminalId = closedLeaf.resourceId ?? primaryTerminalId
    if (!terminalId) return
    void loadTerminals()
      .then((terminals) =>
        terminals.terminateSessionTerminal({
          execute: (command) => props.runtime.execute(command),
          scope,
          runtimeSessionId,
          worktreeId,
          terminalId,
        })
      )
      .then(
        (freed) => setTerminalCloseOutcome(freed ? 'freed' : 'kept'),
        () => setTerminalCloseOutcome('kept')
      )
  }
  /**
   * Start a runtime terminal and open it: on the closed pane's placeholder
   * (the terminated primary cannot be resurrected, so the new record is bound
   * explicitly), or beside the focused pane for the toolbar's "New terminal"
   * and the terminal chords. One create runs at a time, so a second pick cannot pass the same
   * capacity check and start a terminal with no pane.
   */
  // The center's panes container, measured when a split picks beside or below.
  let centerPanes: HTMLDivElement | undefined
  const centerWidth = () => centerPanes?.clientWidth ?? 0
  const startTerminal = async (
    shellProfileId: string,
    placeholderId?: string,
    /** A side asked for by name (Split right, Split down); otherwise the split picks what fits. */
    direction?: 'row' | 'column',
    /** Typed at the new terminal's prompt as it opens. */
    initialCommand?: string
  ) => {
    const scope = activeScope()
    const runtimeSessionId = selectedSession()
    const worktreeId = selectedSessionWorktreeId()
    if (!scope || !runtimeSessionId || !worktreeId) return
    const hasRoom = () =>
      placeholderId
        ? listLeaves(layout().center).some((leaf) => leaf.id === placeholderId)
        : !splitPaneDisabled(countLeaves(layout().center), selectedProject())
    if (!hasRoom()) {
      if (!placeholderId) setAnnouncement('Close a pane to open another terminal.')
      return
    }
    await newTerminalWith.run(async () => {
      setNewTerminalPending(true)
      try {
        setAnnouncement(
          await openTerminalLazily({
            scope,
            runtimeSessionId,
            worktreeId,
            shellProfileId,
            canAttach: () =>
              sameRuntimeScope(scope, activeScope()) &&
              selectedSession() === runtimeSessionId &&
              selectedSessionWorktreeId() === worktreeId &&
              hasRoom(),
            attach: (terminal) => {
              if (initialCommand)
                setInitialCommands((current) => new Map(current).set(terminal.id, initialCommand))
              const suffix = ++nextPaneId
              const leaf: PaneLeaf = {
                kind: 'leaf',
                id: `dev-terminal-${suffix}`,
                pane: 'terminal',
                resourceId: terminal.id,
              }
              updateLayout((state) =>
                placeholderId
                  ? { ...state, center: replaceLeaf(state.center, placeholderId, leaf) }
                  : direction
                    ? splitPane(state, state.focusedLeafId, {
                        direction,
                        placement: 'after',
                        leaf,
                        splitId: `dev-split-${suffix}`,
                      })
                    : splitPaneFitting(
                        state,
                        state.focusedLeafId,
                        { placement: 'after', leaf, splitId: `dev-split-${suffix}` },
                        centerWidth()
                      )
              )
            },
          })
        )
      } finally {
        setNewTerminalPending(false)
      }
    })
  }
  const openNewTerminal = () => {
    const placeholder = listLeaves(layout().center).find(isTerminalPlaceholderLeaf)
    if (placeholder) void startTerminal('device-default', placeholder.id)
  }
  /**
   * A session the sidebar just created opens its first terminal at once, running the person's
   * default CLI harness, instead of stopping on "No terminal" with a button to press. Without a
   * host launcher, or when the harness cannot start, the device's default shell opens instead.
   */
  const [firstTerminalFor, setFirstTerminalFor] = createSignal<string>()
  // While the first terminal is on its way (the session is listed, the grant arrives, the harness
  // starts), the pane says so instead of offering "New terminal": a click there started a plain
  // shell, and the harness launch then saw a terminal and stood down. A start that never gets
  // going gives the button back.
  const firstTerminalStarting = (runtimeSessionId: string) =>
    firstTerminalFor() === runtimeSessionId || newTerminalPending()
  createEffect(() => {
    const pending = firstTerminalFor()
    if (!pending) return
    const timer = setTimeout(() => {
      if (firstTerminalFor() === pending) setFirstTerminalFor(undefined)
    }, FIRST_TERMINAL_WAIT_MS)
    onCleanup(() => clearTimeout(timer))
  })
  /**
   * Starts the default harness in a new terminal: in the pane `leafId` names, or beside the
   * focused pane when there is none to fill.
   */
  const openFirstTerminal = async (target: DevSessionChatTarget, leafId?: string) => {
    const launch = props.launchHarnessTerminal
    const hasRoom = () =>
      leafId
        ? listLeaves(layout().center).some((leaf) => leaf.id === leafId)
        : !splitPaneDisabled(countLeaves(layout().center), selectedProject())
    if (!hasRoom()) {
      if (!leafId) setAnnouncement('Close a pane to open another terminal.')
      return
    }
    const stillHere = () => selectedSession() === target.runtimeSessionId && hasRoom()
    const showHarnessTerminal = (terminalId: string) => {
      // The launch can answer with the run already going; its pane is focused, not doubled.
      const shown = listLeaves(layout().center).find(
        (entry) => entry.pane === 'terminal' && entry.resourceId === terminalId
      )
      if (shown) {
        updateLayout((state) => focusPane(state, shown.id))
        focusPaneElement(shown.id, { typing: true })
        setAnnouncement('The default harness is already running')
        return
      }
      const leaf: PaneLeaf = {
        kind: 'leaf',
        id: `dev-terminal-${++nextPaneId}`,
        pane: 'terminal',
        resourceId: terminalId,
      }
      updateLayout((state) =>
        leafId
          ? { ...state, center: replaceLeaf(state.center, leafId, leaf) }
          : splitPaneFitting(
              state,
              state.focusedLeafId,
              { placement: 'after', leaf, splitId: `dev-split-${++nextPaneId}` },
              centerWidth()
            )
      )
      setAnnouncement('Default harness started in a new terminal')
    }
    if (harnessLaunchInFlight.has(target.runtimeSessionId)) {
      setAnnouncement('The default harness is still starting.')
      return
    }
    let fallback = launch === undefined
    if (launch)
      await newTerminalWith.run(async () => {
        setNewTerminalPending(true)
        try {
          const outcome = await launchWithin(
            (signal) => launch(target, { signal }),
            HARNESS_LAUNCH_WAIT_MS
          ).catch((error: unknown) => ({ kind: 'settled' as const, value: launchFailure(error) }))
          if (outcome.kind === 'dispatched') {
            // Already sent: no shell in its place and no second launch. Its answer, when it
            // comes, is shown here rather than dropped.
            harnessLaunchInFlight.add(target.runtimeSessionId)
            setAnnouncement('The default harness is still starting.')
            void outcome.late.catch(launchFailure).then((late) => {
              harnessLaunchInFlight.delete(target.runtimeSessionId)
              if (!late.ok) setAnnouncement(`The default harness did not start (${late.message}).`)
              else if (stillHere()) showHarnessTerminal(late.terminalId)
              else if (selectedSession() === target.runtimeSessionId)
                setAnnouncement('The default harness started. Close a pane to show its terminal.')
            })
            return
          }
          const result = outcome.value
          if (!result.ok) {
            setAnnouncement(
              `The default harness did not start (${result.message}); opening a shell.`
            )
            fallback = stillHere()
            return
          }
          if (stillHere()) showHarnessTerminal(result.terminalId)
        } finally {
          setNewTerminalPending(false)
        }
      })
    if (fallback) await startTerminal('device-default', leafId)
  }
  createEffect(() => {
    const runtimeSessionId = firstTerminalFor()
    if (!runtimeSessionId || selectedSession() !== runtimeSessionId) return
    const record = selectedSessionRecord()
    const scope = activeScope()
    const projectId = selectedProject()
    // Wait for the new session to be listed with its worktree and for the terminal grant.
    if (!record || !scope || !projectId || !selectedSessionWorktreeId() || !canManageTerminal())
      return
    const leafId =
      firstUnboundTerminalLeafId() ??
      listLeaves(layout().center).find(isTerminalPlaceholderLeaf)?.id
    if (!leafId) return
    setFirstTerminalFor(undefined)
    if (record.terminalId) return
    void untrack(() => openFirstTerminal({ scope, projectId, runtimeSessionId }, leafId))
  })
  /**
   * The terminal pane with nothing running in it, when there is one: a new terminal fills it. That
   * is the placeholder, an unbound pane with no primary terminal, or a pane whose terminal has
   * exited (the focused one first), so a fresh terminal or harness replaces the dead pane instead
   * of opening beside it.
   */
  const emptyTerminalLeafId = () => {
    const state = layout()
    const leaves = listLeaves(state.center)
    const placeholder = leaves.find(isTerminalPlaceholderLeaf)?.id
    if (placeholder) return placeholder
    const primaryTerminalId = selectedSessionRecord()?.terminalId
    if (!primaryTerminalId && firstUnboundTerminalLeafId()) return firstUnboundTerminalLeafId()
    return endedTerminalLeafId({
      leaves,
      focusedLeafId: state.focusedLeafId,
      primaryTerminalId,
      ended: endedTerminals(),
    })
  }
  /**
   * ⌘T and ⌘⌥T: a terminal with the default shell, or with the default harness. Chat covers the
   * panes, so the session is shown as terminals first. Returns false when nothing can open.
   */
  const terminalFromShortcut = (): boolean => {
    const sessionId = selectedSession()
    if (!sessionId || fixtureMode()) return false
    if (!canManageTerminal()) {
      setAnnouncement('Opening a terminal is not available in this session.')
      return false
    }
    if (chatShown()) setSessionSurface(sessionId, 'terminal')
    return true
  }
  /**
   * Where a new terminal goes: the empty terminal pane when there is one; otherwise, with tabs
   * on, a new tab; otherwise beside the focused pane (undefined). False when no tab can open.
   */
  const newTerminalLeafId = (): string | undefined | false => {
    const empty = emptyTerminalLeafId()
    if (empty || !tabsOn()) return empty
    return openTab() ?? false
  }
  const newTerminalFromShortcut = (direction?: 'row' | 'column', initialCommand?: string) => {
    if (!terminalFromShortcut()) return
    // A split names its side, so it stays in the tab; a new terminal takes a tab of its own.
    const leafId = direction ? emptyTerminalLeafId() : newTerminalLeafId()
    if (leafId === false) return
    void startTerminal('device-default', leafId, leafId ? undefined : direction, initialCommand)
  }
  const newAgentTerminalFromShortcut = () => {
    const scope = activeScope()
    const projectId = selectedProject()
    const runtimeSessionId = selectedSession()
    if (!scope || !projectId || !runtimeSessionId || !terminalFromShortcut()) return
    const leafId = newTerminalLeafId()
    if (leafId === false) return
    void openFirstTerminal({ scope, projectId, runtimeSessionId }, leafId)
  }
  /**
   * The center shows its "no terminal" state: one terminal pane with nothing in it. Its pane
   * header ("Terminal" and a close button) has nothing to name or close, so it is hidden.
   */
  const centerShowsNoTerminal = () => {
    const leaves = listLeaves(layout().center)
    const only = leaves.length === 1 ? leaves[0] : undefined
    if (!only || only.pane !== 'terminal' || sessionSurface() === 'chat') return false
    return (
      isTerminalPlaceholderLeaf(only) ||
      (only.resourceId === undefined && !selectedSessionRecord()?.terminalId)
    )
  }
  // The Files pane's quick-open box, once the pane is on screen. Cmd/Ctrl+P before that shows the
  // pane and opens the box as soon as it registers.
  let openQuickOpen: (() => void) | undefined
  let quickOpenPending = false
  const registerQuickOpen = (open: () => void) => {
    openQuickOpen = open
    if (quickOpenPending) {
      quickOpenPending = false
      queueMicrotask(open)
    }
    return () => {
      if (openQuickOpen === open) openQuickOpen = undefined
    }
  }
  const showPane = (pane: DevUtilityPane) => {
    utilityOwner.showUtilityPane(pane, selectedCanonicalBinding() ?? null)
  }
  /** #399: selecting a file opens it in the editor leaf beside the focused pane. One editor
   *  leaf holds every open file as a tab; a plain open lands in the preview tab. */
  const openFileInEditorLeaf = (request: FilesOpenRequest) => {
    const { pin, line, column, side, ...file } = request
    // The editor is a pane, and chat covers the panes: opening a file shows them again, or the
    // editor would open out of sight. The terminals underneath were never unmounted.
    const sessionId = selectedSession()
    if (chatShown() && sessionId) {
      setSessionSurface(sessionId, 'terminal')
      setAnnouncement('Session shown as terminal')
    }
    // A file opened to the side is kept, so the next plain open does not replace it.
    const tabOptions = {
      ...(pin !== undefined || side === true ? { pin: pin === true || side === true } : {}),
      ...(line !== undefined ? { line } : {}),
      ...(column !== undefined ? { column } : {}),
    }
    setRecentFiles((current) => {
      const next = new Map(current)
      next.set(
        file.worktreeId,
        rememberRecentFile(current.get(file.worktreeId) ?? [], file.relativePath)
      )
      return next
    })
    // A plain open (a click or arrow-and-Enter in the tree) leaves the keyboard in the tree, so
    // the next file is one keypress away; keeping a file or jumping to a line moves into it.
    const moveFocus = pin === true || side === true || line !== undefined
    const editorLeafIds = listLeaves(layout().center)
      .filter((leaf) => leaf.pane === 'editor')
      .map((leaf) => leaf.id)
    const target = targetEditorLeaf(editorPanes(), layout().focusedLeafId, editorLeafIds)
    const canSplit = !splitPaneDisabled(countLeaves(layout().center), selectedProject())
    if (target !== undefined && (side !== true || !canSplit)) {
      setEditorPanes((state) =>
        focusEditorPane(
          updateEditorPane(state, target, (tabs) => openEditorTab(tabs, file, tabOptions)),
          target
        )
      )
      updateLayout((state) => focusPane(state, target))
      if (moveFocus) focusPaneElement(target)
      return
    }
    // With tabs on a file opens in a tab of its own: the tab that already holds the editor, or
    // a new one. At the tab limit it opens beside the focused pane as before.
    if (tabsOn()) {
      const editorTab = tabSet().tabs.find(
        (tab) => tab.center && leavesOf(tab.center).some((leaf) => leaf.pane === 'editor')
      )
      if (editorTab && showTab(editorTab.id)) {
        const leaf = listLeaves(layout().center).find((candidate) => candidate.pane === 'editor')
        if (leaf) {
          setEditorPanes((state) =>
            focusEditorPane(
              updateEditorPane(state, leaf.id, (tabs) => openEditorTab(tabs, file, tabOptions)),
              leaf.id
            )
          )
          updateLayout((state) => focusPane(state, leaf.id))
          focusPaneElement(leaf.id)
        }
        return
      }
      const leafId = openTab('editor')
      if (leafId) {
        setEditorPanes((state) =>
          focusEditorPane(
            updateEditorPane(state, leafId, (tabs) => openEditorTab(tabs, file, tabOptions)),
            leafId
          )
        )
        focusPaneElement(leafId)
        return
      }
    }
    const suffix = ++nextPaneId
    const leafId = `dev-editor-${suffix}`
    setEditorPanes((state) =>
      focusEditorPane(
        updateEditorPane(state, leafId, (tabs) => openEditorTab(tabs, file, tabOptions)),
        leafId
      )
    )
    // To the side splits beside the editor it came from; the first editor splits off the focus.
    const anchor = target ?? layout().focusedLeafId
    updateLayout((state) =>
      splitPane(state, anchor, {
        direction: 'row',
        placement: 'after',
        leaf: { kind: 'leaf', id: leafId, pane: 'editor' },
        splitId: `dev-split-${suffix}`,
      })
    )
    if (moveFocus) focusPaneElement(leafId)
  }
  // The editor pane the person moves into takes the next plain open; closed panes drop their tabs.
  createEffect(() => {
    const focusedId = layout().focusedLeafId
    const editorLeafIds = listLeaves(layout().center)
      .filter((leaf) => leaf.pane === 'editor')
      .map((leaf) => leaf.id)
    const retainedLeafIds = [...editorLeafIds]
    for (const tab of tabSet().tabs) {
      if (tab.center) {
        retainedLeafIds.push(...listLeaves(tab.center).map((leaf) => leaf.id))
      }
    }
    setEditorPanes((state) => {
      const live = pruneEditorPanes(state, retainedLeafIds)
      return editorLeafIds.includes(focusedId) ? focusEditorPane(live, focusedId) : live
    })
  })
  /** The open editor file's path, when it belongs to the given worktree —
   *  the Files tree marks that row with the shared selected affordance. */
  const openEditorPathFor = (worktreeId: string | undefined): string | undefined => {
    const file = activeEditorFile()
    return file !== undefined && file.worktreeId === worktreeId ? file.relativePath : undefined
  }
  const collapseSide = (side: 'left' | 'right', options: { focusCenter?: boolean } = {}) => {
    const expected = selectedCanonicalBinding() ?? null
    if (side === 'right') utilityOwner.collapseRightUtility(expected)
    else
      utilityOwner.updateUtilityPreferences(
        (items) => items.map((item) => (item.side === side ? { ...item, visible: false } : item)),
        expected
      )
    setAnnouncement(`${side === 'left' ? 'Left' : 'Right'} utility slot collapsed`)
    if (options.focusCenter !== false) {
      requestAnimationFrame(() => document.getElementById('dev-center')?.focus())
    }
  }
  /** One-click toolbar toggle: opens the group, switches to it, or collapses. */
  const toggleUtilityGroup = (panes: readonly DevUtilityPane[]) => {
    const side = utilityPaneById.get(panes[0]!)!.side
    const current = visiblePaneOf(side)
    if (!current) {
      showPane(panes[0]!)
      setAnnouncement(`${side === 'left' ? 'Left' : 'Right'} utility slot opened`)
      return
    }
    if (panes.includes(current.pane)) {
      collapseSide(side, { focusCenter: false })
      return
    }
    showPane(panes.find((pane) => pane !== current.pane) ?? panes[0]!)
  }
  /**
   * The bundled utility sidebar's single toggle: browser, devices, agents,
   * and history share the right slot, so the control opens the last pane
   * shown or collapses the slot — no per-group toolbar buttons.
   */
  const toggleRightUtilitySlot = () => {
    const wasOpen = Boolean(visiblePaneOf('right'))
    utilityOwner.toggleRightUtility(selectedCanonicalBinding() ?? null)
    setAnnouncement(`Right utility slot ${wasOpen ? 'collapsed' : 'opened'}`)
  }
  const setPaneSize = (pane: DevUtilityPane, size: number) => {
    utilityOwner.setUtilityPaneSize(pane, size, selectedCanonicalBinding() ?? null)
  }

  const restoreFromArchive = async (runtimeSessionId: string) => {
    if (!(await utilityOwner.restoreArchivedSession(runtimeSessionId))) return
    setAnnouncement(
      fixtureMode() ? 'Archived session restored (fixtures)' : 'Archived session restored'
    )
    await loadProjection()
  }

  let restoredPreferenceRevision = 0
  createEffect(() => {
    const revision = utilityOwner.layoutLoadRevision()
    if (revision === 0 || revision === restoredPreferenceRevision) return
    const saved = utilityOwner.preferences()
    if (!saved) return
    const scope = activeScope()
    if (
      !scope ||
      !sameRuntimeScope(saved.scope, scope) ||
      saved.projectId !== selectedProject() ||
      saved.runtimeSessionId !== selectedSession()
    )
      return
    restoredPreferenceRevision = revision
    const loadState = utilityOwner.layoutLoadState()
    if (loadState === 'corrupt' || loadState === 'unsupported')
      setAnnouncement('Stored Dev layout was unreadable and is kept for recovery.')
    const restored = normalizeLayout(createLayoutState<PaneLeaf>(saved.center))
    nextPaneId = Math.max(nextPaneId, highestPaneIdNumber(restored))
    setLayout({
      ...restored,
      focusedLeafId: saved.focusTargetId ?? restored.focusedLeafId,
    })
    workspaceStore.getState().setDevFocusMode(saved.focusMode)
  })

  onMount(() => {
    const controller = createDevKeyboardController({
      target: window,
      actions: {
        toggleFocusMode: () => {
          const next = !focusMode()
          workspaceStore.getState().setDevFocusMode(next)
          schedulePreferences()
          setAnnouncement(next ? 'Focus mode enabled' : 'Focus mode disabled')
        },
        moveFocusedPane: ({ step, direction }) => {
          const state = layout()
          const neighbor = neighborLeaf(state, state.focusedLeafId, step)
          if (!neighbor) {
            setAnnouncement('No adjacent pane to move into')
            return
          }
          const suffix = ++nextPaneId
          updateLayout((current) =>
            movePane(
              current,
              current.focusedLeafId,
              neighbor.id,
              step === 1 ? 'after' : 'before',
              direction,
              `dev-move-${suffix}`
            )
          )
          focusPaneElement(state.focusedLeafId)
          setAnnouncement('Pane moved')
        },
        newWorktree: () => openNewWorktree?.(),
        newTerminal: () => newTerminalFromShortcut(),
        newAgentTerminal: newAgentTerminalFromShortcut,
        splitFocusedPane: (direction) => {
          // A terminal splits into a new terminal; its empty pane is filled instead of split.
          const focused = listLeaves(layout().center).find(
            (leaf) => leaf.id === layout().focusedLeafId
          )
          if (focused?.pane === 'terminal' && emptyTerminalLeafId())
            newTerminalFromShortcut(direction)
          else splitFocusedPane(direction)
        },
        closeFocusedPane: () => {
          if (chatShown() || centerShowsNoTerminal()) return
          focusPaneElement(closeLeaf(layout().focusedLeafId), { typing: true })
          setAnnouncement('Pane closed')
        },
        reopenClosedPane: () => {
          if (chatShown() || layout().closed.length === 0) return
          updateLayout(undoClosePane)
          focusPaneElement(layout().focusedLeafId, { typing: true })
          setAnnouncement('Pane reopened')
        },
        focusNeighborPane: (step) => {
          if (chatShown()) return
          const state = layout()
          const leaves = listLeaves(state.center)
          if (leaves.length < 2) return
          const index = leaves.findIndex((leaf) => leaf.id === state.focusedLeafId)
          const target = leaves[(Math.max(index, 0) + step + leaves.length) % leaves.length]
          if (!target) return
          updateLayout((current) => focusPane(current, target.id))
          focusPaneElement(target.id, { typing: true })
        },
        newSession: () => {
          if (selectedProject()) openNewSessionPanel?.(selectedProject())
        },
        focusNeighborTab: (step) => {
          if (!tabsOn() || chatShown()) return false
          const id = neighborTabId(tabSet(), step)
          return id !== undefined && showTab(id)
        },
        focusTabAt: (index) => {
          if (!tabsOn() || chatShown()) return false
          const id = tabSet().tabs[index]?.id
          if (id === undefined) return false
          showTab(id)
          return true
        },
        quickOpen: () => {
          showPane('files')
          if (openQuickOpen) openQuickOpen()
          else quickOpenPending = true
        },
      },
    })
    onCleanup(() => controller.dispose())
  })

  const rightFullWidth = () => visiblePaneOf('right')?.fullWidth ?? false
  // The right collapse control remains available when its pane is full width;
  // the pane's own heading owns the separate restore-width action.
  let rightUtilityOpener: HTMLButtonElement | undefined
  /** Registered by the sidebar's "New project" flow; center-pane empty states
   *  use it to start adding a project (no-op without a runtime scope). */
  // A folder on a machine opened from the sidebar; any session selection leaves it.
  const [selectedLocation, setSelectedLocation] = createSignal<DevNavLocationTarget | undefined>()
  const selectSession = (
    projectId: string,
    sessionId: string | null,
    options?: Readonly<{ created?: boolean }>
  ) => {
    setSelectedLocation(undefined)
    if (options?.created && sessionId) setFirstTerminalFor(sessionId)
    // One batch, then clear: the two store writes must not be seen one at a time (the half-applied
    // pair resolved as a missing session and latched "That session link is no longer available"
    // after a person picked, or just started, a session), and a person's own pick makes any earlier
    // recovery notice stale.
    batch(() => {
      const store = workspaceStore.getState()
      if (store.selectedDevProjectId !== projectId) store.setSelectedDevProjectId(projectId)
      if (sessionId) store.setSelectedRuntimeSessionId(sessionId)
      setRecoveryNotice('')
    })
    props.onSelectionChange?.({ projectId, sessionId })
  }
  let openAddProjectPanel: (() => void) | undefined
  /** Registered by the sidebar: ⌘⇧N opens its New worktree popover (no-op with worktrees off). */
  let openNewWorktree: (() => void) | undefined
  const addProjectFromEmptyState = () => openAddProjectPanel?.()
  let openNewSessionPanel: ((projectId: string) => void) | undefined

  // No project or session to run in: the center is the one standard placeholder,
  // not a terminal pane with chrome around an empty state. A runtime that is
  // not ready yet keeps the pane layout, whose own state explains why.
  const centerHasNoSession = () => !fixtureMode() && Boolean(activeScope()) && !selectedSession()
  /** A terminal link through the host's handoff; a refusal reads as unavailable, never thrown. */
  const openTerminalLink = async (url: string): Promise<ClipboardOutcome> => {
    const open = props.openExternalUrl
    if (!open) return 'unavailable'
    try {
      await open(url)
      return 'granted'
    } catch {
      return 'unavailable'
    }
  }
  const renderRuntimeTerminalLeaf = (leaf: PaneLeaf): JSX.Element => {
    // The leaf renderer re-renders only when what the leaf shows changes, so a
    // projection reload, a rename or a capability refresh never tears down a
    // mounted RuntimeTerminalPane (which re-attached and replayed its scrollback).
    const view = createMemo(
      () =>
        resolveTerminalLeafView({
          scope: activeScope(),
          runtimeSessionId: selectedSession(),
          worktreeId: selectedSessionWorktreeId(),
          placeholder: isTerminalPlaceholderLeaf(leaf),
          resourceId: leaf.resourceId,
          firstUnbound: firstUnboundTerminalLeafId() === leaf.id,
          primaryTerminalId: () => selectedSessionRecord()?.terminalId,
        }),
      undefined,
      { equals: sameTerminalLeafView }
    )
    return (
      <Show when={view()} keyed>
        {(current) => {
          switch (current.kind) {
            case 'no-runtime':
              return <DevEmptyView circumstance="no-runtime" />
            case 'no-session':
              return centerPlaceholder()
            case 'no-worktree':
              return <DevEmptyView circumstance="no-worktree" />
            case 'placeholder':
              return (
                <Show
                  when={!firstTerminalStarting(selectedSession() ?? '')}
                  fallback={<DevEmptyView circumstance="terminal-starting" />}
                >
                  <DevEmptyView
                    circumstance={
                      terminalCloseOutcome() === 'freed'
                        ? 'terminal-freed'
                        : terminalCloseOutcome() === 'kept'
                          ? 'terminal-kept'
                          : 'no-terminal'
                    }
                    onNewTerminal={canManageTerminal() ? openNewTerminal : undefined}
                    newTerminalPending={newTerminalPending()}
                    onAddProject={addProjectFromEmptyState}
                  />
                </Show>
              )
            case 'unbound':
              return (
                <Show
                  when={!firstTerminalStarting(selectedSession() ?? '')}
                  fallback={<DevEmptyView circumstance="terminal-starting" />}
                >
                  <DevEmptyView
                    circumstance="no-terminal"
                    // The new terminal takes this pane's place; this leaf is not a placeholder.
                    onNewTerminal={
                      canManageTerminal()
                        ? () => void startTerminal('device-default', leaf.id)
                        : undefined
                    }
                    newTerminalPending={newTerminalPending()}
                    onAddProject={addProjectFromEmptyState}
                  />
                </Show>
              )
            case 'terminal':
              return (
                <Suspense fallback={<p class="dev-pane-state__line">Loading terminal…</p>}>
                  <RuntimeTerminalPane
                    runtime={props.runtime}
                    scope={current.scope}
                    runtimeSessionId={current.runtimeSessionId}
                    worktreeId={current.worktreeId}
                    terminalId={current.terminalId}
                    worktreeLabel={selectedProjectLabel()}
                    capabilityStatus={capabilitySnapshotStatus()}
                    canAttach={capabilities().get('dev.terminal.attach')?.granted}
                    canInput={capabilities().get('dev.terminal.input')?.granted}
                    canManage={capabilities().get('dev.terminal.manage')?.granted}
                    {...(props.terminalAgentTools ? { agentTools: props.terminalAgentTools } : {})}
                    onNewTerminal={() => newTerminalFromShortcut()}
                    onEnded={noteTerminalEnded}
                    onReplace={() => void startTerminal('device-default', leaf.id)}
                    onWorktreeCwd={(relativePath) =>
                      setTerminalFolders((folders) =>
                        folders.get(leaf.id) === relativePath && folders.has(leaf.id)
                          ? folders
                          : new Map(folders).set(leaf.id, relativePath)
                      )
                    }
                    openExternal={props.openExternalUrl ? openTerminalLink : undefined}
                    {...(current.terminalId !== undefined &&
                    initialCommands().has(current.terminalId)
                      ? {
                          initialCommand: initialCommands().get(current.terminalId),
                          onInitialCommandSent: () =>
                            setInitialCommands((commands) => {
                              const next = new Map(commands)
                              next.delete(current.terminalId!)
                              return next
                            }),
                        }
                      : {})}
                  />
                </Suspense>
              )
          }
        }}
      </Show>
    )
  }

  const centerPlaceholder = (): JSX.Element => {
    const empty = (
      <DevEmptyView
        circumstance={selectedProject() ? 'no-session' : 'no-project'}
        onAddProject={addProjectFromEmptyState}
        onNewSession={
          selectedProject() ? () => openNewSessionPanel?.(selectedProject()) : undefined
        }
      />
    )
    // Projects that have no session yet get the host's first run; a workspace with no
    // project at all gets the placeholder alone, so one add-project screen exists.
    return props.renderFirstRun &&
      projects().length > 0 &&
      projects().every((project) => project.sessions.length === 0)
      ? props.renderFirstRun({
          fallback: empty,
          onAddProject: addProjectFromEmptyState,
          onNewSession: (projectId) => openNewSessionPanel?.(projectId),
          projectCount: projects().length,
          refresh: loadProjection,
        })
      : empty
  }
  const sidebarToggleControl = () => {
    // Captures visiblePaneOf from the component scope.
    // oxlint-disable-next-line unicorn/consistent-function-scoping
    const open = () => Boolean(visiblePaneOf('right'))
    return (
      <ActionButton
        ref={(element) => {
          rightUtilityOpener = element
        }}
        type="button"
        variant="toolbar"
        size="icon-sm"
        data-expanded={open() ? '' : undefined}
        tooltip={open() ? 'Collapse utility sidebar' : 'Expand utility sidebar'}
        aria-label={open() ? 'Collapse utility sidebar' : 'Expand utility sidebar'}
        aria-expanded={open()}
        onClick={toggleRightUtilitySlot}
      >
        <Show when={open()} fallback={<PanelRightOpen aria-hidden="true" />}>
          <PanelRightClose aria-hidden="true" />
        </Show>
      </ActionButton>
    )
  }

  const leftUtilityToggleControl = () => {
    // Captures visiblePaneOf from the component scope.
    // oxlint-disable-next-line unicorn/consistent-function-scoping
    const open = () => Boolean(visiblePaneOf('left'))
    return (
      <ActionButton
        type="button"
        variant="toolbar"
        size="icon-sm"
        data-expanded={open() ? '' : undefined}
        tooltip={open() ? 'Collapse left utility sidebar' : 'Expand left utility sidebar'}
        aria-label={open() ? 'Collapse left utility sidebar' : 'Expand left utility sidebar'}
        aria-expanded={open()}
        onClick={() => toggleUtilityGroup(['files', 'source_control'])}
      >
        <FolderTree aria-hidden="true" />
      </ActionButton>
    )
  }

  /** Splits the focused pane to the side the button or chord names (Split right, Split down). */
  const splitFocusedPane = (direction: 'row' | 'column') => {
    if (chatShown()) return
    if (splitPaneDisabled(countLeaves(layout().center), selectedProject())) {
      if (selectedProject()) setAnnouncement('Close a pane to split again.')
      return
    }
    // Splitting a terminal opens a new terminal beside it, running the device's default shell,
    // not an empty "No terminal" pane. An editor pane splits into a second editor view.
    const focusedLeaf = listLeaves(layout().center).find(
      (leaf) => leaf.id === layout().focusedLeafId
    )
    if (focusedLeaf?.pane === 'terminal' && !fixtureMode() && selectedSession()) {
      if (canManageTerminal()) void startTerminal('device-default', undefined, direction)
      else setAnnouncement('Opening a terminal is not available in this session.')
      return
    }
    const suffix = ++nextPaneId
    if (focusedLeaf?.pane === 'editor')
      setEditorPanes((state) => splitEditorPane(state, focusedLeaf.id, `dev-pane-${suffix}`))
    updateLayout((state) => {
      const focused = listLeaves(state.center).find((leaf) => leaf.id === state.focusedLeafId)
      if (!focused) return state
      const input = {
        placement: 'after' as const,
        leaf: {
          kind: 'leaf' as const,
          id: `dev-pane-${suffix}`,
          pane: focused.pane,
          ...(focused.pane === 'editor' && focused.resourceId !== undefined
            ? { resourceId: focused.resourceId }
            : {}),
        },
        splitId: `dev-split-${suffix}`,
      }
      return splitPane(state, state.focusedLeafId, { ...input, direction })
    })
  }
  const closeLeaf = (leafId: string): string => {
    // The last pane of a tab takes the tab with it, while another tab remains to show.
    if (tabsOn() && tabSet().tabs.length > 1 && countLeaves(layout().center) === 1) {
      closeTab(tabSet().activeId)
      return layout().focusedLeafId
    }
    const stateBefore = layout()
    const closedLeaf = listLeaves(stateBefore.center).find((leaf) => leaf.id === leafId)
    if (closedLeaf?.pane === 'editor') {
      const unsaved = unsavedOnlyIn(editorPanes(), leafId)
      if (unsaved) {
        setEditorPanes((state) =>
          updateEditorPane(state, leafId, (tabs) => activateEditorTab(tabs, unsaved.key))
        )
        setAnnouncement('Save or discard the open changes first')
        return leafId
      }
      setEditorPanes((state) => dropEditorPane(state, leafId))
    }
    let nextFocusId = stateBefore.focusedLeafId
    updateLayout((state) => {
      const next = closePane(state, leafId, () => `dev-placeholder-${++nextPaneId}`)
      nextFocusId = next.focusedLeafId
      return next
    })
    setTerminalCloseOutcome(undefined)
    maybeTerminateClosedTerminal(stateBefore, closedLeaf)
    focusPaneElement(nextFocusId)
    return nextFocusId
  }
  const devPaneActions = () => (
    <>
      {leftUtilityToggleControl()}
      <Show when={props.renderSessionChat}>
        <ActionButton
          type="button"
          variant="ghost"
          size="icon-sm"
          data-session-surface={sessionSurface()}
          tooltip={
            sessionSurface() === 'chat' ? 'Show session as terminal' : 'Show session as chat'
          }
          aria-label={
            sessionSurface() === 'chat' ? 'Show session as terminal' : 'Show session as chat'
          }
          disabled={!selectedSession()}
          onClick={flipSessionSurface}
        >
          <Show
            when={sessionSurface() === 'chat'}
            fallback={<MessageSquareText aria-hidden="true" />}
          >
            <TerminalSquare aria-hidden="true" />
          </Show>
        </ActionButton>
      </Show>
      {/* Splitting, closing and reopening panes are terminal-view tools; chat has no panes. */}
      <Show when={!chatShown()}>
        {/* Each button names its side: the split never guesses from the pane's width. */}
        <ActionButton
          type="button"
          variant="ghost"
          size="icon-sm"
          tooltip="Split right"
          aria-label="Split right"
          data-split="row"
          disabled={splitPaneDisabled(countLeaves(layout().center), selectedProject())}
          onClick={() => splitFocusedPane('row')}
        >
          <Columns2 aria-hidden="true" />
        </ActionButton>
        <ActionButton
          type="button"
          variant="ghost"
          size="icon-sm"
          tooltip="Split down"
          aria-label="Split down"
          data-split="column"
          disabled={splitPaneDisabled(countLeaves(layout().center), selectedProject())}
          onClick={() => splitFocusedPane('column')}
        >
          <Rows2 aria-hidden="true" />
        </ActionButton>
        <ActionButton
          type="button"
          variant="ghost"
          size="icon-sm"
          data-close-all=""
          tooltip="Close all panes"
          aria-label="Close all panes"
          disabled={countLeaves(layout().center) <= 1}
          onClick={() => {
            const leaves = listLeaves(layout().center)
            const unsaved = firstUnsaved(
              editorPanes(),
              leaves.map((leaf) => leaf.id)
            )
            if (unsaved) {
              setEditorPanes((state) =>
                updateEditorPane(state, unsaved.leafId, (tabs) =>
                  activateEditorTab(tabs, unsaved.key)
                )
              )
              updateLayout((state) => focusPane(state, unsaved.leafId))
              setAnnouncement('Save or discard the open changes first')
              return
            }
            let nextFocusId = layout().focusedLeafId
            const closes: Array<{ before: DevLayoutState; closedLeaf: PaneLeaf }> = []
            updateLayout((state) => {
              let next = state
              for (const leaf of listLeaves(next.center)) {
                const before = next
                next = closePane(next, leaf.id, () => `dev-placeholder-${++nextPaneId}`)
                closes.push({ before, closedLeaf: leaf })
              }
              nextFocusId = next.focusedLeafId
              return next
            })
            setTerminalCloseOutcome(undefined)
            // The final close empties the center onto the placeholder; the same
            // last-leaf terminate decision applies to it as to a single close.
            for (const close of closes) maybeTerminateClosedTerminal(close.before, close.closedLeaf)
            setEditorPanes((state) =>
              leaves.reduce((next, leaf) => dropEditorPane(next, leaf.id), state)
            )
            focusPaneElement(nextFocusId)
            setAnnouncement('All panes closed')
          }}
        >
          <SquareX aria-hidden="true" />
        </ActionButton>
        <ActionButton
          type="button"
          variant="ghost"
          size="icon-sm"
          tooltip="Reopen the last closed pane in this window"
          aria-label="Reopen closed pane"
          disabled={layout().closed.length === 0}
          onClick={() => updateLayout(undoClosePane)}
        >
          <Undo2 aria-hidden="true" />
        </ActionButton>
      </Show>
    </>
  )

  return (
    <main
      class={cn('dev-workspace', {
        'dev-workspace--focus': focusMode(),
        'dev-workspace--right-full': !props.utilityHostOwnedByShell && rightFullWidth(),
      })}
    >
      <Show
        when={props.toolbarMount}
        fallback={
          <header class="dev-toolbar">
            <div
              class="dev-toolbar__actions"
              role="toolbar"
              aria-label="Developer workspace actions"
            >
              {devPaneActions()}
              <Show when={!props.utilityHostOwnedByShell && !props.sidebarActionMount}>
                {sidebarToggleControl()}
              </Show>
            </div>
          </header>
        }
      >
        {(mount) => <Portal mount={mount()}>{devPaneActions()}</Portal>}
      </Show>
      {/* The right utility collapse action stays in the trailing global slot;
          direct hosts keep a local fallback for the runtime integration harness. */}
      <Show when={!props.utilityHostOwnedByShell && props.sidebarActionMount}>
        {(mount) => <Portal mount={mount()}>{sidebarToggleControl()}</Portal>}
      </Show>

      <div class="dev-workspace__body">
        <DevWorkspaceSidebar
          runtime={props.runtime}
          scope={fixtureMode() ? undefined : activeScope()}
          fixture={fixtureMode()}
          bindings={projects()}
          host={props.workspaceNav}
          projectNames={projectNames()}
          selectedProjectId={selectedProject()}
          selectedSessionId={selectedSession()}
          compactOpen={
            compactSidebarOpen() &&
            !focusMode() &&
            (props.utilityHostOwnedByShell || !rightFullWidth())
          }
          onOpenChange={(open) => workspaceStore.getState().setMobileSidebarOpen(open)}
          wideViewportAtLoad={wideViewportAtLoad}
          restoreFocusRef={props.sidebarOpener}
          status={
            !fixtureMode() && !activeScope() ? (
              <Text as="p" variant="caption" tone="muted" role="status">
                This device’s runtime is not running yet. Projects appear here once it is.
              </Text>
            ) : undefined
          }
          footer={
            <ArchiveShelf
              state={utilityOwner.archiveShelf()}
              onExpanded={(expanded) => {
                // Opening the shelf is the moment to read it: a list that never finished (the
                // runtime was still starting, or the scope moved) loads again here.
                if (expanded && !fixtureMode() && utilityOwner.archiveShelf().status !== 'ready')
                  void utilityOwner.refreshArchiveShelf()
              }}
              handoffMessage={utilityOwner.archiveHandoffMessage()}
              onRestore={(id) => void restoreFromArchive(id)}
              onRequestDelete={utilityOwner.requestArchiveDelete}
              onCancelDelete={utilityOwner.cancelArchiveDelete}
              onConfirmDelete={utilityOwner.confirmArchiveDelete}
            />
          }
          pickFolder={props.pickFolder}
          openInEditor={props.openInEditor}
          openInTerminal={props.openInTerminal}
          onSelectSession={selectSession}
          selectedLocationId={selectedLocation()?.leafId}
          onSelectLocation={setSelectedLocation}
          onBindingsChanged={() => loadProjection()}
          onSelectedLeafChange={setSelectedBreadcrumb}
          announce={setAnnouncement}
          registerAddProject={(open) => {
            openAddProjectPanel = open
          }}
          registerNewWorktree={(open) => {
            openNewWorktree = open
          }}
          registerNewSession={(open) => {
            openNewSessionPanel = open
          }}
        />

        <Show when={visiblePaneOf('left')}>
          <FileSourceControlSlot
            side="left"
            panes={panesOfSide('left')}
            visiblePane={visiblePaneOf('left')}
            runtime={props.runtime}
            runtimeSessionId={selectedSession() || undefined}
            sessionWorktreeId={selectedSessionWorktreeId()}
            location={selectedLocation()}
            scope={activeScope()}
            openPath={openEditorPathFor(selectedSessionWorktreeId())}
            followFolder={focusedTerminalFolder()}
            externalOpen={props.externalOpen}
            capabilityOf={capabilityOf}
            onShow={showPane}
            onCollapse={() => collapseSide('left')}
            onResize={setPaneSize}
            onOpenFile={openFileInEditorLeaf}
            recentPaths={recentFiles().get(selectedSessionWorktreeId() ?? '') ?? []}
            registerQuickOpen={registerQuickOpen}
            onAddToAgent={addPathToAgent}
          />
        </Show>
        <section
          class="dev-center"
          data-center-empty={centerShowsNoTerminal() ? '' : undefined}
          id="dev-center"
          aria-label="Developer workspace panes"
          tabIndex={-1}
        >
          <KeyringNotice
            problem={(() => {
              const state = runtimeState()
              return state.status === 'unavailable' ? state.keyringProblem : undefined
            })()}
          />
          <Show
            when={selectedLocation()}
            fallback={
              <Show when={!centerHasNoSession()} fallback={centerPlaceholder()}>
                <>
                  <Show when={chatTarget()} keyed>
                    {(target) => (
                      <div class="dev-center-chat" data-dev-center-chat="">
                        {props.renderSessionChat?.(target)}
                      </div>
                    )}
                  </Show>
                  {/* Covered, not unmounted or resized: the terminals keep their size, stream and
                    scrollback while chat is in front, so the PTY never sees a resize. */}
                  <div
                    ref={(element) => {
                      centerPanes = element
                    }}
                    class="dev-center-panes"
                    data-tabs={tabsOn() ? '' : undefined}
                    data-covered={chatShown() ? '' : undefined}
                    inert={chatShown() || undefined}
                    aria-hidden={chatShown() || undefined}
                  >
                    <Show when={tabsOn()}>
                      <Suspense>
                        <DevTabStrip
                          tabs={tabItems()}
                          activeId={tabSet().activeId}
                          canAdd={tabSet().tabs.length < MAX_DEV_TABS}
                          onSelect={(id) => void showTab(id)}
                          onClose={closeTab}
                          {...(selectedSession() && canManageTerminal()
                            ? {
                                onNewTerminal: () => newTerminalFromShortcut(),
                                onNewAgent: newAgentTerminalFromShortcut,
                                onLaunchHarness: (harness) =>
                                  newTerminalFromShortcut(undefined, harness.command),
                                listHarnesses: listTabHarnesses,
                              }
                            : {})}
                        />
                      </Suspense>
                    </Show>
                    <Suspense
                      fallback={<p class="dev-pane-state__line">Loading workspace panes…</p>}
                    >
                      <DevLayoutView
                        state={layout()}
                        unavailable={runtimeState().status === 'unavailable'}
                        renderTerminalLeaf={(leaf) => {
                          if (import.meta.env.DEV && FixtureTerminalPane && fixtureMode())
                            return (
                              <Suspense
                                fallback={
                                  <p class="dev-pane-state__line">Loading test terminal…</p>
                                }
                              >
                                <FixtureTerminalPane
                                  connect={createFixtureTerminalConnect()}
                                  fromSequence="0"
                                  subscribeToObservations={fixtureTerminalObservations}
                                  write={() => true}
                                  worktreeLabel="Example project"
                                />
                              </Suspense>
                            )

                          return renderRuntimeTerminalLeaf(leaf)
                        }}
                        renderEditorLeaf={(leaf) => {
                          // Only "is anything open here" re-runs this; the deck follows its tabs
                          // itself, so a tab change never re-mounts the open editors.
                          if (!editorPaneOpen(leaf.id)) return undefined
                          const scope = props.runtime.preferenceScope?.()
                          if (!scope) return undefined
                          const update = (change: (tabs: EditorTabsState) => EditorTabsState) =>
                            setEditorPanes((state) => updateEditorPane(state, leaf.id, change))
                          return (
                            <Suspense
                              fallback={<p class="dev-pane-state__line">Loading editor…</p>}
                            >
                              <EditorDeck
                                runtime={props.runtime}
                                state={editorPaneTabs(editorPanes(), leaf.id)}
                                onActivate={(key) => update((tabs) => activateEditorTab(tabs, key))}
                                onPin={(key) => update((tabs) => pinEditorTab(tabs, key))}
                                onClose={(key) => update((tabs) => closeEditorTab(tabs, key))}
                                onDirtyChange={(key, dirty) =>
                                  update((tabs) => setEditorTabDirty(tabs, key, dirty))
                                }
                              />
                            </Suspense>
                          )
                        }}
                        onClose={closeLeaf}
                        onFocus={(leafId) => updateLayout((state) => focusPane(state, leafId))}
                        onResize={(splitId, ratio) =>
                          updateLayout((state) =>
                            resizeSplit(state, splitId, Math.round(ratio * 20) / 20)
                          )
                        }
                        onMoveTo={(leafId, targetLeafId, placement, direction) => {
                          const suffix = ++nextPaneId
                          updateLayout((state) =>
                            movePane(
                              state,
                              leafId,
                              targetLeafId,
                              placement,
                              direction,
                              `dev-move-${suffix}`
                            )
                          )
                          focusPaneElement(leafId)
                          setAnnouncement('Pane moved')
                        }}
                      />
                    </Suspense>
                  </div>
                </>
              </Show>
            }
          >
            {(location) => (
              <Suspense fallback={<p class="dev-pane-state__line">Loading terminal…</p>}>
                <Show when={activeScope()}>
                  {(scope) => (
                    <LocationTerminalPane
                      runtime={props.runtime}
                      scope={scope()}
                      location={location()}
                      capabilityStatus={capabilitySnapshotStatus()}
                      canAttach={capabilities().get('dev.terminal.attach')?.granted}
                      canInput={capabilities().get('dev.terminal.input')?.granted}
                      canManage={capabilities().get('dev.machine.manage')?.granted}
                    />
                  )}
                </Show>
              </Suspense>
            )}
          </Show>
        </section>

        <Show when={!props.utilityHostOwnedByShell && visiblePaneOf('right')}>
          <Suspense fallback={<p class="dev-pane-state__line">Loading workspace utilities…</p>}>
            <SharedDevUtilityHost
              owner={utilityOwner}
              restoreFocusRef={() => rightUtilityOpener}
              onOpenSession={({ projectId, runtimeSessionId }) =>
                selectSession(projectId, runtimeSessionId)
              }
            />
          </Suspense>
        </Show>
      </div>
      <p class="sr-only" aria-live="polite">
        {announcement()}
      </p>
    </main>
  )
}

/**
 * Truthful per-pane provider state: real panes mount where a provider
 * contract exists (browser/devices); panes whose UI surface is owned by
 * another slice name their capability and its exact state — never a generic
 * placeholder.
 */
function PaneProviderState(props: {
  title: string
  capability: DevCapability
  state?: { granted: boolean; reason?: string }
}) {
  return (
    <div class="dev-pane-state">
      <p class="dev-pane-state__line">
        <Show
          when={props.state}
          fallback={`${props.title} is available once this device’s runtime is running.`}
        >
          <Show
            when={props.state!.granted}
            fallback={`${props.title} is not available on this device.`}
          >
            {`${props.title} is connected.`}
          </Show>
        </Show>
      </p>
    </div>
  )
}

function FileSourceControlSlot(props: {
  side: 'left'
  panes: readonly DevUtilityPreference[]
  visiblePane: DevUtilityPreference | undefined
  runtime: DevRuntimeService
  runtimeSessionId: string | undefined
  /**
   * The selected session's own worktree, so the Files and Source Control
   * panes act on the worktree the session belongs to rather than the first
   * ready one on the node.
   */
  sessionWorktreeId: string | undefined
  /**
   * An approved folder on an SSH machine, when one is selected: Files and Source Control then show
   * that folder, read only, instead of the session's worktree.
   */
  location: DevNavLocationTarget | undefined
  scope: Scope | undefined
  /**
   * The open editor file's relative path, when it belongs to the session's
   * worktree — the Files tree marks that row as selected.
   */
  openPath: string | undefined
  /** The focused terminal's folder in the worktree: the Files tree reveals it after a `cd`. */
  followFolder: string | undefined
  externalOpen: FilesExternalOpen | undefined
  capabilityOf(pane: DevUtilityPane): { granted: boolean; reason?: string } | undefined
  onShow(pane: DevUtilityPane): void
  onOpenFile(file: FilesOpenRequest): void
  /** Files opened recently in the session's worktree, newest first. */
  recentPaths: readonly string[]
  registerQuickOpen(open: () => void): () => void
  onAddToAgent(relativePath: string): boolean
  onCollapse(): void
  onResize(pane: DevUtilityPane, size: number): void
}) {
  const visibleItem = () =>
    props.visiblePane ? utilityPaneById.get(props.visiblePane.pane) : undefined
  const resizablePane = () => props.visiblePane
  // Memos, so a width change (a new preference object per resize step) never re-creates the pane.
  const runtimeReady = createMemo(() => props.runtime.state().status === 'ready')
  const shownPane = createMemo(() => props.visiblePane?.pane)
  const isFileSourceControlSlot = () =>
    props.side === 'left' &&
    props.panes.some((item) => item.pane === 'files') &&
    props.panes.some((item) => item.pane === 'source_control')
  const paneBody = (pane: DevUtilityPane) => {
    const folder = props.location
    const scope = props.scope
    if (runtimeReady() && folder && scope && (pane === 'files' || pane === 'source_control')) {
      const label = `${folder.machine}: ${folder.root.label}`
      return (
        <Suspense fallback={<p class="dev-pane-state__line">Loading…</p>}>
          <Show
            when={pane === 'files'}
            fallback={
              <LocationChangesPane
                runtime={props.runtime}
                scope={scope}
                rootId={folder.root.id}
                label={label}
              />
            }
          >
            <LocationFilesPane
              runtime={props.runtime}
              scope={scope}
              rootId={folder.root.id}
              label={label}
            />
          </Show>
        </Suspense>
      )
    }
    if (pane === 'files') {
      return runtimeReady() ? (
        <FilesPane
          runtime={props.runtime}
          worktreeId={props.sessionWorktreeId}
          openPath={props.openPath}
          followFolder={props.followFolder}
          externalOpen={props.externalOpen}
          onOpenFile={props.onOpenFile}
          recentPaths={props.recentPaths}
          registerQuickOpen={props.registerQuickOpen}
          onAddToAgent={props.onAddToAgent}
        />
      ) : (
        <PaneProviderState
          title="Files"
          capability={PANE_CAPABILITY[pane]}
          state={props.capabilityOf(pane)}
        />
      )
    }
    if (pane === 'source_control') {
      return runtimeReady() ? (
        <SourceControlPane
          runtime={props.runtime}
          runtimeSessionId={props.runtimeSessionId}
          worktreeId={props.sessionWorktreeId}
        />
      ) : (
        <PaneProviderState
          title="Source control"
          capability={PANE_CAPABILITY[pane]}
          state={props.capabilityOf(pane)}
        />
      )
    }
    return (
      <PaneProviderState
        title={utilityPaneById.get(pane)!.title}
        capability={PANE_CAPABILITY[pane]}
        state={props.capabilityOf(pane)}
      />
    )
  }
  return (
    <aside
      class={cn('dev-utility', {
        'dev-utility--left': props.side === 'left',
        'dev-utility--open': Boolean(props.visiblePane),
        'dev-utility--size-240': props.visiblePane?.size === 240,
        'dev-utility--size-336': props.visiblePane?.size === 336,
        'dev-utility--size-384': props.visiblePane?.size === 384,
      })}
      id={`dev-utility-${props.side}`}
      aria-label="Developer utilities (left)"
    >
      <section
        id={`dev-utility-panel-${props.side}`}
        aria-labelledby={`dev-utility-heading-${props.side}`}
        class="dev-utility-panel"
      >
        <div class="dev-utility-panel__heading">
          <Heading
            as="h2"
            size="subsection"
            id={`dev-utility-heading-${props.side}`}
            data-utility-panel-title=""
          >
            {visibleItem()?.title}
          </Heading>
          <ActionButton
            type="button"
            variant="ghost"
            size="icon-sm"
            tooltip="Collapse left utility slot"
            aria-label="Collapse left utility slot"
            onClick={props.onCollapse}
          >
            <X aria-hidden="true" />
          </ActionButton>
        </div>
        <div class="dev-utility-panel__content">
          <Suspense fallback={<p class="dev-pane-state__line">Loading pane…</p>}>
            {paneBody(shownPane()!)}
          </Suspense>
        </div>
        <Show when={isFileSourceControlSlot()}>
          <div class="dev-utility__file-source-selector">
            <div class="dev-utility__selector" role="group" aria-label="Files and Source Control">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                class="min-w-0 flex-1"
                aria-label="Files"
                aria-pressed={props.visiblePane?.pane === 'files'}
                onClick={() => props.onShow('files')}
              >
                <FolderTree aria-hidden="true" />
                <span class="dev-utility__selector-label">Files</span>
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                class="min-w-0 flex-1"
                aria-label="Source control"
                aria-pressed={props.visiblePane?.pane === 'source_control'}
                onClick={() => props.onShow('source_control')}
              >
                <GitBranch aria-hidden="true" />
                <span class="dev-utility__selector-label">Source control</span>
              </Button>
            </div>
          </div>
        </Show>
      </section>
      <Show when={Boolean(resizablePane())}>
        <UtilityResizeHandle
          side={props.side}
          size={resizablePane()?.size ?? defaultLeftUtilitySize}
          onResize={(size) => {
            const pane = resizablePane()
            if (pane) props.onResize(pane.pane, size)
          }}
        />
      </Show>
    </aside>
  )
}
