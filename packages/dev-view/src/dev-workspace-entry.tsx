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
import { firstMessageWaits } from './chat/first-message'
import type { TerminalAgentTools } from './terminal/adea-view'
import { tuiBridge } from './terminal/tui-bridge'
import type { DevWindowTarget } from './open-window'
import { useWorkspaceState, workspaceStore, wideViewportAtLoad } from '@adea-ai/state'
import type {
  DevCapability,
  DevUtilityPane,
  DevStreamFrame,
  FileIdentity,
  GitStatus,
  PaneLeaf,
  Scope,
} from '@adea-ai/types/dev-runtime'
import '@adea-ai/app-ui/dev-view.css'
import { dismissNotice, notifyError, notifyInfo } from '@adea-ai/app-ui/lib/notify'
import { cn } from '@adea-ai/app-ui/lib/utils'
import { PEER_FILE_MAX_WRITE_BYTES } from '@adea-ai/types/peer-dev'
import {
  isSandboxGuestOperation,
  type SandboxGitIndexInput,
} from '@adea-ai/types/sandbox-guest-operations'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@adea-ai/ui/components/ui/alert-dialog'
import { PanelRightClose, PanelRightOpen } from '@lucide/solid'
import {
  Loading,
  Show,
  createEffect,
  createMemo,
  flush,
  getOwner,
  onCleanup,
  onSettled,
  runWithOwner,
  untrack,
  type Accessor,
} from 'solid-js'
import { lazy } from '@adea-ai/app-ui/lib/lazy-surface'
import { type JSX } from '@solidjs/web'
import { Portal } from '@solidjs/web'
import {
  agentSessionSurface,
  chatUiShowsAgent,
  sessionSurfaceFor,
  sessionSurfacePreferences,
  setSessionSurface,
  type SessionSurface,
} from './session-surface'

import { createDevKeyboardController, isEditableTarget } from './keyboard'
import { ToolbarActionButton } from './toolbar-action-button'
import { LAST_TERMINAL_CLOSE_HINT } from './shortcuts'
import {
  EMPTY_FOCUS_HISTORY,
  focusBackTarget,
  noteFocus,
  type FocusHistory,
} from './layout/focus-history'
import { FilesSectionBar } from './sidebar/files-section-bar'
import type { FileSourceControlParts } from './sidebar/file-source-control-slot'
import { createProjectionLoad } from './projection-load'
import { centerEmptyChoice } from './center-empty'
import { DevEmptyView } from './dev-empty-view'
import { createKeptPanes } from './terminal/kept-panes'
import {
  closePane,
  countLeaves,
  createLayoutState,
  focusPane,
  highestPaneIdNumber,
  MAX_LAYOUT_LEAVES,
  listLeaves,
  neighborLeaf,
  normalizeLayout,
  resizeSplit,
  splitPane,
  splitPaneFrom,
  splitPaneFitting,
  splitPaneDisabled,
  paneViewAfterEdit,
  reopenPane,
  replacePane,
  movePane,
  PANE_TITLE_MAX_LENGTH,
  paneTitle,
  withPaneTitle,
  type DevLayoutState,
  EMPTY_PANE_VIEW,
  type PaneView,
} from './layout/operations'
import { chooseSplitPlacement } from './layout/placement'
import type { DevPaneActionHandlers } from './layout/layout-view'
import type { RunningPane } from './layout/close-running-panes'
import { AgentPaneSurface } from './layout/agent-pane-surface'
import { focusPaneFrame, paneTerminalInput, typeInClickedPane } from './layout/pane-keyboard'
import { agentTerminalMarks, paneAgentSurface, paneAgentTerminal } from './layout/pane-agents'
import type { EndedPaneAgent } from './terminal/toolbar-menus'
import type { LayoutStorage } from './layout/storage'
import { devSessionTabsOn } from './layout/session-layout'
import type { DevProjectNames, DevRuntimeService, DevWorkspaceProjection } from './platform'
import type { CanonicalRuntimeBinding } from './utility-context'
import {
  contextRereadMs,
  createGuestEditorRuntime,
  createRuntimeGuestBridge,
  createSandboxRestartWatch,
  restartSandbox,
  sandboxGuestPending as sandboxGuestPendingFor,
  sandboxTerminalEndedOnItsOwn,
  waitForSandbox,
} from './execution/sandbox-session'
import {
  createSessionContextResolver,
  createSessionRoutedRuntime,
  readSessionExecutionContext,
} from './execution/session-execution-context'
import { LOCKED_REVIEW_AGENT } from '@adea-ai/types/locked-review'
import { deviceFolderHostId } from '@adea-ai/types/machine-host'
import type {
  ExecutionMode,
  SessionAccess,
  SessionExecutionContext,
} from '@adea-ai/types/execution-mode'
import {
  sessionToolAvailability,
  type SessionRoutingAuthority,
  type SessionTool,
  type SessionToolAvailability,
} from '@adea-ai/types/session-execution-routing'
import { createSharedDevUtilityOwner, type SharedDevUtilityOwner } from './utility-owner'
import { createCurrentSignal } from './current-signal'
import type { TerminalStreamSocket } from './terminal/transport'
import type { ShellObservation } from './terminal/blocks'
import type { OpenTerminalOptions, OpenTerminalResult } from './terminal/open-terminal'
import {
  agentTerminalPlacement,
  createExclusiveRunner,
  launchWithin,
  isTerminalPlaceholderLeaf,
  endedTerminalLeafId,
  terminalReachable,
  terminalsLeftBehind,
  terminatesOnLastClose,
  TERMINAL_PLACEHOLDER_PREFIX,
} from './terminal/terminal-close'
import type { ClipboardOutcome } from './terminal/clipboard'
import {
  resolveTerminalLeafView,
  runTerminalLookupKey,
  sameSessionBinding,
  sameTerminalLeafView,
} from './terminal/terminal-leaf-view'
import {
  createSelectionNotices,
  resolveDevSelection,
  requestedProjectRemoved,
  selectableDevProjects,
  sameDevSelection,
  type DevSelection,
} from './selection'
import { lastDevSelection, rememberDevSelection } from './last-selection'
import { archivedSessionsRevision } from './archived-sessions'
import { projectOverridesRevision } from './machines/machine-execution'
import {
  devBindingsFromProjection,
  type DevNavBinding,
  type DevNavLocationTarget,
  type DevNavPeerTarget,
} from './sidebar/dev-nav-model'
import {
  createDevPendingStarts,
  selectableProjectIds,
  withoutFailedStartSessions,
  withStartedSessions,
} from './sidebar/pending-starts'
import { TerminalAttaching } from './terminal/terminal-attaching'
import type { FilesExternalOpen, FilesOpenRequest } from './files/files-pane'
import {
  activateEditorTab,
  closeEditorTab,
  openEditorTab,
  pinEditorTab,
  renameEditorTabs,
  rememberRecentFile,
  setEditorTabDirty,
} from './editor/editor-tabs'
import {
  EMPTY_EDITOR_PANES,
  activeEditorPaneTab,
  dropEditorPane,
  editorPaneTabs,
  focusEditorPane,
  pruneEditorPanes,
  renameEditorPanes,
  splitEditorPane,
  targetEditorLeaf,
  unsavedOnlyIn,
  updateEditorPane,
  type EditorPanesState,
} from './editor/editor-panes'
import {
  keepEditorPanes,
  keptEditorPanes,
  renameEditorDrafts,
  restoreUnsavedText,
} from './editor/editor-drafts'
import { editorDocumentKey } from './editor/editor-sync'
import type { EditorFileRename, EditorTabsState } from './editor/editor-tabs'
import {
  DevWorkspaceSidebar,
  type DevSessionTabsApi,
  type DevWorkspaceNavHost,
} from './sidebar/dev-workspace-sidebar'
import { filesSection, filesSectionWorktreeId, setFilesSection } from './sidebar/files-section'
import { agentPathMention, dispatchInsertText, findInsertTextReceiver } from './insert-text'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  runningSessionAgent,
  runningTerminalAgent,
  runningTerminalCommand,
  runningTerminalDetail,
  runningTerminalProgram,
  sessionHarnessAgent,
} from './terminal/running-agents'
import { markNeedsYouSeen, needsYouUnseen } from './layout/needs-you'
import {
  openRequestPane,
  pendingDevOpen,
  requestDevSessionOpen,
  settleDevOpen,
} from './layout/open-request'
import {
  layoutOwnerAfterEdit,
  paneFolder,
  reportSessionPanes,
  withPaneFolder,
  type PaneFolders,
  type SessionPane,
} from './layout/session-panes'
import { terminalShellName } from './terminal/terminal-shells'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Toolbar } from '@adea-ai/ui/components/ui/toolbar'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { LoadingIndicator } from '@adea-ai/app-ui/components/loading-indicator'
import { LoadingBar } from '@adea-ai/ui/components/ui/progress'
import { loadTerminals, RuntimeTerminalPane } from './terminal/lazy-terminal-pane'
import { onIdleSessionsSlept } from './sleep/sleep-preference'

// Keep the sidebar and runtime controls independent of the central split
// renderer. Its resize dependency is loaded when the panes actually mount.
const DevLayoutView = lazy(() =>
  import('./layout/layout-view').then((module) => ({ default: module.DevLayoutView }))
)
const DevNameDialog = lazy(
  () => import('./sidebar/dev-nav-dialogs').then((module) => ({ default: module.DevNameDialog })),
  { dismiss: (props) => props.onClose() }
)
// Shown only when this computer's keyring cannot be used (Linux), so its copy loads then (adea#364).
const SessionWakeNotice = lazy(
  () =>
    import('./sleep/session-wake-notice').then((module) => ({ default: module.SessionWakeNotice })),
  { quiet: true }
)
const CloseRunningPanes = lazy(
  () =>
    import('./sidebar/dev-nav-dialogs').then((module) => ({ default: module.CloseRunningPanes })),
  { dismiss: (props) => props.onCancel() }
)
const KeyringNotice = lazy(
  () => import('./keyring-notice').then((module) => ({ default: module.KeyringNotice })),
  { quiet: true }
)
// Moving focus or a divider by direction, and evening panes out, load on the first such shortcut.
const directionalLayout = () => import('./layout/directional')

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
  /** Shows a project or session in a native window; see `DevWorkspaceSidebarProps.openInNewWindow`. */
  openInNewWindow?: (target: DevWindowTarget) => void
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
  renderAgentPane?: (
    target: Readonly<{ projectId: string; runtimeSessionId: string }>
  ) => JSX.Element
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
    options?: DevHarnessTerminalLaunchOptions
  ) => Promise<DevHarnessTerminalLaunch>
  /**
   * Warms what `launchHarnessTerminal` reads (the installed harnesses, the workspace's agent) for
   * a scope, so the launch a new session makes right after does not wait on those reads.
   */
  prepareHarnessTerminal?: (scope: Scope) => void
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
  /**
   * The host's Dev view setup (adea#333-#335), shown in the center while the workspace has no
   * project at all. Projects without a session keep `renderFirstRun`, so the chat first run is
   * unchanged. `fallback` is Dev view's own empty state, for a setup that is finished or skipped.
   */
  renderOnboarding?: (
    context: Readonly<{
      fallback: JSX.Element
      /**
       * Opens the add-project picker, or with an SSH machine's name its folder step there
       * (adea#326). A project added on this computer starts its first session by itself.
       */
      onAddProject: (machine?: string) => void
      refresh: () => Promise<unknown>
    }>
  ) => JSX.Element
  /** Told how many projects the workspace lists, each time that changes once they are read. */
  onProjectsListed?: (count: number) => void
}>

/** How a host launches a harness into a new terminal of a session. */
export type DevHarnessTerminalLaunchOptions = Readonly<{
  /**
   * Aborts at Dev view's deadline. Aborted before the launch is dispatched, the host must answer
   * `ok: false` at once and never dispatch; after dispatch it ignores the signal.
   */
  signal?: AbortSignal
  /** The harness family to start (`claude-code`, `pi`, …); absent, the person's default. */
  harness?: string
  /**
   * Start it next to the session's running agent, in its own terminal and conversation (a second
   * agent in another pane of the session), rather than answering with the running one.
   */
  alongside?: true
}>

/** What a host's harness launch into a new terminal ended with. */
export type DevHarnessTerminalLaunch =
  | Readonly<{ ok: true; terminalId: string }>
  | Readonly<{
      ok: false
      message: string
      /** Nothing to launch: no harness is installed on this machine, so a shell opens instead. */
      noHarness?: true
      /** The person's harness is installed, but only they can start it (its sign-in), so a shell opens. */
      unstarted?: Readonly<{ name: string; signedOut: boolean }>
      /** The session's folder was refused (replaced, access removed, missing): no shell opens. */
      folderRefused?: true
      /** The harness asked for is not one the host starts (its sign-in unverified): it is typed. */
      notLaunchable?: true
    }>

/** The session a chat surface renders. */
export type DevSessionChatTarget = Readonly<{
  scope: Scope
  projectId: string
  runtimeSessionId: string
  /** The project's display name, read live; absent until the projection names it. */
  readonly projectName?: string
  /** The branch the session's worktree has checked out, read live, when known. */
  readonly branch?: string
  /**
   * Whether the session's agent is known to be one chat follows, read live. Until then its
   * terminal can still take the pane from chat.
   */
  readonly followsAgent?: boolean
  /**
   * The pane's terminal, for the chat of an agent started in another pane of the session (beside
   * the session's own agent): chat follows only the run bound to this terminal, and Show Agent TUI
   * (`showAgentTerminal()`) flips only this pane. Absent: the session's own agent.
   */
  terminalId?: string
  /**
   * The session's agent moved from chat into its CLI (Continue in CLI): shows `terminalId`, the
   * terminal its harness now runs in, in the agent's pane, and flips that pane to the CLI. With no
   * terminal named, only flips it; the pane picks up the run's terminal as it does for any run.
   */
  showAgentTerminal?(terminalId?: string): void
  /**
   * Shows another session of this workspace that the chat just made or reopened (a switch's, a
   * fork's, a comparison candidate's): selected and drawn at once, before the projection lists it,
   * as a session started from the sidebar is (adea#399). Absent in a pane's own chat.
   */
  openSession?(
    session: Readonly<{
      projectId: string
      runtimeSessionId: string
      worktreeId: string
      repoId: string
      generation: number
    }>
  ): void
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
/** How long the center waits on its first reads behind the loading bar before drawing anyway. */
const CENTER_LOADING_CAP_MS = 10_000
/** How long a new session's pane says its first terminal is starting before offering the button. */
const FIRST_TERMINAL_WAIT_MS = 20_000
/** How long the default harness launch may take before Dev view stops waiting on it. */
const HARNESS_LAUNCH_WAIT_MS = 15_000

/** A launch that threw, as the refusal Dev view announces. */
const launchFailure = (error: unknown): DevHarnessTerminalLaunch => ({
  ok: false,
  message: error instanceof Error && error.message ? error.message : 'it did not start',
})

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
const PeerFileEditor = lazy(
  () => import('./editor/editor-deck').then((module) => ({ default: module.CodeEditor })),
  { dismiss: (props) => props.onClose?.() }
)
const LocationFilesPane = lazy(() =>
  import('./locations/folder-panel').then((module) => ({ default: module.LocationFilesPane }))
)
const LocationChangesPane = lazy(() =>
  import('./locations/folder-panel').then((module) => ({ default: module.LocationChangesPane }))
)
// The sidebar's Files / Source control section loads beside the entry (adea#389). Its module is
// requested as the entry evaluates, so it is normally in hand by the time the sidebar shows it.
// The entry lends it the section's bar and the lazy panes above.
const fileSourceControlParts: FileSourceControlParts = {
  Bar: FilesSectionBar,
  FilesPane,
  SourceControlPane,
  LocationFilesPane,
  LocationChangesPane,
}
const loadFileSourceControlSlot = () => import('./sidebar/file-source-control-slot')
void loadFileSourceControlSlot().catch(() => undefined)
const FileSourceControlSlot = lazy(() =>
  loadFileSourceControlSlot().then((module) => ({ default: module.FileSourceControlSlot }))
)
const PeerSessionPane = lazy(() =>
  import('./peers/peer-session-pane').then((module) => ({ default: module.PeerSessionPane }))
)
const LocationTerminalPane = lazy(() =>
  import('./locations/location-terminal-pane').then((module) => ({
    default: module.LocationTerminalPane,
  }))
)

const loadSessionRunTerminal = () => import('./terminal/session-run-terminal')

/** The pane's close button, which the close's ask points at; else the pane itself. */
function closeAnchor(leafId: string): Element | undefined {
  if (typeof document === 'undefined') return undefined
  const pane = document.querySelector(`[data-pane-id="${CSS.escape(leafId)}"]`)
  const button = pane?.querySelector('[data-pane-action="dev.close-pane"]')
  // The narrowest panes hide the button (dev-view.css): Close then sits in the actions menu.
  if (button?.checkVisibility()) return button
  return pane?.querySelector('.dev-pane-actions') ?? pane ?? undefined
}

/**
 * Moves focus to a pane. `typing` is for keyboard moves: the pane's terminal takes the keys, so the
 * next thing typed goes there instead of nowhere. `'file'`, for a file just opened to stay, gives
 * them to its text too; a move between panes does not, since the pane shortcuts are off in there.
 */
function focusPaneElement(leafId: string, options: { typing?: boolean | 'file' } = {}) {
  requestAnimationFrame(() => {
    const target = [...document.querySelectorAll<HTMLElement>('[data-pane-id]')].find(
      (element) => element.dataset.paneId === leafId
    )
    const terminal = options.typing && target ? paneTerminalInput(target) : undefined
    const input =
      terminal ??
      (options.typing === 'file'
        ? target?.querySelector<HTMLElement>('[role="tabpanel"][data-selected] .cm-content')
        : undefined)
    input?.focus()
    // Also when the editor cannot take them: it is still loading, or its preview is shown.
    if (target && (!input || input !== document.activeElement)) focusPaneFrame(target)
  })
}

/** Whether the keys typed now go to this pane. */
function paneHasKeyboard(leafId: string): boolean {
  return document.activeElement?.closest<HTMLElement>('[data-pane-id]')?.dataset.paneId === leafId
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
  const [editorPanes, setEditorPanes] = createCurrentSignal<EditorPanesState>(EMPTY_EDITOR_PANES)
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
  const [recentFiles, setRecentFiles] = createCurrentSignal<ReadonlyMap<string, readonly string[]>>(
    new Map()
  )
  const [projection, setProjection] = createCurrentSignal<DevWorkspaceProjection | undefined>()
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
  /** Projects being added and sessions just created, drawn and selectable before they are listed. */
  const pendingStarts = createDevPendingStarts()
  const startedProjects = createMemo(() =>
    withStartedSessions(
      projectedProjects(),
      pendingStarts.sessions(),
      (projectId) =>
        projectNames()?.get(projectId) ??
        pendingStarts.projects().find((project) => project.id === projectId)?.name ??
        'Project'
    )
  )
  createEffect(
    projectedProjects,
    (listed) => {
      // Returns nothing: Solid keeps a returned function as the effect's cleanup.
      pendingStarts.settleSessions(listed)
    },
    {
      defer: true,
    }
  )
  const projects = () => props.projects ?? startedProjects()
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
  const [layout, setLayout] = createCurrentSignal<DevLayoutState>(initialLayout())
  /**
   * The session the layout on screen belongs to. A session switch shows the new session before its
   * saved layout is read, and the panes on screen until then are still the old session's.
   */
  const [layoutSessionId, setLayoutSessionId] = createCurrentSignal<string>()
  // The pane that had focus before this one, per session, for Back to the last pane.
  let paneHistory: FocusHistory = EMPTY_FOCUS_HISTORY
  createEffect(
    () => ({ sessionId: layoutSessionId(), leafId: layout().focusedLeafId }),
    ({ sessionId, leafId }) => {
      paneHistory = noteFocus(paneHistory, sessionId, leafId)
    }
  )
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
  const [terminalCloseOutcome, setTerminalCloseOutcome] = createCurrentSignal<
    'freed' | 'kept' | undefined
  >(undefined)
  const [newTerminalPending, setNewTerminalPending] = createCurrentSignal(false)
  const newTerminalWith = createExclusiveRunner(setNewTerminalPending)
  /** Sessions whose harness launch passed its deadline after dispatch and has not answered yet. */
  const harnessLaunchInFlight = new Set<string>()
  /** The same sessions, read reactively: a Sandbox pane keeps its start animation meanwhile. */
  const [launchesInFlight, setLaunchesInFlight] = createCurrentSignal<ReadonlySet<string>>(
    new Set()
  )
  /**
   * The selected session's execution context (adea#338), read from its host. Every tool of the
   * session routes through it: `routedRuntime` refuses a session command the context does not
   * route (labelled, never redirected to the project checkout or another machine).
   */
  const [sessionExecution, setSessionExecution] = createCurrentSignal<
    SessionExecutionContext | undefined
  >(undefined)
  const sessionContexts = createSessionContextResolver(setSessionExecution)
  onCleanup(() => sessionContexts.dispose())
  /** A Sandbox session's guest (adea#329): its Files, search and Source control reads. */
  const sandboxGuest = createRuntimeGuestBridge(props.runtime, () =>
    props.runtime.preferenceScope?.()
  )
  const guestEditorRuntime = (sessionId: string) =>
    createGuestEditorRuntime(props.runtime, sandboxGuest, sessionId, sessionContexts.settled)
  const sessionRoutingAuthority = (): SessionRoutingAuthority => {
    const scope = props.runtime.preferenceScope?.()
    const state = props.runtime.state()
    return {
      ...(scope ? { runtimeHostId: deviceFolderHostId(scope.runtimeNodeId) } : {}),
      granted: !(state.status === 'unavailable' && state.reason === 'runtime_node_revoked'),
      guest: sandboxGuest,
    }
  }
  /** Bumped to read the selected session's context again (a sandbox starting or restarted). */
  const [contextEpoch, setContextEpoch] = createCurrentSignal(0)
  /** The selected Sandbox session's guest folder, once its sandbox is ready. */
  const sandboxGuestPath = () => {
    const context = sessionExecution()
    return context?.mode === 'sandbox' &&
      context.state === 'ready' &&
      context.resource.kind === 'sandbox'
      ? context.resource.guestPath
      : undefined
  }
  /**
   * The selected session is a Sandbox session whose guest has not answered yet (just created, or
   * its context still being read): Files and Source control show loading, never the host folder
   * the session's worktree id also names (#336 Q08).
   */
  const sandboxGuestPending = () => {
    const sessionId = selectedSession()
    return (
      !fixtureMode() &&
      sandboxGuestPendingFor({
        sessionId,
        contextSessionId: sessionExecution()?.sessionId,
        recordMode: selectedSessionRecord()?.executionMode,
        guestKnown: Boolean(sessionId) && sandboxGuests().has(sessionId),
      })
    )
  }
  /**
   * What each Sandbox session's guest was last read as (its folder and login shell), kept per
   * session: its panes are named for the guest's shell, never the host's, and its tab's hover
   * card shows the guest folder (#336 Q11).
   */
  const [sandboxGuests, setSandboxGuests] = createCurrentSignal<
    ReadonlyMap<string, Readonly<{ path?: string; shell?: string }>>
  >(new Map())
  createEffect(sessionExecution, (context) => {
    if (context?.mode !== 'sandbox' || context.resource.kind !== 'sandbox') return
    const { guestPath, shell } = context.resource
    if (!guestPath && !shell) return
    const known = sandboxGuests().get(context.sessionId)
    if (known?.path === (guestPath || undefined) && known?.shell === shell) return
    setSandboxGuests((current) =>
      new Map(current).set(context.sessionId, {
        ...(guestPath ? { path: guestPath } : {}),
        ...(shell ? { shell } : {}),
      })
    )
  })
  /** The guest a Sandbox session's panes run in; undefined for any other session. */
  const sandboxGuestFor = (sessionId: string): Readonly<{ shell?: string }> | undefined => {
    const known = sandboxGuests().get(sessionId)
    if (known) return known.shell ? { shell: known.shell } : {}
    const context = sessionExecution()
    if (context?.sessionId === sessionId) return context.mode === 'sandbox' ? {} : undefined
    return selectedSession() === sessionId && selectedSessionRecord()?.executionMode === 'sandbox'
      ? {}
      : undefined
  }
  /** Sandbox sessions whose sandbox was last read as stopped: their rows offer Restart. */
  const [stoppedSandboxes, setStoppedSandboxes] = createCurrentSignal<ReadonlySet<string>>(
    new Set()
  )
  createEffect(sessionExecution, (context) => {
    if (context?.mode !== 'sandbox') return
    const stopped = context.state === 'stopped'
    if (stoppedSandboxes().has(context.sessionId) === stopped) return
    const next = new Set(stoppedSandboxes())
    if (stopped) next.add(context.sessionId)
    else next.delete(context.sessionId)
    setStoppedSandboxes(next)
  })
  /**
   * Files and Source control show a sandbox's checkout: its files are staged and committed in the
   * guest, and what the guest cannot do (new, renamed and deleted files, discard, push) is left out.
   */
  const showsSandboxFiles = () =>
    !browseCheckoutId() &&
    !fixtureMode() &&
    Boolean(selectedSession()) &&
    sandboxGuestFor(selectedSession()) !== undefined
  const changeSandboxIndex = async (request: SandboxGitIndexInput) => {
    const context = sessionExecution()
    if (context?.mode !== 'sandbox' || context.state !== 'ready')
      throw new Error('Refresh the Sandbox session and try again.')
    await sandboxGuest.gitIndex(context.sessionId, context.generation, request)
  }
  /** Starts a stopped Sandbox session's sandbox again, then reads its context afresh. */
  const restartSandboxSession = (sessionId: string) => {
    const scope = props.runtime.preferenceScope?.()
    if (!scope) return
    setAnnouncement('Restarting the sandbox…')
    void restartSandbox(props.runtime, scope, sessionId).then(
      () => {
        const next = new Set(stoppedSandboxes())
        next.delete(sessionId)
        setStoppedSandboxes(next)
        setContextEpoch((epoch) => epoch + 1)
      },
      (reply: { error?: { message?: string } }) =>
        reportTerminalFailure(reply?.error?.message ?? 'The sandbox could not restart.')
    )
  }
  /** Restart, for a Sandbox session whose sandbox stopped (a Docker Sandboxes restart, say). */
  const sessionToolAction = (): Readonly<{ label: string; run: () => void }> | undefined => {
    const context = sessionExecution()
    const scope = props.runtime.preferenceScope?.()
    if (context?.mode !== 'sandbox' || context.state !== 'stopped' || !scope) return undefined
    return { label: 'Restart', run: () => restartSandboxSession(context.sessionId) }
  }
  const routedRuntime = createSessionRoutedRuntime(props.runtime, {
    resolver: sessionContexts,
    authority: sessionRoutingAuthority,
  })
  /** A tool's state for the selected session; undefined with none selected or still resolving. */
  const sessionTool = (tool: SessionTool): SessionToolAvailability | undefined => {
    const context = sessionExecution()
    return context ? sessionToolAvailability(context, tool, sessionRoutingAuthority()) : undefined
  }
  /** The tool's label when the selected session cannot run it now, after its context settles. */
  const sessionToolRefusal = async (tool: SessionTool): Promise<string | undefined> => {
    if (fixtureMode() || !sessionContexts.selectedSessionId()) return undefined
    let context = await sessionContexts.settled().catch(() => undefined)
    // A sandbox read as still being made can trail it by one poll: the sidebar opens a new
    // session's first terminal the moment its own wait reads the sandbox ready, while the context
    // on hand still says "preparing". Refused on that, the default harness gave way to a shell
    // (Andrew, Dec 13: Claude did not start in the sandbox). Read it again first.
    if (
      context?.mode === 'sandbox' &&
      (context.state === 'preparing' || context.state === 'booting')
    ) {
      setContextEpoch((epoch) => epoch + 1)
      flush()
      context = await sessionContexts.settled().catch(() => undefined)
    }
    const result = sessionToolAvailability(context, tool, sessionRoutingAuthority())
    return result.state === 'unavailable' ? result.label : undefined
  }
  // Creating and ending terminals loads on first use; the shell owns the guards.
  const openTerminalLazily = (options: Omit<OpenTerminalOptions, 'execute'>) =>
    loadTerminals().then(
      (terminals) =>
        terminals.openTerminal({
          ...options,
          runtime: routedRuntime,
          execute: (command) => routedRuntime.execute(command),
        }),
      (): OpenTerminalResult => ({
        ok: false,
        message: 'The runtime could not open a new terminal.',
      })
    )
  const [announcement, setAnnouncement] = createCurrentSignal('')
  /**
   * A terminal that did not open is a toast as well as an announcement: a refusal heard only by a
   * screen reader read as "nothing happens" when New terminal was pressed.
   */
  const reportTerminalFailure = (message: string) => {
    setAnnouncement(message)
    notifyError(message, { key: 'dev-new-terminal' })
    // A Sandbox session's terminal refused because its sandbox stopped: read its context now, so
    // Files, Source control and its row say so and offer Restart.
    if (sessionExecution()?.mode === 'sandbox') setContextEpoch((epoch) => epoch + 1)
  }
  const [capabilities, setCapabilities] = createCurrentSignal<
    ReadonlyMap<DevCapability, { granted: boolean; reason?: string }>
  >(new Map())
  const [capabilitySnapshotStatus, setCapabilitySnapshotStatus] = createCurrentSignal<
    'loading' | 'ready' | 'unavailable'
  >('loading')
  /**
   * A latched recovery notice: set the first time a requested selection needs
   * recovery, kept visible across the URL/store convergence, and cleared only
   * when the user makes an explicit selection.
   */
  const [recoveryNotice, setRecoveryNotice] = createCurrentSignal('')
  const clearRecoveryNotice = () => {
    if (recoveryNotice()) dismissNotice('dev-selection-recovery')
    setRecoveryNotice('')
  }
  // The right utility slot's panes share one bundled sidebar, so its single
  // top-bar toggle reopens the pane that was visible before the collapse.
  const [runtimeBindingReady, setRuntimeBindingReady] = createCurrentSignal(false)
  const runtimeState = createMemo(() => props.runtime.state())
  const fixtureMode = () => props.projects !== undefined

  const activeScope = () => props.runtime.preferenceScope?.()

  /** Production path: the authoritative projection, reloaded on demand (latest load wins). */
  const readProjection = createProjectionLoad({
    read: (scope) => props.runtime.projection!(scope),
    apply: setProjection,
  })
  /** Whether a projection read has settled (or none can run), so the sidebar stops waiting. */
  const [projectionSettled, setProjectionSettled] = createCurrentSignal(false)
  // Accessors, not conditional props: the sidebar reads them from click handlers, where a
  // conditional prop would create an unowned computation on every read.
  const sidebarScope = () => (fixtureMode() ? undefined : activeScope())
  const bindingsLoaded = () =>
    fixtureMode() ||
    props.projects !== undefined ||
    projection() !== undefined ||
    projectionSettled()
  const loadProjection = async () => {
    if (props.projects !== undefined) return
    const scope = activeScope()
    if (!scope || !props.runtime.projection) {
      setProjectionSettled(true)
      return
    }
    try {
      await readProjection(scope)
    } finally {
      setProjectionSettled(true)
    }
  }

  onSettled(() => {
    if (props.projects !== undefined) return
    const ready = props.runtime.ready
    if (ready) {
      void ready.then(() => {
        setRuntimeBindingReady(true)
        return loadProjection()
      })
    } else {
      setRuntimeBindingReady(true)
      void loadProjection()
    }
  })
  // Settings › Archived sessions restores and deletes over the same runtime: a restored
  // session shows up in the sidebar at once.
  createEffect(archivedSessionsRevision, () => void loadProjection(), { defer: true })
  // A project's execution mode changed in Settings: New session must start in the new mode.
  createEffect(projectOverridesRevision, () => void loadProjection(), { defer: true })
  // Idle sleep runs for the whole workspace (adea#394): a session it put to sleep shows asleep.
  onCleanup(onIdleSessionsSlept(() => void loadProjection()))
  // Another window of the app (Open in new window) can start, rename or close sessions: coming back
  // to this one reads them.
  if (typeof window !== 'undefined') {
    const onFocus = () => void loadProjection()
    window.addEventListener('focus', onFocus)
    onCleanup(() => window.removeEventListener('focus', onFocus))
  }

  const capabilityOf = (pane: DevUtilityPane) => capabilities().get(PANE_CAPABILITY[pane])
  /** The scope the capability map on screen was read for. */
  let capabilitiesScope: Scope | undefined

  createEffect(
    () => ({
      runtime: props.runtime,
      waiting: Boolean(props.runtime.ready) && !runtimeBindingReady(),
      scope: activeScope(),
      fixture: fixtureMode(),
    }),
    ({ runtime, waiting, scope, fixture }) => {
      if (waiting) return
      if (!scope || fixture) {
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
      void runtime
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
      return () => {
        current = false
      }
    }
  )

  // Selection always resolves inside the active scope's projection; a stale,
  // archived, revoked, or cross-project ID recovers visibly and is corrected
  // once. Fixture selections resolve against the fixture projection.
  const selection = createMemo(
    (): DevSelection => {
      // Only what the sidebar lists: a hidden binding is never selected or recovered to.
      // A project whose last start failed resolves to no session, so its center says why.
      const listed = withoutFailedStartSessions(
        selectableDevProjects(
          projects().map((project) => ({
            id: project.id,
            sessions: project.sessions.map((session) => ({
              id: session.id,
              archived: session.state === 'archived',
              generation: session.generation,
            })),
          })),
          fixtureMode()
            ? undefined
            : selectableProjectIds(
                props.workspaceNav?.projects?.map((project) => project.id),
                pendingStarts.projects()
              )
        ),
        pendingStarts.failures()
      )
      const scope = activeScope()
      const requested = { projectId: requestedProjectId(), sessionId: requestedSessionId() }
      // Nothing is asked for yet (the app just started): what this workspace last showed.
      const last =
        requested.projectId || requested.sessionId || fixtureMode() || !scope
          ? undefined
          : lastDevSelection(scope.workspaceId, listed)
      return resolveDevSelection({
        projects: listed,
        requestedProjectId: last?.projectId ?? requested.projectId,
        requestedSessionId: last?.sessionId ?? requested.sessionId,
        scope,
        observedAt: projection()?.observedAt,
        staleAfterMs: PROJECTION_FRESHNESS_MS,
      })
    },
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
    {
      // A projection reload hands back a new record for the same session; only
      // the fields the panes bind to count as a change. The mode is one of them: a session drawn
      // before the projection listed it had none, and keeping that record read a Sandbox session
      // as its host checkout (Files showed the host folder, #336 Q08).
      equals: (previous, next) =>
        sameSessionBinding(previous, next) && previous?.executionMode === next?.executionMode,
    }
  )
  const selectedSessionWorktreeId = createMemo(
    () => selectedSessionRecord()?.worktreeId || undefined
  )

  // ─── Session sleep (adea#394) ─────────────────────────────────────────────
  // Opening a sleeping session wakes it: its agent reopens the same conversation in a new
  // terminal, shown in the agent's pane. Only a selection does that, once: a session put to sleep
  // while on screen, and one whose last wake failed, wait for the person (the notice's buttons).
  const findSessionRecord = (sessionId: string) => {
    for (const project of projects())
      for (const session of project.sessions) if (session.id === sessionId) return session
    return undefined
  }
  const [wakingSession, setWakingSession] = createCurrentSignal<string | undefined>(undefined)
  const [wakeError, setWakeError] = createCurrentSignal<
    Readonly<{ sessionId: string; message: string }> | undefined
  >(undefined)
  const wakeSessionNow = async (runtimeSessionId: string, fresh = false) => {
    const scope = activeScope()
    const record = findSessionRecord(runtimeSessionId)
    if (!scope || !record?.sleep || wakingSession() === runtimeSessionId) return
    setWakingSession(runtimeSessionId)
    setWakeError(undefined)
    const { wakeSession } = await import('./sleep/sleep-actions')
    const result = await wakeSession(
      props.runtime,
      scope,
      {
        id: runtimeSessionId,
        ...(record.generation !== undefined ? { generation: record.generation } : {}),
      },
      fresh
    )
    await loadProjection()
    setWakingSession(undefined)
    if (!result.ok) {
      setWakeError({ sessionId: runtimeSessionId, message: result.message })
      setAnnouncement(`The agent could not reopen its conversation: ${result.message}`)
      return
    }
    if (result.value.terminalId) showAgentTerminal(runtimeSessionId, result.value.terminalId)
    setAnnouncement(fresh ? 'New conversation started' : 'Agent resumed')
  }
  /** The selected session's sleep, as its notice shows it. */
  const selectedWakeState = createMemo(() => {
    const sessionId = selectedSession()
    if (!sessionId) return undefined
    if (wakingSession() === sessionId) return { kind: 'waking' as const }
    const record = findSessionRecord(sessionId)
    if (!record?.sleep) return undefined
    const error = wakeError()
    if (error?.sessionId === sessionId) return { kind: 'failed' as const, message: error.message }
    if (record.sleep.wakeFailure)
      return { kind: 'failed' as const, message: record.sleep.wakeFailure.message }
    return { kind: 'asleep' as const }
  })
  let wakeOnShow: string | undefined
  createEffect(selectedSession, (sessionId) => {
    wakeOnShow = sessionId || undefined
  })
  createEffect(
    () => {
      const sessionId = selectedSession()
      const record = sessionId ? findSessionRecord(sessionId) : undefined
      return record
        ? `${record.id}|${record.sleep ? 'asleep' : 'awake'}|${record.sleep?.wakeFailure ? 'failed' : ''}`
        : undefined
    },
    (key) => {
      if (!key) return
      const [sessionId, sleep, failed] = key.split('|')
      if (wakeOnShow !== sessionId) return
      wakeOnShow = undefined
      if (sleep === 'asleep' && !failed && !fixtureMode()) void wakeSessionNow(sessionId!)
    }
  )
  /** Wake from the sidebar's menu: the session is opened, and opening it wakes it. */
  const wakeFromSidebar = (runtimeSessionId: string) => {
    if (selectedSession() === runtimeSessionId) {
      void wakeSessionNow(runtimeSessionId)
      return
    }
    const project = projects().find((candidate) =>
      candidate.sessions.some((session) => session.id === runtimeSessionId)
    )
    if (project) selectSession(project.id, runtimeSessionId)
  }
  // Re-read the selected session's context whenever its binding, the runtime or the scope
  // changes; a switch aborts the read in flight and clears the previous session's context first.
  let contextBinding: string | undefined
  createEffect(
    () => {
      const session = selectedSessionRecord()
      const scope = activeScope()
      const projectId = selectedProject()
      if (fixtureMode() || !session || !scope || !projectId) return undefined
      const status = props.runtime.state().status
      const binding = JSON.stringify([
        scope.accountId,
        scope.workspaceId,
        scope.runtimeNodeId,
        projectId,
        session.id,
        session.worktreeId,
        session.generation,
        session.state,
        session.executionMode,
        status,
      ])
      return { binding, key: `${binding}#${contextEpoch()}`, scope, projectId, session }
    },
    (next) => {
      if (!next) {
        contextBinding = undefined
        sessionContexts.select(undefined)
        return
      }
      // Only the epoch moved: the same session read again, its context kept on screen meanwhile.
      const refresh = contextBinding === next.binding
      contextBinding = next.binding
      sessionContexts.select({
        key: next.key,
        sessionId: next.session.id,
        refresh,
        resolve: () =>
          readSessionExecutionContext(props.runtime, next.scope, next.projectId, next.session),
      })
    }
  )
  // A session still being made, or whose state could not be told, is read again until it is ready
  // or failed. A ready or stopped sandbox is read again now and then: Docker Sandboxes can stop it
  // under the session (a daemon restart), and the panes must then say "Session stopped" and offer
  // Restart (#336 Q21).
  createEffect(
    // Each read publishes a new context, so this runs again after every read.
    sessionExecution,
    (context) => {
      const delay = contextRereadMs(context)
      if (!delay) return undefined
      const timer = setTimeout(() => setContextEpoch((epoch) => epoch + 1), delay)
      return () => clearTimeout(timer)
    }
  )
  // Chat needs a host surface and a selected session; otherwise the session stays a terminal.
  // An agent Chat UI cannot follow (Antigravity, Aider, ...) opens in its TUI under Chat UI too.
  // Chat UI is for agent sessions only (Andrew, Dec 13): a session known to run no agent stays a
  // terminal under Chat UI, wherever it runs (on this computer, in a worktree, in a sandbox).
  /** Sessions whose active terminal is a plain shell (⌘T, no harness, or its agent exited). */
  const [shellSessions, setShellSessions] = createCurrentSignal<ReadonlySet<string>>(new Set())
  /** Sessions this app started a harness in (their agent pane), while that harness has not exited. */
  const [harnessSessions, setHarnessSessions] = createCurrentSignal<ReadonlySet<string>>(new Set())
  const markShellSession = (sessionId: string) => {
    setHarnessSessions((current) => {
      if (!current.has(sessionId)) return current
      const next = new Set(current)
      next.delete(sessionId)
      return next
    })
    setShellSessions((current) =>
      current.has(sessionId) ? current : new Set(current).add(sessionId)
    )
  }
  const markHarnessSession = (sessionId: string) => {
    setShellSessions((current) => {
      if (!current.has(sessionId)) return current
      const next = new Set(current)
      next.delete(sessionId)
      return next
    })
    setHarnessSessions((current) =>
      current.has(sessionId) ? current : new Set(current).add(sessionId)
    )
  }
  // When an agent exits back into its shell (local, worktree, or sandbox), the session is a
  // terminal again until another agent starts, so switching to Chat UI does not open an ended
  // harness notice over a plain shell.
  const seenSessionAgents = new Set<string>()
  createEffect(
    () => {
      const sessionId = selectedSession()
      return sessionId ? { sessionId, agent: runningSessionAgent([sessionId]) } : undefined
    },
    (current) => {
      if (!current) return
      if (current.agent) {
        seenSessionAgents.add(current.sessionId)
        return
      }
      if (seenSessionAgents.delete(current.sessionId)) markShellSession(current.sessionId)
    }
  )
  const sessionSurface = () => {
    const sessionId = selectedSession()
    if (!props.renderSessionChat || !sessionId) return 'terminal'
    const preferences = sessionSurfacePreferences()
    const surface = sessionSurfaceFor(preferences, sessionId)
    if (surface !== 'chat') return surface
    // A Sandbox session showed chat before its sandbox was ready, then "This session's harness has
    // ended" over a plain guest shell (Andrew, Dec 13).
    return agentSessionSurface({
      surface,
      movedToChat: preferences.sessions[sessionId] === 'chat',
      agentId: runningSessionAgent([sessionId])?.id,
      harnessStarted: harnessSessions().has(sessionId),
      shellOnly: shellSessions().has(sessionId),
      sandbox: selectedSessionRecord()?.executionMode === 'sandbox',
    })
  }
  // Chat is a view of the session's agent, shown in the agent's own pane (see `agentLeafId`):
  // the other panes stay beside it, so chat splits, tiles, floats and zooms like a terminal. The
  // agent's terminal stays mounted (hidden) under it, so flipping back is instant and never
  // closes, restarts or resizes the terminal.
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
        get followsAgent() {
          const agent = runningSessionAgent([runtimeSessionId])
          return agent !== undefined && chatUiShowsAgent(agent.id)
        },
        showAgentTerminal: (terminalId?: string) => showAgentTerminal(runtimeSessionId, terminalId),
        openSession: (session) =>
          selectSession(session.projectId, session.runtimeSessionId, {
            session: {
              worktreeId: session.worktreeId,
              repoId: session.repoId,
              generation: session.generation,
            },
          }),
      }
    },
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
  const selectedProjectLabel = createMemo(() => {
    const projectId = selectedProject()
    if (!projectId) return undefined
    return projects().find((project) => project.id === projectId)?.name
  })
  // The sidebar's selected leaf: its project and the branch that leaf has checked out.
  const [selectedBreadcrumb, setSelectedBreadcrumb] = createCurrentSignal<
    Readonly<{ projectId: string; projectName: string; branch?: string }> | undefined
  >(undefined, {
    // The sidebar clears its breadcrumb during teardown, inside its Solid owner.
    ownedWrite: true,
    equals: (previous, next) =>
      previous?.projectId === next?.projectId &&
      previous?.projectName === next?.projectName &&
      previous?.branch === next?.branch,
  })
  // The selected project's sessions: Source Control keeps those on its worktree
  // as the sessions a review of that worktree's diff can go to (#395).
  const reviewSessions = createMemo(
    () => {
      const current = selection()
      const projectId = current.status === 'empty' ? undefined : current.projectId
      const project = projectId ? projects().find((entry) => entry.id === projectId) : undefined
      return (project?.sessions ?? []).map((session) => ({
        id: session.id,
        title: session.title,
        state: session.state,
        ...(session.generation !== undefined ? { generation: session.generation } : {}),
        ...(session.worktreeId ? { worktreeId: session.worktreeId } : {}),
      }))
    },
    {
      equals: (previous, next) =>
        previous.length === next.length &&
        previous.every((entry, index) => {
          const other = next[index]!
          return (
            entry.id === other.id &&
            entry.title === other.title &&
            entry.state === other.state &&
            entry.generation === other.generation &&
            entry.worktreeId === other.worktreeId
          )
        }),
    }
  )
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
  createEffect(selectedCanonicalBinding, (binding) => {
    utilityOwner.selectDevSession(binding)
  })
  // A session switch invalidates any recorded close outcome: the closed
  // pane's hint must describe the runtime the pane now points at, not the
  // previous session's terminal.
  createEffect(selectedSession, () => {
    setTerminalCloseOutcome(undefined)
  })
  const selectionNotice = createSelectionNotices()
  /** The projects this window has shown, so one that goes away reads as removed, not as a bad link. */
  const shownProjects = new Set<string>()
  const requestRemoved = () =>
    requestedProjectRemoved(selection(), requestedProjectId(), shownProjects)
  createEffect(
    () => ({
      // A project removed here is not a link that failed, so nothing is asked for.
      requested: requestRemoved()
        ? {}
        : {
            requestedProjectId: requestedProjectId(),
            requestedSessionId: requestedSessionId(),
          },
      result: selection(),
    }),
    ({ requested, result }) => {
      const notice = selectionNotice(requested, result)
      if (!notice) return
      // Latch the visible notice before the reporting effect below records
      // the corrected selection, so the banner cannot unmount in the same
      // tick it appeared.
      if (!recoveryNotice()) {
        setRecoveryNotice(notice)
        // A toast, not a bar over the panes: the panes keep their place and the whole sentence
        // shows at the toast's width. One per latched recovery.
        notifyInfo(notice, { key: 'dev-selection-recovery' })
      }
      setAnnouncement(notice)
    }
  )

  // The Dev selection family in the shared store is this surface's own record
  // of what it resolved; Dev View is its single writer (sidebar picks,
  // recovery, and this reporting pass for deep-linked requests). The host
  // receives the same report so a URL-owning shell converges the address bar
  // with one guarded navigation, and presentation consumers (resources
  // control, desktop chat hints) keep reading the store.
  createEffect(
    () => {
      const result = selection()
      // The last project was removed: the store and the address stop asking for it.
      if (result.status === 'empty')
        return requestRemoved() ? { projectId: '', sessionId: null } : undefined
      // A project_empty recovery keeps the requested session record — the
      // selection did not move to a live session.
      const sessionId = result.runtimeSessionId || requestedSessionId() || null
      return { projectId: result.projectId, sessionId }
    },
    (resolved) => {
      if (!resolved) return
      const { projectId, sessionId } = resolved
      if (projectId) shownProjects.add(projectId)
      const scope = untrack(activeScope)
      if (projectId && scope && !untrack(fixtureMode))
        rememberDevSelection(scope.workspaceId, {
          projectId,
          ...(sessionId ? { sessionId } : {}),
        })
      // The store is compared as last written, not tracked: this effect is its writer. A fresh
      // snapshot for each test, since a new project clears the session in the same tick.
      const store = workspaceStore.getState()
      if (workspaceStore.snapshot().selectedDevProjectId !== projectId)
        store.setSelectedDevProjectId(projectId || null)
      if (sessionId && workspaceStore.snapshot().selectedRuntimeSessionId !== sessionId)
        store.setSelectedRuntimeSessionId(sessionId)
      props.onSelectionChange?.({ projectId, sessionId })
    }
  )

  const visiblePaneOf = (side: 'left' | 'right') =>
    utilityPreferences().find((item) => item.side === side && item.visible)
  /** The sidebar's Files section: open and showing Files or Source control, kept per device. */
  const filesPane = () => {
    const section = filesSection()
    return section.open
      ? utilityPreferences().find((item) => item.side === 'left' && item.pane === section.pane)
      : undefined
  }
  const panesOfSide = (side: 'left' | 'right') =>
    utilityPreferences()
      .filter((item) => item.side === side)
      .toSorted((first, second) => first.order - second.order)

  const schedulePreferences = (state = layout(), focus = focusMode()) => {
    const expected = selectedCanonicalBinding()
    utilityOwner.updateLayoutPreferences(
      {
        center: state.center,
        focusMode: focus,
        focusTargetId: state.focusedLeafId,
      },
      expected ?? null
    )
  }
  // Terminals a pane found exited. Their panes show "This terminal has ended." and count as empty.
  const [endedTerminals, setEndedTerminals] = createCurrentSignal<ReadonlySet<string>>(new Set())
  const noteTerminalEnded = (terminalId: string) => {
    if (!endedTerminals().has(terminalId))
      setEndedTerminals(new Set([...endedTerminals(), terminalId]))
  }
  // The terminal each session's agent moved into from chat (Continue in CLI): its pane is the agent's.
  const [agentTerminals, setAgentTerminals] = createCurrentSignal<ReadonlyMap<string, string>>(
    new Map()
  )
  // Agents started in other panes of a session beside its own agent (the launch menu's pick for a
  // new pane): each one's terminal, with its session. Such a pane shows Chat UI over its own agent.
  const [paneAgents, setPaneAgents] = createCurrentSignal<ReadonlyMap<string, string>>(new Map())
  const notePaneAgent = (runtimeSessionId: string, terminalId: string) =>
    setPaneAgents(new Map(paneAgents()).set(terminalId, runtimeSessionId))
  // Each such pane's own move off Agent view (its header's switch, Show Agent TUI), by terminal.
  const [paneSurfaces, setPaneSurfaces] = createCurrentSignal<ReadonlyMap<string, SessionSurface>>(
    new Map()
  )
  // Changing Agent view brings every pane back to it, as it does every session
  // (`withDefaultSessionSurface`): a pane's own earlier move does not outlive the new setting.
  let agentViewSeen: SessionSurface | undefined
  createEffect(
    () => sessionSurfacePreferences().defaultSurface,
    (surface) => {
      const previous = agentViewSeen
      agentViewSeen = surface
      if (previous !== undefined && previous !== surface && paneSurfaces().size > 0)
        setPaneSurfaces(new Map())
    }
  )
  // A restored layout keeps its saved pane ids; new ids are numbered above them.
  nextPaneId = Math.max(nextPaneId, highestPaneIdNumber(layout()))
  // Float Pane and Zoom Pane are views of the layout, not edits to it: the floating pane stays in
  // the saved tree (a reload docks it again) and a zoomed pane only covers its neighbours. Kept
  // per session: pane ids repeat between sessions, so one session's zoom showed in the next.
  const [paneViews, setPaneViews] = createCurrentSignal<ReadonlyMap<string, PaneView>>(new Map())
  const paneView = (): PaneView => paneViews().get(layoutSessionId() ?? '') ?? EMPTY_PANE_VIEW
  const setPaneView = (view: PaneView) => {
    if (view !== paneView()) setPaneViews(new Map(paneViews()).set(layoutSessionId() ?? '', view))
  }
  const setFloatingLeafId = (floatingLeafId: string | undefined) =>
    setPaneView({ ...paneView(), floatingLeafId })
  const setZoomedLeafId = (zoomedLeafId: string | undefined) =>
    setPaneView({ ...paneView(), zoomedLeafId })
  const updateLayout = (update: (state: DevLayoutState) => DevLayoutState) => {
    const before = layout()
    const next = update(before)
    setLayout(next)
    setLayoutSessionId(
      layoutOwnerAfterEdit({
        owner: layoutSessionId(),
        selected: selectedSession() || undefined,
        selectedLayoutLoading: utilityOwner.layoutLoadState() === 'loading',
      })
    )
    setPaneView(paneViewAfterEdit(paneView(), next))
    endTerminalsLeftBehind(before, next)
    schedulePreferences(next)
    return next
  }

  /** A command to run in a terminal as it opens: the agent picked for a new tab. */
  const [initialCommands, setInitialCommands] = createCurrentSignal<ReadonlyMap<string, string>>(
    new Map()
  )
  /**
   * Each terminal pane's working directory relative to its worktree root, as its shell last
   * reported it. The Files tree follows the focused terminal's, so a `cd` reveals that folder.
   */
  const [terminalFolders, setTerminalFolders] = createCurrentSignal<PaneFolders>(new Map())
  const focusedTerminalFolder = () =>
    paneFolder(terminalFolders(), layoutSessionId(), layout().focusedLeafId)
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
  const centerSize = () => ({ width: centerWidth(), height: centerPanes?.clientHeight ?? 0 })
  /**
   * Shows a terminal that has just opened: in the pane it was started for, or split off the pane
   * that was focused when it was asked for. Opening takes a moment, and the person can be typing
   * in another pane by then: that pane is not split, and keeps the keyboard.
   */
  const placeTerminal = (
    leaf: PaneLeaf,
    where: Readonly<{
      placeholderId?: string | undefined
      askedFrom: string
      direction?: 'row' | 'column' | undefined
    }>
  ) => {
    const splitId = `dev-split-${nextPaneId}`
    updateLayout((state) =>
      where.placeholderId
        ? replacePane(state, where.placeholderId, leaf)
        : splitPaneFrom(state, { ...where, leaf, splitId, centerWidth: centerWidth() })
    )
  }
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
    if (!scope || !runtimeSessionId || !worktreeId) {
      reportTerminalFailure(
        !scope
          ? 'The runtime is not ready, so no terminal can open yet.'
          : !runtimeSessionId
            ? 'Select a session to open a terminal in.'
            : 'This session has no folder to open a terminal in.'
      )
      return
    }
    const askedFrom = layout().focusedLeafId
    const hasRoom = () =>
      placeholderId
        ? listLeaves(layout().center).some((leaf) => leaf.id === placeholderId)
        : !splitPaneDisabled(countLeaves(layout().center), selectedProject())
    if (!hasRoom()) {
      if (!placeholderId) reportTerminalFailure('Close a pane to open another terminal.')
      return
    }
    if (newTerminalWith.running()) {
      setAnnouncement('A terminal is already starting.')
      return
    }
    // The session's context decides where its terminals run; a context that cannot run one says
    // so rather than opening a shell anywhere else.
    const refused = await sessionToolRefusal('terminal')
    if (refused) {
      reportTerminalFailure(refused)
      return
    }
    await newTerminalWith.run(async () => {
      const opened = await openTerminalLazily({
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
          const leaf: PaneLeaf = {
            kind: 'leaf',
            id: `dev-terminal-${++nextPaneId}`,
            pane: 'terminal',
            resourceId: terminal.id,
          }
          placeTerminal(leaf, { placeholderId, askedFrom, direction })
        },
      })
      if (opened.ok) setAnnouncement(opened.message)
      else reportTerminalFailure(opened.message)
    })
  }
  // A sandbox that comes back after it stopped has lost its guest tmux sessions, so the panes
  // still showing their old terminals read "Disconnected" for good (#336 Q21): each terminal pane
  // launches its pane again (`sbx exec -it ... tmux new-session -A`), one after another.
  const sandboxCameBack = createSandboxRestartWatch()
  createEffect(sessionExecution, (context) => {
    if (!sandboxCameBack(context)) return
    const sessionId = context!.sessionId
    markShellSession(sessionId)
    const leafIds = listLeaves(untrack(layout).center)
      .filter((leaf) => leaf.pane === 'terminal')
      .map((leaf) => leaf.id)
    void (async () => {
      for (const leafId of leafIds) {
        if (selectedSession() !== sessionId) return
        if (!listLeaves(untrack(layout).center).some((leaf) => leaf.id === leafId)) continue
        await startTerminal('device-default', leafId)
      }
    })()
  })
  const openNewTerminal = () => {
    const placeholder = listLeaves(layout().center).find(isTerminalPlaceholderLeaf)
    if (!placeholder) return
    updateLayout((state) => focusPane(state, placeholder.id))
    void startTerminal('device-default', placeholder.id)
  }
  /**
   * A session the sidebar just created opens its first terminal at once, running the person's
   * default CLI harness, instead of stopping on "No terminal" with a button to press. Without a
   * host launcher, or when the harness cannot start, the device's default shell opens instead.
   */
  const [firstTerminalFor, setFirstTerminalFor] = createCurrentSignal<string>()
  /**
   * New sessions the person left before their first terminal opened: it opens when they come back.
   * Without this the session stayed on "No terminal open".
   */
  const firstTerminalOwed = new Set<string>()
  createEffect(selectedSession, (sessionId) => {
    if (firstTerminalOwed.delete(sessionId)) setFirstTerminalFor(sessionId)
  })
  /** When ⌘⌥T asked for a shell tab: that many sessions created next open a shell, not the harness. */
  let shellTabsRequestedAt: number[] = []
  /** Sessions ⌘T created, whose first terminal is the device's default shell. */
  const shellFirstSessions = new Set<string>()
  // While the first terminal is on its way (the session is listed, the grant arrives, the harness
  // starts), the pane says so instead of offering "New terminal": a click there started a plain
  // shell, and the harness launch then saw a terminal and stood down. A start that never gets
  // going gives the button back.
  const firstTerminalStarting = (runtimeSessionId: string) =>
    firstTerminalFor() === runtimeSessionId || newTerminalPending()
  // The launch's reads are warmed as the scope arrives and again as a session start begins, so
  // the first terminal's harness launch is the runtime call alone.
  createEffect(
    () => ({
      scope: activeScope(),
      starting: pendingStarts.starting().size > 0,
      fixture: fixtureMode(),
    }),
    ({ scope, starting, fixture }) => {
      if (scope && !fixture) untrack(() => props.prepareHarnessTerminal?.(scope))
      void starting
    }
  )
  createEffect(firstTerminalFor, (pending) => {
    if (!pending) return
    const timer = setTimeout(() => {
      if (firstTerminalFor() !== pending) return
      if (selectedSession() !== pending) firstTerminalOwed.add(pending)
      setFirstTerminalFor(undefined)
    }, FIRST_TERMINAL_WAIT_MS)
    return () => clearTimeout(timer)
  })
  /** Harness terminals just launched whose pane has not shown yet (it covers the shell's start). */
  const launchingHarness = new Set<string>()
  const launchingHarnessSeen = (terminalId: string) => {
    launchingHarness.delete(terminalId)
  }
  /**
   * Starts the default harness in a new terminal: in the pane `leafId` names, or beside the
   * focused pane when there is none to fill. With `agent`, that harness instead, alongside the
   * session's running agent (the launch menu's pick for a new pane): the host binds it to its own
   * terminal and conversation so Chat UI can follow it there. A launch that fails types the
   * agent's command into a shell instead. Answers whether the harness launch settled it, so no
   * shell is still owed.
   */
  const openFirstTerminal = async (
    target: DevSessionChatTarget,
    leafId?: string,
    agent?: Readonly<{ harness: string; command: string }>
  ): Promise<boolean> => {
    const launch = props.launchHarnessTerminal
    const askedFrom = layout().focusedLeafId
    const hasRoom = () =>
      leafId
        ? listLeaves(layout().center).some((leaf) => leaf.id === leafId)
        : !splitPaneDisabled(countLeaves(layout().center), selectedProject())
    if (!hasRoom()) {
      if (!leafId) setAnnouncement('Close a pane to open another terminal.')
      return false
    }
    const stillHere = () => selectedSession() === target.runtimeSessionId && hasRoom()
    const ownPane = leafId !== undefined && leafId === agentLeafId()
    const showHarnessTerminal = (terminalId: string) => {
      // The launch can answer with the run already going; its pane is focused, not doubled. A
      // pane with no resourceId shows the session's primary terminal, which the launch may reuse.
      const primaryTerminalId = selectedSessionRecord()?.terminalId
      const shown = listLeaves(layout().center).find(
        (entry) =>
          entry.pane === 'terminal' && (entry.resourceId ?? primaryTerminalId) === terminalId
      )
      if (shown) {
        updateLayout((state) => focusPane(state, shown.id))
        focusPaneElement(shown.id, { typing: true })
        setAnnouncement('The default harness is already running')
        return
      }
      placeAgentTerminal({
        runtimeSessionId: target.runtimeSessionId,
        terminalId,
        leafId,
        askedFrom,
        ...(agent ? { harness: agent.harness, own: ownPane } : {}),
      })
      setAnnouncement('Default harness started in a new terminal')
    }
    if (harnessLaunchInFlight.has(target.runtimeSessionId)) {
      setAnnouncement('The default harness is still starting.')
      return true
    }
    if (await sessionToolRefusal('harness_tui')) {
      // A context that runs terminals but not harnesses opens a shell; one that runs neither says
      // so through the terminal's own refusal.
      if (!agent) markShellSession(target.runtimeSessionId)
      await startTerminal('device-default', leafId, undefined, agent?.command)
      return false
    }
    let fallback = launch === undefined
    let settled = false
    if (launch)
      await newTerminalWith.run(async () => {
        const outcome = await launchWithin(
          (signal) =>
            launch(target, {
              signal,
              ...(agent ? { harness: agent.harness, alongside: true as const } : {}),
            }),
          HARNESS_LAUNCH_WAIT_MS
        ).catch((error: unknown) => ({ kind: 'settled' as const, value: launchFailure(error) }))
        if (outcome.kind === 'dispatched') {
          // Already sent: no shell in its place and no second launch. Its answer, when it
          // comes, is shown here rather than dropped.
          settled = true
          harnessLaunchInFlight.add(target.runtimeSessionId)
          setLaunchesInFlight(new Set(harnessLaunchInFlight))
          setAnnouncement('The default harness is still starting.')
          void outcome.late.catch(launchFailure).then((late) => {
            harnessLaunchInFlight.delete(target.runtimeSessionId)
            setLaunchesInFlight(new Set(harnessLaunchInFlight))
            if (!late.ok)
              reportTerminalFailure(`The default harness did not start (${late.message}).`)
            else if (stillHere()) showHarnessTerminal(late.terminalId)
            else if (selectedSession() === target.runtimeSessionId)
              setAnnouncement('The default harness started. Close a pane to show its terminal.')
          })
          return
        }
        const result = outcome.value
        settled = result.ok || result.folderRefused === true
        if (!result.ok) {
          if (result.noHarness) {
            // A shell still opens; the terminal menu's Install rows are the way to add a harness.
            setAnnouncement('No harness is installed. Opening a shell.')
            notifyInfo('No harness is installed. Opening a shell.', {
              key: 'dev-new-terminal',
              description: 'Install one from the terminal menu.',
            })
          } else if (result.unstarted) {
            const { name, signedOut } = result.unstarted
            const text = signedOut
              ? `${name} isn’t signed in. Opening a shell.`
              : `${name} can’t be started for you. Opening a shell.`
            setAnnouncement(text)
            notifyInfo(text, {
              key: 'dev-new-terminal',
              description: `Start it from the terminal menu${signedOut ? ' to sign in' : ''}.`,
            })
          } else if (result.folderRefused) {
            // A shell would be refused for the same folder: say why once, and open nothing.
            reportTerminalFailure(`The session could not start: ${result.message}.`)
            return
          } else if (agent && result.notLaunchable) {
            // The menu lists every installed agent; one the host does not start runs as typed.
            setAnnouncement('Opening a shell.')
          } else
            reportTerminalFailure(
              `The default harness did not start (${result.message}); opening a shell.`
            )
          fallback = stillHere()
          return
        }
        if (stillHere()) showHarnessTerminal(result.terminalId)
      })
    if (fallback) {
      if (!agent) markShellSession(target.runtimeSessionId)
      await startTerminal('device-default', leafId, undefined, agent?.command)
    }
    return settled
  }
  createEffect(
    () => {
      const runtimeSessionId = firstTerminalFor()
      if (!runtimeSessionId || selectedSession() !== runtimeSessionId) return undefined
      const record = selectedSessionRecord()
      const scope = activeScope()
      const projectId = selectedProject()
      // Wait for the new session to be listed with its worktree and for the terminal grant, and
      // for its saved layout: until that is read the panes on screen are the last session's.
      if (!record || !scope || !projectId || !selectedSessionWorktreeId() || !canManageTerminal())
        return undefined
      if (utilityOwner.layoutLoadState() === 'loading') return undefined
      // One terminal starts at a time: another session's, just created too, goes first.
      if (newTerminalPending()) return undefined
      const leafId =
        firstUnboundTerminalLeafId() ??
        listLeaves(layout().center).find(isTerminalPlaceholderLeaf)?.id
      if (!leafId) return undefined
      return { runtimeSessionId, scope, projectId, leafId, hasTerminal: Boolean(record.terminalId) }
    },
    (ready) => {
      if (!ready) return
      setFirstTerminalFor(undefined)
      const shellFirst = shellFirstSessions.delete(ready.runtimeSessionId)
      if (ready.hasTerminal) return
      const { scope, projectId, runtimeSessionId, leafId } = ready
      const oweIfLeft = () => {
        if (selectedSession() === runtimeSessionId) return
        firstTerminalOwed.add(runtimeSessionId)
        if (shellFirst) shellFirstSessions.add(runtimeSessionId)
      }
      if (shellFirst) {
        markShellSession(runtimeSessionId)
        void untrack(() => startTerminal('device-default', leafId)).then(oweIfLeft)
        return
      }
      // On Chat UI too: chat is a view of the harness's own TUI, which starts here under it, so
      // Agent view flips between the two on the same live session.
      // The launch reads the layout and selection as it starts, like a click would.
      // A locked review's guest has the one agent its lock was qualified with (adea#452).
      const locked = untrack(selectedSessionRecord)?.access === 'locked_read_only'
      void untrack(() =>
        openFirstTerminal(
          { scope, projectId, runtimeSessionId },
          leafId,
          locked ? LOCKED_REVIEW_AGENT : undefined
        )
      ).then((settled) => {
        if (!settled && !locked) oweIfLeft()
      })
    }
  )
  /**
   * A harness started into a terminal (New session, ⌘N or ⌘⌥T) is bound to its run, not recorded as the
   * session's primary terminal: a pane learnt it only from the launch's reply. A session whose
   * pane says "No terminal open" while its run is live shows that run's terminal there instead.
   * Not while a first terminal is on its way (its own reply fills the pane), and not after the
   * person closed the pane (a kept terminal stays closed until they reopen it).
   */
  createEffect(
    () => {
      const runtimeSessionId = selectedSession()
      const record = selectedSessionRecord()
      const scope = activeScope()
      if (!runtimeSessionId || !record || !scope || fixtureMode() || !selectedSessionWorktreeId())
        return undefined
      if (firstTerminalStarting(runtimeSessionId) || terminalCloseOutcome() !== undefined)
        return undefined
      return runTerminalLookupKey({
        runtimeSessionId,
        record,
        leaves: listLeaves(layout().center),
        layoutLoading: utilityOwner.layoutLoadState() === 'loading',
      })
    },
    (wanted) => {
      if (!wanted) return
      const runtimeSessionId = untrack(selectedSession)
      const scope = untrack(activeScope)
      if (!scope) return
      let current = true
      void loadSessionRunTerminal()
        .then(async ({ readSessionRunTerminal, paneToShowRunTerminal }) => {
          const terminalId = await readSessionRunTerminal({
            execute: (command) => props.runtime.execute(command),
            scope,
            runtimeSessionId,
          })
          if (!current || !terminalId || selectedSession() !== runtimeSessionId) return
          if (utilityOwner.layoutLoadState() === 'loading') return
          const leafId = paneToShowRunTerminal({
            leaves: listLeaves(layout().center),
            terminalId,
            primaryTerminalId: selectedSessionRecord()?.terminalId,
          })
          if (!leafId) return
          updateLayout((state) =>
            replacePane(state, leafId, {
              kind: 'leaf',
              id: `dev-terminal-${++nextPaneId}`,
              pane: 'terminal',
              resourceId: terminalId,
            })
          )
          setAnnouncement('Showing the terminal this session runs in')
        })
        .catch(() => undefined)
      return () => {
        current = false
      }
    }
  )
  /**
   * Agents started beside the session's own in other panes (`paneAgents`) are known from their
   * launch's reply, which an app restart forgets: those panes then showed their TUI whatever Agent
   * view said, with no Chat UI to switch to. The host's records of the session's live runs name
   * them again when a session is shown.
   */
  createEffect(
    () => {
      const runtimeSessionId = selectedSession()
      const scope = activeScope()
      if (!props.renderSessionChat || !runtimeSessionId || !scope || fixtureMode()) return undefined
      return { runtimeSessionId, scope }
    },
    (wanted) => {
      if (!wanted) return
      let current = true
      void loadSessionRunTerminal()
        .then(({ readSessionAlongsideTerminals }) =>
          readSessionAlongsideTerminals({
            execute: (command) => props.runtime.execute(command),
            scope: wanted.scope,
            runtimeSessionId: wanted.runtimeSessionId,
          })
        )
        .then((terminalIds) => {
          if (!current) return
          const known = paneAgents()
          const missing = terminalIds.filter(
            (terminalId) => known.get(terminalId) !== wanted.runtimeSessionId
          )
          if (missing.length === 0) return
          const next = new Map(known)
          for (const terminalId of missing) next.set(terminalId, wanted.runtimeSessionId)
          setPaneAgents(next)
        })
        .catch(() => undefined)
      return () => {
        current = false
      }
    }
  )
  /**
   * The test fixture renders its own terminal in every terminal leaf (see `renderTerminalLeaf`), so
   * under it no terminal pane is empty: each keeps its header and pane actions, and Split Right
   * splits it instead of filling it.
   */
  const fixtureFillsTerminals = () =>
    Boolean(import.meta.env.DEV && FixtureTerminalPane && fixtureMode())
  /**
   * The terminal pane with nothing running in it, when there is one: a new terminal fills it. That
   * is the placeholder, an unbound pane with no primary terminal, or a pane whose terminal has
   * exited (the focused one first), so a fresh terminal or harness replaces the dead pane instead
   * of opening beside it.
   */
  const emptyTerminalLeafId = () => {
    if (fixtureFillsTerminals()) return undefined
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
  /** The pane a terminal the person asks for fills, focused now: the new terminal takes its keys. */
  const paneToFill = () => {
    const leafId = emptyTerminalLeafId()
    if (leafId) updateLayout((state) => focusPane(state, leafId))
    return leafId
  }
  /**
   * ⌘T: a terminal with the default shell. Chat covers the panes, so the session is shown as
   * terminals first. Returns false when nothing can open.
   */
  const terminalFromShortcut = (): boolean => {
    const sessionId = selectedSession()
    if (!sessionId || fixtureMode()) return false
    if (!canManageTerminal()) {
      setAnnouncement('Opening a terminal is not available in this session.')
      return false
    }
    return true
  }
  const newTerminalFromShortcut = (direction?: 'row' | 'column', initialCommand?: string) => {
    if (!terminalFromShortcut()) return
    const leafId = paneToFill()
    void startTerminal('device-default', leafId, leafId ? undefined : direction, initialCommand)
  }
  /**
   * Puts a terminal the host started an agent in on screen: in `leafId`'s place, or split beside
   * the focused pane. With `harness` (a named agent), `own` says the pane is the session's agent
   * pane; any other pane follows its agent in Chat UI when Chat UI can show that agent.
   */
  const placeAgentTerminal = (
    started: Readonly<{
      runtimeSessionId: string
      terminalId: string
      leafId?: string
      /** The pane that was focused when it was asked for. */
      askedFrom: string
      harness?: string
      own?: boolean
    }>
  ) => {
    const { runtimeSessionId, terminalId, leafId, harness } = started
    // Its pane stays blank until the harness starts drawing, not the shell's prompt before it.
    launchingHarness.add(terminalId)
    const marks = agentTerminalMarks({ harness, own: started.own === true })
    if (marks.agentPane)
      setAgentTerminals(new Map([...agentTerminals(), [runtimeSessionId, terminalId]]))
    if (marks.harnessSession) markHarnessSession(runtimeSessionId)
    if (marks.paneAgent) notePaneAgent(runtimeSessionId, terminalId)
    const leaf: PaneLeaf = {
      kind: 'leaf',
      id: `dev-terminal-${++nextPaneId}`,
      pane: 'terminal',
      resourceId: terminalId,
    }
    placeTerminal(leaf, { placeholderId: leafId, askedFrom: started.askedFrom })
  }
  /**
   * The ended agent a pane's launch menu offers to start again, read as the menu opens: the last
   * run in that terminal, or in the session's agent pane the session's last own run. Starting it
   * reopens its conversation in a new terminal, in this pane's place at an idle prompt.
   */
  const readEndedPaneAgent = async (
    leafId: string,
    runtimeSessionId: string,
    terminalId: string | undefined
  ): Promise<EndedPaneAgent | undefined> => {
    const scope = activeScope()
    if (!scope || fixtureMode() || !canManageTerminal()) return undefined
    const { readEndedAgent } = await loadSessionRunTerminal()
    const ended = await readEndedAgent({
      execute: (command) => props.runtime.execute(command),
      scope,
      runtimeSessionId,
      terminalId: terminalId ?? selectedSessionRecord()?.terminalId,
      agentPane: leafId === agentLeafId(),
    })
    if (!ended) return undefined
    const start = async (here: boolean) => {
      const own = ended.run.alongside !== true
      const target = here ? leafId : paneToFill()
      const askedFrom = layout().focusedLeafId
      const hasRoom = () =>
        target
          ? listLeaves(layout().center).some((leaf) => leaf.id === target)
          : !splitPaneDisabled(countLeaves(layout().center), selectedProject())
      if (!hasRoom()) {
        setAnnouncement('Close a pane to open another terminal.')
        return
      }
      const { reopenRun } = await import('./agents/reopen-run')
      const reopened = await reopenRun(props.runtime, scope, ended.run, {
        freshFallback: true,
        alongside: true,
      })
      if (!reopened.ok) {
        reportTerminalFailure(`${ended.agent.name} did not start: ${reopened.message}`)
        return
      }
      if (selectedSession() !== runtimeSessionId || !hasRoom()) {
        setAnnouncement(`${ended.agent.name} started. Close a pane to show its terminal.`)
        return
      }
      placeAgentTerminal({
        runtimeSessionId,
        terminalId: reopened.value.terminalId,
        leafId: target,
        askedFrom,
        harness: ended.agent.id,
        own,
      })
      setAnnouncement(`${ended.agent.name} started`)
    }
    return {
      agent: ended.agent,
      start: (here) =>
        void newTerminalWith.run(async () => {
          await start(here)
        }),
    }
  }
  /**
   * The launch menu's agent for a new pane. It starts through the host, bound to its new terminal
   * as a run of its own, so its conversation can be reopened and Chat UI can follow it where Chat
   * UI shows that agent. Without a harness launch its command is typed into a new shell.
   */
  const newAgentTerminal = (command: string, harness?: string) => {
    const scope = activeScope()
    const projectId = selectedProject()
    const runtimeSessionId = selectedSession()
    if (
      harness === undefined ||
      !props.launchHarnessTerminal ||
      !scope ||
      !projectId ||
      !runtimeSessionId
    ) {
      newTerminalFromShortcut(undefined, command)
      return
    }
    if (!terminalFromShortcut()) return
    void openFirstTerminal({ scope, projectId, runtimeSessionId }, paneToFill(), {
      harness,
      command,
    })
  }
  /**
   * The launch menu's agent picked at a pane's idle shell. Typed into that shell it ran with no
   * run, so its conversation could not be reopened and no Chat UI could follow it. It starts
   * through the host instead, as the menu's pick for a new pane does, in this pane's place (a
   * split's idle shell ends with it). In the session's agent pane it is the session's own agent.
   * True when it was taken; otherwise the shell types it.
   */
  const launchAgentInPane = (
    leafId: string,
    command: string,
    harness: string | undefined
  ): boolean => {
    const scope = activeScope()
    const projectId = selectedProject()
    const runtimeSessionId = selectedSession()
    if (
      harness === undefined ||
      !props.launchHarnessTerminal ||
      !scope ||
      !projectId ||
      !runtimeSessionId ||
      fixtureMode() ||
      !canManageTerminal() ||
      // A Sandbox session's menu types the harness into the guest's shell, which runs its install.
      sandboxGuestFor(runtimeSessionId)
    )
      return false
    if (!listLeaves(layout().center).some((leaf) => leaf.id === leafId)) return false
    void openFirstTerminal({ scope, projectId, runtimeSessionId }, leafId, { harness, command })
    return true
  }
  /**
   * The center shows its "no terminal" state: one terminal pane with nothing in it. Its pane
   * header ("Terminal" and a close button) has nothing to name or close, so it is hidden.
   */
  const centerShowsNoTerminal = () => {
    const leaves = listLeaves(layout().center)
    const only = leaves.length === 1 ? leaves[0] : undefined
    if (!only || only.pane !== 'terminal' || sessionSurface() === 'chat') return false
    if (fixtureFillsTerminals()) return false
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
  const openFileInEditorLeaf = (request: FilesOpenRequest & { guestSessionId?: string }) => {
    const { pin, line, column, side, ...file } = request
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
      if (moveFocus) focusPaneElement(target, { typing: 'file' })
      return
    }
    if (countLeaves(layout().center) >= MAX_LAYOUT_LEAVES) {
      notifyInfo('Close a pane to open a file.', { key: 'dev-editor-no-room' })
      return
    }
    const suffix = ++nextPaneId
    const leafId = `dev-editor-${suffix}`
    setEditorPanes((state) =>
      focusEditorPane(
        updateEditorPane(state, leafId, (tabs) => openEditorTab(tabs, file, tabOptions)),
        leafId
      )
    )
    // To the side splits the editor it came from; the first editor takes the slot that gives it
    // the biggest, most even pane (see chooseSplitPlacement). Either way the split runs along the
    // target's longer side.
    updateLayout((state) => {
      const placement = chooseSplitPlacement(
        state.center,
        centerSize(),
        target === undefined ? undefined : [target]
      )
      return splitPane(state, placement?.targetLeafId ?? target ?? state.focusedLeafId, {
        direction: placement?.direction ?? 'row',
        placement: 'after',
        leaf: { kind: 'leaf', id: leafId, pane: 'editor' },
        splitId: `dev-split-${suffix}`,
      })
    })
    if (moveFocus) focusPaneElement(leafId, { typing: 'file' })
  }
  // The editor pane the person moves into takes the next plain open; closed panes drop their tabs.
  createEffect(
    () => {
      const state = layout()
      const editorLeafIds = listLeaves(state.center)
        .filter((leaf) => leaf.pane === 'editor')
        .map((leaf) => leaf.id)
      return { focusedId: state.focusedLeafId, editorLeafIds }
    },
    ({ focusedId, editorLeafIds }) => {
      setEditorPanes((state) => {
        const live = pruneEditorPanes(state, editorLeafIds)
        return editorLeafIds.includes(focusedId) ? focusEditorPane(live, focusedId) : live
      })
    }
  )
  onCleanup(() => keepEditorPanes(layoutSessionId(), editorPanes()))
  onCleanup(restoreUnsavedText(() => ({ sessionId: layoutSessionId(), panes: editorPanes() })))
  /** The Files tree renamed a file or folder: its tabs, with their unsaved text, go to the new name. */
  const renameEditorFiles = (rename: EditorFileRename) => {
    const scope = props.runtime.preferenceScope?.()
    const tabs = Object.values(editorPanes().panes).flatMap((pane) => pane.tabs)
    renameEditorDrafts(rename, {
      sessionId: layoutSessionId(),
      documentKeys: tabs.map((tab) => editorDocumentKey(scope, tab.file)),
    })
    for (const [leafId, closed] of closedEditorTabs)
      closedEditorTabs.set(leafId, renameEditorTabs(closed, rename))
    setEditorPanes((state) => renameEditorPanes(state, rename))
  }
  /** The open editor file's path, when it belongs to the given worktree —
   *  the Files tree marks that row with the shared selected affordance. */
  const openEditorPathFor = (worktreeId: string | undefined): string | undefined => {
    const file = activeEditorFile()
    return file !== undefined && file.worktreeId === worktreeId ? file.relativePath : undefined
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

  /**
   * Gives every terminal still running in the session a pane, as far as the panes go: a layout that
   * could not be read names none of them.
   */
  const showRunningTerminals = async (scope: Scope, runtimeSessionId: string) => {
    const { readSessionLiveTerminals } = await loadSessionRunTerminal()
    const terminalIds = await readSessionLiveTerminals({
      execute: (command) => props.runtime.execute(command),
      scope,
      runtimeSessionId,
    })
    if (selectedSession() !== runtimeSessionId || layoutSessionId() !== runtimeSessionId) return
    updateLayout((state) => {
      const primaryTerminalId = selectedSessionRecord()?.terminalId
      let next = state
      for (const terminalId of terminalIds) {
        const leaves = listLeaves(next.center)
        const shown = leaves.some(
          (leaf) =>
            leaf.pane === 'terminal' && (leaf.resourceId ?? primaryTerminalId) === terminalId
        )
        if (shown) continue
        const leaf: PaneLeaf = {
          kind: 'leaf',
          id: `dev-terminal-${++nextPaneId}`,
          pane: 'terminal',
          resourceId: terminalId,
        }
        const empty = leaves.find(
          (candidate) =>
            isTerminalPlaceholderLeaf(candidate) ||
            (candidate.pane === 'terminal' && !candidate.resourceId && !primaryTerminalId)
        )
        if (empty) next = replacePane(next, empty.id, leaf)
        else if (!splitPaneDisabled(leaves.length, selectedProject()))
          next = splitPaneFrom(next, {
            leaf,
            askedFrom: next.focusedLeafId,
            splitId: `dev-split-${nextPaneId}`,
            centerWidth: centerWidth(),
          })
      }
      return next
    })
  }

  let restoredPreferenceRevision = 0
  createEffect(
    () => {
      const revision = utilityOwner.layoutLoadRevision()
      if (revision === 0) return undefined
      const saved = utilityOwner.preferences()
      if (!saved) return undefined
      const scope = activeScope()
      if (
        !scope ||
        !sameRuntimeScope(saved.scope, scope) ||
        saved.projectId !== selectedProject() ||
        saved.runtimeSessionId !== selectedSession()
      )
        return undefined
      return { revision, saved, scope, loadState: utilityOwner.layoutLoadState() }
    },
    (restore) => {
      if (!restore || restore.revision === restoredPreferenceRevision) return
      const { revision, saved, scope, loadState } = restore
      restoredPreferenceRevision = revision
      if (loadState === 'corrupt' || loadState === 'unsupported') {
        const notice =
          'The saved pane layout of this session could not be read, so its terminals are shown again.'
        notifyInfo(notice, { key: 'dev-layout-unreadable' })
        setAnnouncement(notice)
        if (scope) void showRunningTerminals(scope, saved.runtimeSessionId)
      }
      const restored = normalizeLayout(createLayoutState<PaneLeaf>(saved.center))
      nextPaneId = Math.max(nextPaneId, highestPaneIdNumber(restored))
      // The files open in the session leaving the screen wait for it to come back.
      const shownSessionId = layoutSessionId()
      const focusedLeafId = saved.focusTargetId ?? restored.focusedLeafId
      if (shownSessionId !== saved.runtimeSessionId) {
        keepEditorPanes(shownSessionId, editorPanes())
        setEditorPanes(keptEditorPanes(saved.runtimeSessionId))
        // Its panes can come back as they were left, which takes no focus: the keys go to them, as
        // they do to a terminal that opens. Someone typing in a field outside the panes stays there.
        const active = document.activeElement
        if (active?.closest('[data-pane-id]') || !isEditableTarget(active))
          focusPaneElement(focusedLeafId, { typing: true })
      }
      setLayout({ ...restored, focusedLeafId })
      setLayoutSessionId(saved.runtimeSessionId || undefined)
      workspaceStore.getState().setDevFocusMode(saved.focusMode)
    }
  )

  // The session tabs show each session's terminal panes, the focused one first.
  createEffect(
    () => {
      const sessionId = layoutSessionId()
      if (!sessionId || sessionId !== selectedSession()) return undefined
      const state = layout()
      const folders = terminalFolders()
      const unbound = firstUnboundTerminalLeafId()
      const primary = selectedSessionRecord()?.terminalId
      const panes = listLeaves(state.center).flatMap((leaf): SessionPane[] => {
        if (leaf.pane !== 'terminal' || isTerminalPlaceholderLeaf(leaf)) return []
        const terminalId = leaf.resourceId ?? (leaf.id === unbound ? primary : undefined)
        const folder = paneFolder(folders, sessionId, leaf.id)
        return [
          {
            leafId: leaf.id,
            ...(terminalId !== undefined ? { terminalId } : {}),
            ...(leaf.title !== undefined ? { title: leaf.title } : {}),
            ...(folder !== undefined ? { folder } : {}),
          },
        ]
      })
      return { sessionId, panes, focused: state.focusedLeafId }
    },
    (report) => {
      if (report) reportSessionPanes(report.sessionId, report.panes, report.focused)
    }
  )

  // Focus mode hides the sidebar but leaves the shared open state as it was, so the frame's
  // sidebar toggle (and its chord) flipped a value nothing showed: the sidebar never opened. A
  // toggle while focus mode hides it leaves focus mode and shows the sidebar.
  createEffect(
    () => compactSidebarOpen(),
    () => {
      if (!untrack(focusMode)) return
      workspaceStore.getState().setDevFocusMode(false)
      workspaceStore.getState().setMobileSidebarOpen(true)
      schedulePreferences(undefined, false)
      setAnnouncement('Focus mode disabled')
    },
    { defer: true }
  )

  onSettled(() => {
    const controller = createDevKeyboardController({
      target: window,
      actions: {
        toggleFocusMode: () => {
          const next = !focusMode()
          workspaceStore.getState().setDevFocusMode(next)
          // Persist the value this gesture chose. The store write lands on the
          // next flush, so reading focusMode() here would save the previous one.
          schedulePreferences(undefined, next)
          setAnnouncement(next ? 'Focus mode enabled' : 'Focus mode disabled')
        },
        moveFocusedPane: ({ step, direction, arrow }) => {
          if (chatShown() || zoomedLeaf()) return
          void directionalLayout().then(({ swapInDirection }) => {
            if (chatShown() || zoomedLeaf()) return
            const state = layout()
            if (arrow) {
              const swapped = swapInDirection(state, state.focusedLeafId, arrow)
              if (swapped !== state) {
                updateLayout(() => swapped)
                focusPaneElement(state.focusedLeafId, { typing: true })
                setAnnouncement('Pane moved')
                return
              }
            }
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
            focusPaneElement(state.focusedLeafId, { typing: true })
            setAnnouncement('Pane moved')
          })
        },
        newWorktree: () => openNewWorktree?.(),
        projectActions: () => openProjectActions?.(),
        // ⌘T (`dev.new-terminal`) is the tab bar's +: a new session tab with the default harness
        // running in its first terminal, as ⌘N (New session) also does. ⌘D is the split.
        newTerminal: () => {
          if (selectedProject()) openNewSessionPanel?.(selectedProject())
        },
        // ⌘⌥T (`dev.new-agent-terminal`) opens a new session tab whose first terminal is a plain
        // shell, as a terminal app's new tab does.
        newAgentTerminal: () => {
          const projectId = selectedProject()
          if (!projectId || !openNewSessionPanel) return
          shellTabsRequestedAt.push(Date.now())
          openNewSessionPanel(projectId)
        },
        splitFocusedPane: (direction) => {
          // A terminal splits into a new terminal; its empty pane is filled instead of split.
          const focused = listLeaves(layout().center).find(
            (leaf) => leaf.id === layout().focusedLeafId
          )
          if (focused?.pane === 'terminal' && emptyTerminalLeafId())
            newTerminalFromShortcut(direction)
          else splitFocusedPane(direction)
        },
        toggleFloatPane: () => toggleFloatPane(layout().focusedLeafId),
        toggleZoomPane: () => toggleZoomPane(layout().focusedLeafId),
        closeFocusedPane: () => {
          if (centerShowsNoTerminal()) return
          if (isLastTerminalPane(layout().focusedLeafId)) {
            setAnnouncement(LAST_TERMINAL_CLOSE_HINT)
            return
          }
          const leafId = layout().focusedLeafId
          guardClose([leafId], () => {
            focusPaneElement(closeLeaf(leafId), { typing: true })
            if (!leafById(leafId)) setAnnouncement('Pane closed')
          })
        },
        reopenClosedPane: () => {
          if (layout().closed.length === 0) return
          const next = updateLayout((state) =>
            reopenPane(state, {
              // Its terminal ended with the pane, unless it is the session's own.
              terminalGone: (leaf) => {
                const primary = selectedSessionRecord()?.terminalId
                const terminalId = leaf.resourceId ?? primary
                if (terminalId === undefined || !canManageTerminal()) return false
                return endedTerminals().has(terminalId) || terminalId !== primary
              },
              createPlaceholderId: () => `${TERMINAL_PLACEHOLDER_PREFIX}${++nextPaneId}`,
            })
          )
          const reopened = leafById(next.focusedLeafId)
          const files = closedEditorTabs.get(next.focusedLeafId)
          if (files && reopened?.pane === 'editor')
            setEditorPanes((state) => updateEditorPane(state, reopened.id, () => files))
          focusPaneElement(next.focusedLeafId, { typing: true })
          setAnnouncement('Pane reopened')
          if (reopened && isTerminalPlaceholderLeaf(reopened))
            void startTerminal('device-default', reopened.id)
        },
        focusNeighborPane: (step) => {
          const state = layout()
          const leaves = listLeaves(state.center)
          // A zoomed pane covers its neighbours: the keyboard would land in one nobody sees.
          if (leaves.length < 2 || zoomedLeaf()) return
          const index = leaves.findIndex((leaf) => leaf.id === state.focusedLeafId)
          const target = leaves[(Math.max(index, 0) + step + leaves.length) % leaves.length]
          if (!target) return
          updateLayout((current) => focusPane(current, target.id))
          focusPaneElement(target.id, { typing: true })
        },
        focusLastPane: () => {
          if (chatShown() || zoomedLeaf()) return
          const target = focusBackTarget(paneHistory, layoutSessionId(), (id) =>
            listLeaves(layout().center).some((leaf) => leaf.id === id)
          )
          if (!target) {
            setAnnouncement('No earlier pane to go back to')
            return
          }
          updateLayout((current) => focusPane(current, target))
          focusPaneElement(target, { typing: true })
        },
        newSession: () => {
          if (selectedProject()) openNewSessionPanel?.(selectedProject())
        },
        // In the horizontal layout the tabs are the selected project's sessions.
        focusNeighborTab: (step) =>
          devSessionTabsOn() ? (sessionTabs?.selectNeighbor(step) ?? false) : false,
        focusTabAt: (index) =>
          devSessionTabsOn() ? (sessionTabs?.selectAt(index) ?? false) : false,
        focusLastTab: () => (devSessionTabsOn() ? (sessionTabs?.selectLast() ?? false) : false),
        quickOpen: () => {
          setFilesSection({ open: true, pane: 'files' })
          showPane('files')
          if (openQuickOpen) openQuickOpen()
          else quickOpenPending = true
        },
        focusPaneInDirection: (direction) => {
          if (chatShown() || zoomedLeaf()) return
          void directionalLayout().then(({ leafInDirection }) => {
            if (chatShown() || zoomedLeaf()) return
            const target = leafInDirection(layout(), layout().focusedLeafId, direction)
            if (!target) return
            updateLayout((current) => focusPane(current, target.id))
            focusPaneElement(target.id, { typing: true })
          })
        },
        resizePane: (direction) => {
          if (chatShown() || zoomedLeaf()) return
          void directionalLayout().then(({ resizeInDirection }) => {
            if (chatShown() || zoomedLeaf()) return
            const before = layout()
            const next = resizeInDirection(before, before.focusedLeafId, direction)
            if (next === before) setAnnouncement('No divider to move that way')
            else updateLayout(() => next)
          })
        },
        equalizePanes: () => {
          if (chatShown() || countLeaves(layout().center) < 2) return
          void directionalLayout().then(({ equalizeLayout }) => {
            if (chatShown() || countLeaves(layout().center) < 2) return
            updateLayout(equalizeLayout)
            setAnnouncement('Panes evened out')
          })
        },
        toggleSplitDirection: () => {
          if (chatShown() || zoomedLeaf() || countLeaves(layout().center) < 2) return
          void directionalLayout().then(({ toggleSplitDirection }) => {
            if (chatShown() || zoomedLeaf() || countLeaves(layout().center) < 2) return
            const before = layout()
            const next = toggleSplitDirection(before, before.focusedLeafId)
            if (next !== before) {
              updateLayout(() => next)
              setAnnouncement('Split orientation toggled')
            }
          })
        },
        swapSplitChildren: () => {
          if (chatShown() || zoomedLeaf() || countLeaves(layout().center) < 2) return
          void directionalLayout().then(({ swapSplitChildren }) => {
            if (chatShown() || zoomedLeaf() || countLeaves(layout().center) < 2) return
            const before = layout()
            const next = swapSplitChildren(before, before.focusedLeafId)
            if (next !== before) {
              updateLayout(() => next)
              setAnnouncement('Split sides swapped')
            }
          })
        },
        closeSession: () => {
          sessionTabs?.closeSelected()
        },
        renamePane: () => {
          const leaf = leafById(layout().focusedLeafId)
          if (!chatShown() && leaf?.pane === 'terminal') setRenamingPaneId(leaf.id)
        },
        renameSession: () => {
          sessionTabs?.renameSelected()
        },
        toggleFiles: () => setFilesSection({ open: !filesSection().open }),
        showGit: () => {
          setFilesSection({ open: true, pane: 'source_control' })
          showPane('source_control')
        },
      },
    })
    return () => controller.dispose()
  })

  const rightFullWidth = () => visiblePaneOf('right')?.fullWidth ?? false
  // The right collapse control remains available when its pane is full width;
  // the pane's own heading owns the separate restore-width action.
  let rightUtilityOpener: HTMLButtonElement | undefined
  /** Registered by the sidebar's "New project" flow; center-pane empty states
   *  use it to start adding a project (no-op without a runtime scope). */
  // A folder on a machine opened from the sidebar; any session selection leaves it.
  const [selectedLocation, setSelectedLocation] = createCurrentSignal<
    DevNavLocationTarget | undefined
  >()
  // A session on a machine this computer controls directly (adea#315); any other selection leaves it.
  const [selectedPeer, setSelectedPeer] = createCurrentSignal<DevNavPeerTarget | undefined>()
  const [peerFile, setPeerFile] = createCurrentSignal<{
    leafId: string
    file: FilesOpenRequest
    runtime: DevRuntimeService
    guestStillCurrent?: () => boolean
    /** Renamed with unsaved edits, which come along to the new name. */
    unsaved?: true
  }>()
  const [peerFileDirty, setPeerFileDirty] = createCurrentSignal(false)
  const [discardPeerFile, setDiscardPeerFile] = createCurrentSignal<{ run: () => void }>()
  function changePeerFile(run: () => void) {
    if (peerFileDirty()) setDiscardPeerFile({ run })
    else run()
  }
  /** The open file was renamed on its machine: it stays open under the new name. */
  const renamePeerFile = (to: string, identity: FileIdentity) => {
    const opened = peerFile()
    if (!opened) return
    const { file } = opened
    renameEditorDrafts(
      { ownerId: file.worktreeId, from: file.relativePath, to },
      {
        sessionId: undefined,
        documentKeys: [editorDocumentKey(opened.runtime.preferenceScope?.(), file)],
      }
    )
    const { unsaved: _, ...rest } = opened
    setPeerFile({
      ...rest,
      file: { ...file, relativePath: to, identity },
      ...(peerFileDirty() ? { unsaved: true as const } : {}),
    })
  }
  const activePeerFile = () => {
    const peer = selectedPeer()
    const opened = peerFile()
    if (
      peer &&
      (peer.access === 'full' || peerFileDirty()) &&
      opened?.leafId === peer.leafId &&
      opened.file.worktreeId === peer.session.worktreeId &&
      (peer.session.executionMode === 'sandbox'
        ? opened.guestStillCurrent?.() === true
        : opened.guestStillCurrent === undefined)
    )
      return opened
    return undefined
  }
  const peerFilesRuntime = (scope: Scope): DevRuntimeService => ({
    state: () => props.runtime.state(),
    preferenceScope: () => scope,
    execute: (command) => props.runtime.execute(command),
    capabilitySnapshot: () => props.runtime.capabilitySnapshot(scope),
  })
  const selectSession = (
    projectId: string,
    sessionId: string | null,
    options?: Readonly<{
      created?: boolean
      session?: Readonly<{
        worktreeId: string
        repoId: string
        generation: number
        executionMode?: ExecutionMode
        access?: SessionAccess
      }>
    }>
  ): void => {
    if (peerFileDirty()) {
      changePeerFile(() => selectSession(projectId, sessionId, options))
      return
    }
    setSelectedLocation(undefined)
    setSelectedPeer(undefined)
    setPeerFile(undefined)
    // A session picked (or just created) shows again in place of the project's failed start.
    if (sessionId) pendingStarts.clearFailure(projectId)
    // A session just created is drawn and selected before the projection lists it, so its pane and
    // its first terminal open now instead of after the next projection read.
    if (sessionId && options?.session)
      pendingStarts.addSession({
        projectId,
        sessionId,
        ...options.session,
        startedAt: Date.now(),
      })
    if (options?.created && sessionId) {
      // A new session follows Appearance › Agent view: on Agent TUI it opens straight into a
      // terminal running the default harness; on Chat UI it opens as chat, ready for the first
      // message. A shell tab (⌘T) is no agent: it stays a terminal whatever Agent view says.
      shellTabsRequestedAt = shellTabsRequestedAt.filter(
        (at) => Date.now() - at < FIRST_TERMINAL_WAIT_MS
      )
      if (shellTabsRequestedAt.shift() !== undefined) {
        shellFirstSessions.add(sessionId)
        if (props.renderSessionChat && sessionSurfacePreferences().defaultSurface === 'chat')
          setSessionSurface(sessionId, 'terminal')
      }
      const waiting = firstTerminalFor()
      if (waiting && waiting !== sessionId) firstTerminalOwed.add(waiting)
      setFirstTerminalFor(sessionId)
    }
    // Together, then clear: the two store writes must not be seen one at a time (Solid 2 lands
    // writes made in one frame together; the half-applied
    // pair resolved as a missing session and latched "That session link is no longer available"
    // after a person picked, or just started, a session), and a person's own pick makes any earlier
    // recovery notice stale.
    const store = workspaceStore.getState()
    // Compared as last written: a pick earlier in this tick has not reached the store's readers.
    // No project (a first add that failed) asks for none, so nothing is reported as missing.
    if (workspaceStore.snapshot().selectedDevProjectId !== projectId)
      store.setSelectedDevProjectId(projectId || null)
    if (sessionId) store.setSelectedRuntimeSessionId(sessionId)
    clearRecoveryNotice()
    props.onSelectionChange?.({ projectId, sessionId })
  }
  let openAddProjectPanel: ((machine?: string) => void) | undefined
  /** Registered by the sidebar: ⌘⇧N opens its New worktree popover, with worktrees off too. */
  let openNewWorktree: (() => void) | undefined
  /** Registered by the sidebar: the selected worktree's Project actions palette (adea#396). */
  let openProjectActions: (() => void) | undefined
  const addProjectFromEmptyState = () => openAddProjectPanel?.()
  let openNewSessionPanel: ((projectId: string) => void) | undefined
  /** The horizontal layout's session tabs, registered by the sidebar that owns them. */
  let sessionTabs: DevSessionTabsApi | undefined
  const [sessionTabsMount, setSessionTabsMount] = createCurrentSignal<HTMLElement>()
  /** The selected project's main checkout, which Files shows while no session is selected. */
  const [projectCheckoutId, setProjectCheckoutId] = createCurrentSignal<string>()
  /** A project row just clicked: Files shows that project's checkout until a session is opened. */
  const [browseCheckoutId, setBrowseCheckoutId] = createCurrentSignal<string>()
  /**
   * The worktree Files and Source control show: a clicked project's checkout, else the session's,
   * else the selected project's checkout.
   */
  const filesWorktreeId = () =>
    filesSectionWorktreeId({
      browsedCheckoutId: browseCheckoutId(),
      sessionSelected: !fixtureMode() && Boolean(selectedSession()),
      sessionWorktreeId: selectedSessionWorktreeId(),
      projectCheckoutId: projectCheckoutId(),
    })

  // No project or session to run in: the center is the one standard placeholder,
  // not a terminal pane with chrome around an empty state. A runtime that is
  // not ready yet keeps the pane layout, whose own state explains why.
  const centerHasNoSession = () => !fixtureMode() && Boolean(activeScope()) && !selectedSession()
  /**
   * The Dev view before it knows what to show: the runtime binding or the first projection is
   * still being read. The center draws the window's loading bar and nothing
   * else until then, so opening Dev never flashes "This project has no session yet" or "Terminal
   * unavailable" for the second the projection takes (Andrew, Dec 17). A read that never settles
   * stops holding the center after CENTER_LOADING_CAP_MS, so a stuck runtime still says why.
   */
  const [centerLoadingCapped, setCenterLoadingCapped] = createCurrentSignal(false)
  {
    const cap = setTimeout(() => setCenterLoadingCapped(true), CENTER_LOADING_CAP_MS)
    onCleanup(() => clearTimeout(cap))
  }
  const centerLoading = () =>
    !fixtureMode() &&
    !centerLoadingCapped() &&
    runtimeState().status === 'ready' &&
    ((Boolean(props.runtime.ready) && !runtimeBindingReady()) || !bindingsLoaded())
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
  // Terminal panes left by a session switch stay alive off the page, so switching back shows the
  // same terminal at once instead of a new one that re-attaches and replays its scrollback.
  // Only a pane whose terminal is attached and open is kept.
  const keptPanes = createKeptPanes({
    selectedSession,
    keepable: (element) =>
      element.querySelector('.dev-terminal-pane-status[data-state="open"]') !== null,
  })
  createEffect(
    () => {
      const ids = new Set<string>()
      for (const project of projects()) for (const session of project.sessions) ids.add(session.id)
      return ids
    },
    (ids) => keptPanes.retain(ids),
    { defer: true }
  )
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
                  when={
                    !firstTerminalStarting(selectedSession() ?? '') &&
                    !sandboxPreparing() &&
                    !sandboxShellStarting()
                  }
                  fallback={terminalAttaching()}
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
                  when={
                    !firstTerminalStarting(selectedSession() ?? '') &&
                    !sandboxPreparing() &&
                    !sandboxShellStarting()
                  }
                  fallback={terminalAttaching()}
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
            case 'terminal': {
              // A kept pane may report while off the page: what it reports about its leaf only
              // counts while its session is the one on show (leaf ids repeat across sessions).
              const shown = () => selectedSession() === current.runtimeSessionId
              return keptPanes.take(
                `${current.runtimeSessionId}:${leaf.id}:${current.terminalId ?? 'primary'}`,
                current.runtimeSessionId,
                () => (
                  <Loading fallback={<LoadingIndicator label="Loading terminal" />}>
                    <RuntimeTerminalPane
                      // A Sandbox session's agent menu types the harness into the guest's shell,
                      // which runs the sandbox's own install.
                      runtime={props.runtime}
                      scope={current.scope}
                      runtimeSessionId={current.runtimeSessionId}
                      worktreeId={current.worktreeId}
                      terminalId={current.terminalId}
                      {...(current.terminalId !== undefined &&
                      launchingHarness.has(current.terminalId)
                        ? {
                            launchingHarness: true,
                            onLaunchingHarnessSeen: () => launchingHarnessSeen(current.terminalId!),
                          }
                        : {})}
                      worktreeLabel={selectedProjectLabel()}
                      {...(sandboxGuestFor(current.runtimeSessionId)
                        ? { guest: sandboxGuestFor(current.runtimeSessionId)! }
                        : {})}
                      {...(selectedProject() ? { historyKey: selectedProject() } : {})}
                      branch={
                        selectedBreadcrumb()?.projectId === selectedProject()
                          ? selectedBreadcrumb()?.branch
                          : undefined
                      }
                      capabilityStatus={capabilitySnapshotStatus()}
                      canAttach={capabilities().get('dev.terminal.attach')?.granted}
                      canInput={capabilities().get('dev.terminal.input')?.granted}
                      canManage={capabilities().get('dev.terminal.manage')?.granted}
                      {...(props.terminalAgentTools
                        ? { agentTools: props.terminalAgentTools }
                        : {})}
                      onNewTerminal={() => newTerminalFromShortcut()}
                      // An agent picked while this terminal is busy runs in a new one beside it.
                      onNewAgentTerminal={(command, harness) => newAgentTerminal(command, harness)}
                      // An agent picked at this pane's idle shell, beside the session's agent pane.
                      onLaunchAgentHere={(command, harness) =>
                        shown() && launchAgentInPane(leaf.id, command, harness)
                      }
                      readEndedAgent={() =>
                        readEndedPaneAgent(leaf.id, current.runtimeSessionId, current.terminalId)
                      }
                      takesFocus={() => layout().focusedLeafId === leaf.id}
                      onEnded={noteTerminalEnded}
                      onReplace={() => replaceEndedTerminal(leaf.id, current.runtimeSessionId)}
                      onWorktreeCwd={(relativePath) =>
                        setTerminalFolders((folders) =>
                          withPaneFolder(folders, current.runtimeSessionId, leaf.id, relativePath)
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
                  </Loading>
                )
              )
            }
          }
        }}
      </Show>
    )
  }

  /**
   * The selected session is a Sandbox session whose sandbox is still being made: its panes say what
   * they wait on rather than offer a terminal that cannot open yet (#336 Q15).
   */
  const sandboxPreparing = () => {
    const sessionId = selectedSession()
    const context = sessionExecution()
    if (!sessionId) return false
    if (context?.sessionId === sessionId)
      return context.mode === 'sandbox' && context.state === 'preparing'
    // Its first read is on its way: a Sandbox session the sidebar is starting here waits too.
    return selectedSessionRecord()?.executionMode === 'sandbox' && sessionStartingHere()
  }
  /**
   * The selected Sandbox session's sandbox is made and its first terminal (the default harness's
   * guest shell) is on its way: the start animation keeps running until that pane takes over
   * (Andrew, Dec 12: it stopped as the sandbox was made, leaving an empty pane for seconds).
   */
  const sandboxShellStarting = () => {
    const sessionId = selectedSession()
    if (!sessionId) return false
    if (!firstTerminalStarting(sessionId) && !launchesInFlight().has(sessionId)) return false
    const context = sessionExecution()
    return context?.sessionId === sessionId
      ? context.mode === 'sandbox'
      : selectedSessionRecord()?.executionMode === 'sandbox'
  }
  /** A terminal on its way; a slow start (a sandbox being made) says what it waits on. */
  const terminalAttaching = (): JSX.Element => (
    <TerminalAttaching
      label={selectedProjectLabel()}
      detail={
        pendingStarts.progress().get(selectedProject() ?? '') ??
        (sandboxPreparing()
          ? 'Preparing sandbox'
          : sandboxShellStarting()
            ? 'Starting shell'
            : undefined)
      }
      // Only a sandbox's start reports progress, so a line on show is a sandbox being made.
      sandbox={
        pendingStarts.progress().has(selectedProject() ?? '') ||
        sandboxPreparing() ||
        sandboxShellStarting()
      }
    />
  )
  // A project whose session is being started shows its terminal coming, not a "no session" page.
  const sessionStartingHere = () =>
    Boolean(selectedProject()) && pendingStarts.starting().has(selectedProject())
  // A start that failed says so at once, even while its cleanup still runs.
  const centerPlaceholder = (): JSX.Element => (
    <Show when={!sessionStartingHere() || Boolean(startFailure())} fallback={terminalAttaching()}>
      {centerEmpty()}
    </Show>
  )
  createEffect(
    () => (bindingsLoaded() && !fixtureMode() ? projects().length : undefined),
    (count) => {
      if (count !== undefined) props.onProjectsListed?.(count)
    }
  )
  /** The setup shows only with no project at all: a projection re-read never remounts it. */
  const onboardingShown = createMemo(
    () =>
      centerEmptyChoice({
        onboarding: Boolean(props.renderOnboarding),
        firstRun: false,
        loaded: bindingsLoaded(),
        projects: projects(),
      }) === 'onboarding'
  )
  /** Why the selected project's last session start failed, while no start has begun since. */
  const startFailure = () => {
    const projectId = selectedProject()
    return projectId ? pendingStarts.failures().get(projectId) : undefined
  }
  const centerEmpty = (): JSX.Element => {
    const empty = (
      <DevEmptyView
        circumstance={
          startFailure() ? 'start-failed' : selectedProject() ? 'no-session' : 'no-project'
        }
        {...(startFailure() ? { detail: startFailure() } : {})}
        onAddProject={addProjectFromEmptyState}
        onNewSession={
          selectedProject() ? () => openNewSessionPanel?.(selectedProject()) : undefined
        }
      />
    )
    // A start that failed says why, ahead of any first-run page.
    if (startFailure()) return empty
    // A workspace with no project at all gets the host's Dev view setup once the projects
    // are read (never before, so a person with projects never sees it flash).
    const renderOnboarding = props.renderOnboarding
    if (renderOnboarding && onboardingShown())
      return untrack(() =>
        renderOnboarding({
          fallback: empty,
          onAddProject: (machine) => openAddProjectPanel?.(machine),
          refresh: loadProjection,
        })
      )
    // Projects that have no session yet get the host's first run; a workspace with no
    // project at all gets the placeholder alone, so one add-project screen exists.
    return props.renderFirstRun &&
      centerEmptyChoice({
        onboarding: false,
        firstRun: true,
        loaded: true,
        projects: projects(),
      }) === 'first-run'
      ? props.renderFirstRun({
          fallback: empty,
          onAddProject: addProjectFromEmptyState,
          onNewSession: (projectId) => openNewSessionPanel?.(projectId),
          projectCount: projects().length,
          refresh: loadProjection,
        })
      : empty
  }
  /** In the view's own header it is a toolbar item; mounted in the shell's slot it stands alone. */
  const sidebarToggleControl = (inToolbar = false) => {
    // Captures visiblePaneOf from the component scope.
    // oxlint-disable-next-line unicorn/consistent-function-scoping
    const open = () => Boolean(visiblePaneOf('right'))
    const Control = inToolbar ? ToolbarActionButton : ActionButton
    return (
      <Control
        ref={(element) => {
          rightUtilityOpener = element
        }}
        type="button"
        variant="toolbar"
        size="icon-sm"
        data-expanded={open() ? '' : undefined}
        tooltip={open() ? 'Collapse utility sidebar' : 'Expand utility sidebar'}
        aria-label={open() ? 'Collapse utility sidebar' : 'Expand utility sidebar'}
        aria-expanded={open() ? 'true' : 'false'}
        onClick={toggleRightUtilitySlot}
      >
        <Show when={open()} fallback={<PanelRightOpen aria-hidden="true" />}>
          <PanelRightClose aria-hidden="true" />
        </Show>
      </Control>
    )
  }

  /** Splits the focused pane to the side the button or chord names (Split right, Split down). */
  const splitFocusedPane = (direction: 'row' | 'column') => {
    if (splitPaneDisabled(countLeaves(layout().center), selectedProject())) {
      if (selectedProject())
        notifyInfo('Close a pane to split again.', { key: 'dev-split-no-room' })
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
    focusPaneElement(`dev-pane-${suffix}`)
  }
  /**
   * Closing a terminal pane ends its terminal and whatever runs in it (an agent, a server). When
   * one of the panes is running something, the close asks first; an idle prompt closes at once.
   */
  const [pendingClose, setPendingClose] = createCurrentSignal<
    Readonly<{
      panes: readonly RunningPane[]
      /** The close button the ask points at: the first running pane's, else its pane. */
      anchor: Element | undefined
      run: () => void
    }>
  >()
  // The ask names a pane of the session on show, and pane ids repeat between sessions: confirmed
  // after a switch, it ended the terminal in the other session's pane.
  createEffect(selectedSession, () => void setPendingClose(undefined), { defer: true })
  /** The terminal a terminal pane shows: its own, else (the first unbound pane) the session's. */
  const paneTerminalId = (leaf: PaneLeaf): string | undefined =>
    leaf.resourceId ??
    (firstUnboundTerminalLeafId() === leaf.id ? selectedSessionRecord()?.terminalId : undefined)
  const runningInLeaf = (leafId: string): RunningPane | undefined => {
    const leaf = listLeaves(layout().center).find((candidate) => candidate.id === leafId)
    if (leaf?.pane !== 'terminal') return undefined
    const terminalId = leaf.resourceId ?? selectedSessionRecord()?.terminalId
    const running = runningTerminalCommand(terminalId)
    if (!running) return undefined
    const agent = runningTerminalAgent(terminalId)
    return { leafId, running, ...(agent ? { agent } : {}) }
  }
  /** Shows the running pane the close asks about, and drops the close. */
  const showRunningPane = (leafId: string) => {
    setPendingClose(undefined)
    updateLayout((state) => focusPane(state, leafId))
    focusPaneElement(leafId, { typing: true })
  }
  /**
   * A session keeps at least one terminal: its last terminal pane has no close (button, ⌘W, Close
   * all panes). Ending that terminal means closing the session.
   */
  const terminalLeafIds = () =>
    listLeaves(layout().center)
      .filter((leaf) => leaf.pane === 'terminal')
      .map((leaf) => leaf.id)
  const isLastTerminalPane = (leafId: string) => {
    const terminals = terminalLeafIds()
    return terminals.includes(leafId) && terminals.length <= 1
  }
  /** Session states that are over: an exited terminal in one is not replaced. */
  const sessionOver: ReadonlySet<string> = new Set(['completed', 'failed', 'cancelled', 'archived'])
  /** When shells started in place of exited ones last began, so a shell that dies at once stops. */
  let replacementStarts: number[] = []
  /**
   * A terminal that exited on its own (`exit`, Ctrl+D): beside other terminal panes its pane
   * closes; as the session's last terminal a shell starts in its place, so there is no ended
   * screen. Declined (false) when the session is no longer the one on show or is ending, or when
   * shells have kept exiting at once (three in ten seconds); the pane then says it ended.
   */
  const replaceEndedTerminal = (leafId: string, runtimeSessionId: string): boolean => {
    if (selectedSession() !== runtimeSessionId) return false
    const state = selectedSessionRecord()?.state
    if (state !== undefined && sessionOver.has(state)) return false
    if (!listLeaves(layout().center).some((leaf) => leaf.id === leafId)) return false
    // A sandbox that stops ends every pane's terminal at once. Those panes stay, ended, so
    // Restart brings every one of them back; closing all but the last lost them (#336 Ubuntu
    // run). Only a terminal that ended while its sandbox still runs (`exit`) closes or is
    // replaced, once the host says so.
    if (sandboxGuestFor(runtimeSessionId)) {
      const scope = props.runtime.preferenceScope?.()
      if (!scope) return false
      void sandboxTerminalEndedOnItsOwn(props.runtime, scope, runtimeSessionId).then((own) => {
        if (own) replaceEndedLeaf(leafId, runtimeSessionId)
      })
      return false
    }
    return replaceEndedLeaf(leafId, runtimeSessionId)
  }
  /** `replaceEndedTerminal`'s close or replacement, for a pane whose terminal really ended. */
  const replaceEndedLeaf = (leafId: string, runtimeSessionId: string): boolean => {
    if (selectedSession() !== runtimeSessionId) return false
    if (!listLeaves(layout().center).some((leaf) => leaf.id === leafId)) return false
    if (!isLastTerminalPane(leafId)) {
      // The person can be typing elsewhere: only the pane that had the keyboard hands it on.
      const typing = paneHasKeyboard(leafId)
      const nextFocusId = closeLeaf(leafId)
      if (typing) focusPaneElement(nextFocusId, { typing: true })
      setAnnouncement('Terminal ended')
      return true
    }
    const now = Date.now()
    replacementStarts = replacementStarts.filter((at) => now - at < 10_000)
    if (replacementStarts.length >= 3) return false
    replacementStarts.push(now)
    if (!runningSessionAgent([runtimeSessionId])) markShellSession(runtimeSessionId)
    void startTerminal('device-default', leafId)
    return true
  }
  const guardClose = (leafIds: readonly string[], run: () => void) => {
    const running = leafIds.flatMap((leafId) => runningInLeaf(leafId) ?? [])
    if (running.length === 0) return run()
    setPendingClose({ panes: running, anchor: closeAnchor(running[0]!.leafId), run })
  }
  /** The files each closed editor pane had open, so Reopen brings them back with it. */
  const closedEditorTabs = new Map<string, EditorTabsState>()
  const closeLeaf = (leafId: string): string => {
    const stateBefore = layout()
    const closedLeaf = listLeaves(stateBefore.center).find((leaf) => leaf.id === leafId)
    if (closedLeaf?.pane === 'editor') {
      const unsaved = unsavedOnlyIn(editorPanes(), leafId)
      if (unsaved) {
        setEditorPanes((state) =>
          updateEditorPane(state, leafId, (tabs) => activateEditorTab(tabs, unsaved.key))
        )
        notifyInfo('Save or discard the open changes first.', { key: 'dev-editor-unsaved' })
        return leafId
      }
      closedEditorTabs.set(leafId, editorPaneTabs(editorPanes(), leafId))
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
    return nextFocusId
  }
  const leafById = (leafId: string | undefined) =>
    leafId === undefined
      ? undefined
      : listLeaves(layout().center).find((leaf) => leaf.id === leafId)
  // A session that waits for the person shows the app's dot on its tab and on its agent panes'
  // headers. Focusing one of those panes is seeing the wait: both dots go (layout/needs-you).
  // The wait is the session's run, so it belongs to the session's own agent: a second agent
  // started in another pane of the session (Codex beside Claude Code) does not wear its dot.
  const isAgentPane = (leaf: PaneLeaf | undefined) => {
    if (leaf?.pane !== 'terminal') return false
    const agent = runningTerminalAgent(paneTerminalId(leaf))
    if (!agent) return false
    const sessionAgent = runningSessionAgent([selectedSession()])
    return sessionAgent === undefined || sessionAgent.id === agent.id
  }
  const sessionNeedsYou = () => {
    const sessionId = selectedSession()
    return sessionId !== '' && needsYouUnseen([sessionId])
  }
  const seePane = (leafId: string) => {
    if (isAgentPane(leafById(leafId))) markNeedsYouSeen(selectedSession())
  }
  // A wait that starts while the person is already in the agent's pane is seen at once.
  createEffect(
    () => (sessionNeedsYou() ? selectedSession() : undefined),
    (sessionId) => {
      if (!sessionId || !document.hasFocus()) return
      const leafId = layout().focusedLeafId
      if (!isAgentPane(leafById(leafId))) return
      const pane = document.querySelector(`[data-pane-id="${CSS.escape(leafId)}"]`)
      if (pane?.contains(document.activeElement)) markNeedsYouSeen(sessionId)
    }
  )
  // A notification's Open (or Home's Needs you): show its session as a tab click would, then focus
  // the pane whose program waits, never whichever pane the session last had focused.
  createEffect(
    () => pendingDevOpen(),
    (request) => {
      if (!request || selectedSession() === request.runtimeSessionId) return
      const projectId =
        request.projectId ??
        projects().find((project) =>
          project.sessions.some((session) => session.id === request.runtimeSessionId)
        )?.id
      if (projectId) selectSession(projectId, request.runtimeSessionId)
    }
  )
  createEffect(
    () => {
      const request = pendingDevOpen()
      if (!request) return undefined
      // The session's own panes are on screen, not the previous session's.
      if (
        selectedSession() !== request.runtimeSessionId ||
        layoutSessionId() !== request.runtimeSessionId
      )
        return undefined
      if (request.agent && request.terminalId !== undefined) return { request }
      const leafId = openRequestPane(request, {
        leaves: listLeaves(layout().center),
        terminalOf: paneTerminalId,
        runsAgent: isAgentPane,
        chatLeafId: agentLeafId(),
      })
      return { request, leafId }
    },
    (found) => {
      if (!found) return
      const { request, leafId } = found
      settleDevOpen(request)
      // Its agent moved to a new terminal (Agents' Resume): that one takes the agent's pane.
      if (request.agent) {
        // Starting it again moved its session to a new generation: read it, or everything bound to
        // the session here keeps naming the one before and the runtime refuses it (adea#488).
        void loadProjection()
        showAgentTerminal(request.runtimeSessionId, request.terminalId)
        return
      }
      // Its agent runs in no terminal, so its question is in chat alone: an old shell in the pane
      // would hide it under Agent TUI.
      if (request.chat && props.renderSessionChat) {
        markHarnessSession(request.runtimeSessionId)
        setSessionSurface(request.runtimeSessionId, 'chat')
      }
      if (!leafId) return
      updateLayout((state) => focusPane(state, leafId))
      focusPaneElement(leafId, { typing: true })
      markNeedsYouSeen(request.runtimeSessionId)
    }
  )
  const floatingLeaf = createMemo(() =>
    countLeaves(layout().center) > 1 ? leafById(paneView().floatingLeafId) : undefined
  )
  const zoomedLeaf = createMemo(() => leafById(paneView().zoomedLeafId))
  /** The terminal pane whose rename dialog is open. Its name lives on the leaf, in the layout. */
  const [renamingPaneId, setRenamingPaneId] = createCurrentSignal<string>()
  const renamePane = (leafId: string, title: string) => {
    const leaf = leafById(leafId)
    if (!leaf) return 'This pane is no longer open.'
    updateLayout((state) => replacePane(state, leafId, withPaneTitle(leaf, title)))
    setAnnouncement(title.trim() ? `Pane renamed to ${title.trim()}` : 'Pane name cleared')
    return undefined
  }
  /** The tree the panes are laid out from: everything but the floating pane. */
  const gridLayout = createMemo((): DevLayoutState => {
    const state = layout()
    const floating = floatingLeaf()
    if (!floating) return state
    const without = closePane(state, floating.id, () => 'dev-float-placeholder')
    return { ...without, closed: state.closed, focusedLeafId: state.focusedLeafId }
  })
  const paneCount = () => countLeaves(layout().center)
  const toggleFloatPane = (leafId: string) => {
    if (floatingLeaf()?.id === leafId) {
      setFloatingLeafId(undefined)
      setAnnouncement('Pane docked')
    } else {
      if (paneCount() < 2) {
        setAnnouncement('Split the pane first: a floating pane needs another to float over')
        return
      }
      if (zoomedLeaf()?.id === leafId) setZoomedLeafId(undefined)
      setFloatingLeafId(leafId)
      setAnnouncement('Pane floating')
    }
    updateLayout((state) => focusPane(state, leafId))
    focusPaneElement(leafId, { typing: true })
  }
  const toggleZoomPane = (leafId: string) => {
    if (zoomedLeaf()?.id === leafId) {
      setZoomedLeafId(undefined)
      setAnnouncement('Pane restored')
    } else {
      if (paneCount() < 2) return
      if (floatingLeaf()?.id === leafId) setFloatingLeafId(undefined)
      setZoomedLeafId(leafId)
      setAnnouncement('Pane zoomed')
    }
    updateLayout((state) => focusPane(state, leafId))
    focusPaneElement(leafId, { typing: true })
  }
  // The zoomed pane covers the center; its neighbours keep their size, stream and scrollback.
  createEffect(
    () => {
      gridLayout()
      return zoomedLeaf()?.id
    },
    (zoomed) => {
      const panes = centerPanes
      if (!panes) return
      panes.toggleAttribute('data-zoom', zoomed !== undefined)
      for (const section of panes.querySelectorAll<HTMLElement>(
        "[data-slot='split-layout'] section[data-pane-id]"
      ))
        section.toggleAttribute('data-zoomed', section.dataset.paneId === zoomed)
    }
  )
  /**
   * The agent pane: the pane whose terminal runs the session's harness (its primary terminal),
   * else the session's empty or unbound terminal pane, else its first terminal pane. Chat shows
   * in this pane, over its terminal, when Agent view (or the session's own move) says chat.
   */
  const agentLeafId = createMemo(() => {
    const sessionId = selectedSession()
    if (!props.renderSessionChat || !sessionId) return undefined
    const terminals = listLeaves(layout().center).filter((leaf) => leaf.pane === 'terminal')
    const primary = selectedSessionRecord()?.terminalId
    const handedOff = agentTerminals().get(sessionId)
    return (
      (handedOff !== undefined
        ? terminals.find((leaf) => paneTerminalId(leaf) === handedOff)
        : undefined) ??
      (primary !== undefined
        ? terminals.find((leaf) => paneTerminalId(leaf) === primary)
        : undefined) ??
      terminals.find(isTerminalPlaceholderLeaf) ??
      terminals.find((leaf) => leaf.resourceId === undefined) ??
      terminals[0]
    )?.id
  })
  /**
   * The terminal of a pane that runs an agent started beside the session's own (`paneAgents`), when
   * the pane is not the session's agent pane and its terminal still runs: chat can show there.
   */
  const paneAgentOf = (leaf: PaneLeaf | undefined): string | undefined =>
    props.renderSessionChat && leaf
      ? paneAgentTerminal({
          leafId: leaf.id,
          pane: leaf.pane,
          terminalId: leaf.pane === 'terminal' ? paneTerminalId(leaf) : undefined,
          agentLeafId: agentLeafId(),
          runtimeSessionId: selectedSession() || undefined,
          agents: paneAgents(),
          ended: endedTerminals(),
        })
      : undefined
  // A new session's first message was typed in Chat UI, then its agent's own terminal took the pane
  // (Chat UI does not follow that agent, or the person switched): the text goes on in there.
  const agentTerminalInFront = createMemo(
    () => {
      const runtimeSessionId = selectedSession()
      if (!props.renderSessionChat || !runtimeSessionId || sessionSurface() !== 'terminal')
        return undefined
      if (layoutSessionId() !== runtimeSessionId) return undefined
      const leaf = leafById(agentLeafId())
      const bridge = leaf && isAgentPane(leaf) ? tuiBridge(paneTerminalId(leaf)) : undefined
      return bridge && leaf ? { runtimeSessionId, bridge, leafId: leaf.id } : undefined
    },
    {
      equals: (previous, next) =>
        previous === next ||
        (previous !== undefined &&
          next !== undefined &&
          previous.runtimeSessionId === next.runtimeSessionId &&
          previous.bridge === next.bridge &&
          previous.leafId === next.leafId),
    }
  )
  createEffect(agentTerminalInFront, (target) => {
    if (!target || !firstMessageWaits(target.runtimeSessionId)) return
    let left = false
    let cancel: (() => void) | undefined
    void import('./chat/tui-conversation').then(({ handTextToTerminal }) => {
      if (left) return
      cancel = handTextToTerminal({
        runtimeSessionId: target.runtimeSessionId,
        bridge: target.bridge,
        onTyped: () => {
          // The screen they typed in is gone, and the keys with it.
          if (document.activeElement === document.body)
            focusPaneElement(target.leafId, { typing: true })
        },
      })
    })
    return () => {
      left = true
      cancel?.()
    }
  })
  const agentPaneTarget = createMemo(() => {
    const projectId = selectedProject()
    const runtimeSessionId = selectedSession()
    if (!projectId || !runtimeSessionId || !activeScope()) return undefined
    return { projectId, runtimeSessionId }
  })
  /** Such a pane's surface: its own move, else Agent view. */
  const paneAgentSurfaceOf = (terminalId: string): SessionSurface =>
    paneAgentSurface(paneSurfaces(), terminalId, sessionSurfacePreferences().defaultSurface)
  const setPaneAgentSurface = (terminalId: string, surface: SessionSurface) =>
    setPaneSurfaces(new Map(paneSurfaces()).set(terminalId, surface))
  // One target per pane agent, so a re-render never remounts its chat.
  const paneChatTargets = new Map<string, DevSessionChatTarget>()
  /** The chat a pane running an agent beside the session's own shows, while it shows chat. */
  const paneChatTarget = (leaf: PaneLeaf): DevSessionChatTarget | undefined => {
    const terminalId = paneAgentOf(leaf)
    const scope = activeScope()
    const projectId = selectedProject()
    const runtimeSessionId = selectedSession()
    if (!terminalId || !scope || !projectId || !runtimeSessionId) return undefined
    if (paneAgentSurfaceOf(terminalId) !== 'chat') return undefined
    const key = [
      scope.accountId,
      scope.workspaceId,
      scope.runtimeNodeId,
      projectId,
      runtimeSessionId,
      terminalId,
    ].join('\u0000')
    const known = paneChatTargets.get(key)
    if (known) return known
    const target: DevSessionChatTarget = {
      scope,
      projectId,
      runtimeSessionId,
      terminalId,
      get projectName() {
        return selectedProjectLabel()
      },
      get branch() {
        const crumb = selectedBreadcrumb()
        return crumb?.projectId === projectId ? crumb.branch : undefined
      },
      // Show Agent TUI: this pane alone flips to its agent's TUI.
      showAgentTerminal: () => {
        setPaneAgentSurface(terminalId, 'terminal')
        focusPaneElement(leaf.id, { typing: true })
        setAnnouncement('Agent shown as CLI')
      },
    }
    paneChatTargets.set(key, target)
    return target
  }
  /**
   * Shows the terminal a session's agent moved into from chat (see `agentTerminalPlacement`) and
   * flips the session to its CLI. That pane is the agent's pane from then on (`agentTerminals`).
   */
  const showAgentTerminal = (runtimeSessionId: string, terminalId?: string) => {
    if (selectedSession() !== runtimeSessionId) return
    let leafId: string | undefined
    if (terminalId !== undefined) {
      setAgentTerminals(new Map([...agentTerminals(), [runtimeSessionId, terminalId]]))
      const placement = agentTerminalPlacement({
        leaves: listLeaves(layout().center),
        terminalId,
        agentLeafId: agentLeafId(),
        primaryTerminalId: selectedSessionRecord()?.terminalId,
        firstUnboundLeafId: firstUnboundTerminalLeafId(),
        ended: endedTerminals(),
      })
      if (placement.kind === 'shown') leafId = placement.leafId
      else {
        const leaf: PaneLeaf = {
          kind: 'leaf',
          id: `dev-terminal-${++nextPaneId}`,
          pane: 'terminal',
          resourceId: terminalId,
        }
        leafId = leaf.id
        const replaced = placement.kind === 'replace' ? placement.leafId : undefined
        const beside = placement.kind === 'split' ? placement.besideLeafId : undefined
        updateLayout((state) =>
          replaced
            ? replacePane(state, replaced, leaf)
            : splitPaneFitting(
                state,
                beside ?? state.focusedLeafId,
                { placement: 'after', leaf, splitId: `dev-split-${++nextPaneId}` },
                centerWidth()
              )
        )
      }
    }
    setSessionSurface(runtimeSessionId, 'terminal')
    if (leafId) {
      const shownLeafId = leafId
      updateLayout((state) => focusPane(state, shownLeafId))
      focusPaneElement(shownLeafId, { typing: true })
    }
    setAnnouncement('Agent shown as CLI')
  }
  const paneActionHandlers: DevPaneActionHandlers = {
    floatingLeafId: () => floatingLeaf()?.id,
    zoomedLeafId: () => zoomedLeaf()?.id,
    canFloat: () => paneCount() > 1,
    canZoom: () => paneCount() > 1,
    canSplit: () => !splitPaneDisabled(paneCount(), selectedProject()),
    split: (leafId, direction) => {
      if (floatingLeaf()?.id === leafId) setFloatingLeafId(undefined)
      setZoomedLeafId(undefined)
      updateLayout((state) => focusPane(state, leafId))
      const focused = leafById(leafId)
      // A terminal splits into a new terminal; its empty pane is filled instead of split.
      if (focused?.pane === 'terminal' && emptyTerminalLeafId()) newTerminalFromShortcut(direction)
      else splitFocusedPane(direction)
    },
    float: toggleFloatPane,
    zoom: toggleZoomPane,
    canClose: (leafId) => !isLastTerminalPane(leafId),
    // The agent's pane flips between Chat UI and its TUI: while chat shows, and while its terminal
    // runs the session's agent.
    agentSurface: (leafId) => {
      // A pane running an agent beside the session's own flips on its own.
      const paneAgent = paneAgentOf(leafById(leafId))
      if (paneAgent !== undefined) return paneAgentSurfaceOf(paneAgent)
      if (!props.renderSessionChat || !selectedSession() || agentLeafId() !== leafId)
        return undefined
      if (sessionSurface() === 'chat') return 'chat'
      const leaf = leafById(leafId)
      const agent =
        leaf?.pane === 'terminal' ? runningTerminalAgent(paneTerminalId(leaf)) : undefined
      return agent && isAgentPane(leaf) && chatUiShowsAgent(agent.id) ? 'terminal' : undefined
    },
    toggleAgentSurface: (leafId) => {
      const paneAgent = paneAgentOf(leafById(leafId))
      if (paneAgent !== undefined) {
        setPaneAgentSurface(
          paneAgent,
          paneAgentSurfaceOf(paneAgent) === 'chat' ? 'terminal' : 'chat'
        )
        return
      }
      const sessionId = selectedSession()
      if (!sessionId || agentLeafId() !== leafId) return
      setSessionSurface(sessionId, sessionSurface() === 'chat' ? 'terminal' : 'chat')
    },
    close: (leafId) => {
      if (isLastTerminalPane(leafId)) return
      guardClose([leafId], () => {
        focusPaneElement(closeLeaf(leafId), { typing: true })
      })
    },
  }
  /** Direct hosts keep the view's actions in a header of its own. */
  const ownToolbar = () =>
    !props.toolbarMount && !props.utilityHostOwnedByShell && !props.sidebarActionMount
  return (
    <main
      class={cn('dev-workspace', {
        'dev-workspace--toolbar': ownToolbar(),
        'dev-workspace--focus': focusMode(),
        'dev-workspace--right-full': !props.utilityHostOwnedByShell && rightFullWidth(),
      })}
    >
      <h1 class="visually-hidden">Dev view</h1>
      {/* In the shell's top bar the session tabs take the row the view's actions used to fill;
          direct hosts keep them above the center panes. */}
      <Show
        when={props.toolbarMount}
        fallback={
          <Show when={ownToolbar()}>
            <header class="dev-toolbar">
              <div class="dev-toolbar__actions">
                <Toolbar aria-label="Developer workspace actions">
                  {sidebarToggleControl(true)}
                </Toolbar>
              </div>
            </header>
          </Show>
        }
      >
        {(mount) => (
          <Show when={devSessionTabsOn() && !fixtureMode()}>
            <Portal mount={mount()}>
              <div
                class="workspace-topbar__view-actions-group dev-session-tabs-mount"
                data-dev-topbar-tabs=""
                ref={setSessionTabsMount}
              />
            </Portal>
          </Show>
        )}
      </Show>
      {/* The right utility collapse action stays in the trailing global slot;
          direct hosts keep a local fallback for the runtime integration harness. */}
      <Show when={!props.utilityHostOwnedByShell && props.sidebarActionMount}>
        {(mount) => <Portal mount={mount()}>{sidebarToggleControl()}</Portal>}
      </Show>

      <div class="dev-workspace__body">
        <DevWorkspaceSidebar
          runtime={props.runtime}
          scope={sidebarScope()}
          fixture={fixtureMode()}
          bindings={projects()}
          bindingsLoaded={bindingsLoaded()}
          host={props.workspaceNav}
          projectNames={projectNames()}
          selectedProjectId={selectedProject()}
          selectedSessionId={selectedSession()}
          sandboxStopped={(sessionId) => stoppedSandboxes().has(sessionId)}
          onRestartSandbox={restartSandboxSession}
          sandboxGuestPath={(sessionId) => sandboxGuests().get(sessionId)?.path}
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
          filesCollapsedBar={
            <Show when={!filesPane() && panesOfSide('left').some((item) => item.pane === 'files')}>
              <FilesSectionBar expanded={false} onToggle={() => setFilesSection({ open: true })} />
            </Show>
          }
          filesPanel={
            <Show when={filesPane()}>
              <Loading
                fallback={
                  <section aria-label="Files" class="dev-sidebar-files">
                    <LoadingIndicator label="Loading pane" />
                  </section>
                }
              >
                <Show
                  when={selectedPeer()?.leafId}
                  keyed
                  fallback={
                    <FileSourceControlSlot
                      panes={panesOfSide('left')}
                      visiblePane={filesPane()}
                      runtime={routedRuntime}
                      runtimeSessionId={
                        browseCheckoutId() ? undefined : selectedSession() || undefined
                      }
                      sessionToolLabel={(tool) => {
                        if (browseCheckoutId() || fixtureMode()) return undefined
                        const result = sessionTool(tool)
                        return result?.state === 'unavailable' ? result.label : undefined
                      }}
                      sessionToolAction={() =>
                        browseCheckoutId() || fixtureMode() ? undefined : sessionToolAction()
                      }
                      guestPath={browseCheckoutId() ? undefined : sandboxGuestPath()}
                      guestPending={!browseCheckoutId() && sandboxGuestPending()}
                      manageFileEntries={!showsSandboxFiles()}
                      indexOnly={showsSandboxFiles()}
                      allowStagedCommit
                      changeGuestIndex={showsSandboxFiles() ? changeSandboxIndex : undefined}
                      sessionWorktreeId={filesWorktreeId()}
                      projectSelected={Boolean(selectedProject()) && !fixtureMode()}
                      location={browseCheckoutId() ? undefined : selectedLocation()}
                      scope={activeScope()}
                      openPath={openEditorPathFor(filesWorktreeId())}
                      followFolder={browseCheckoutId() ? undefined : focusedTerminalFolder()}
                      externalOpen={props.externalOpen}
                      capabilityOf={capabilityOf}
                      onShow={(pane) => {
                        if (pane === 'files' || pane === 'source_control') setFilesSection({ pane })
                        showPane(pane)
                      }}
                      onOpenFile={(file) => {
                        const sessionId = selectedSession()
                        const guest = !browseCheckoutId() && sandboxGuestFor(sessionId)
                        openFileInEditorLeaf(guest ? { ...file, guestSessionId: sessionId } : file)
                      }}
                      onRenamed={({ worktreeId, from, to }) => {
                        const sessionId = selectedSession()
                        const guest = !browseCheckoutId() && sandboxGuestFor(sessionId)
                        renameEditorFiles({
                          ownerId: guest && sessionId ? sessionId : worktreeId,
                          from,
                          to,
                        })
                      }}
                      onCollapse={() => setFilesSection({ open: false })}
                      parts={fileSourceControlParts}
                      recentPaths={recentFiles().get(filesWorktreeId() ?? '') ?? []}
                      registerQuickOpen={registerQuickOpen}
                      onAddToAgent={addPathToAgent}
                      reviewSessions={browseCheckoutId() ? undefined : reviewSessions()}
                      onOpenSession={(sessionId) => {
                        const current = selection()
                        if (current.status !== 'empty') selectSession(current.projectId, sessionId)
                      }}
                    />
                  }
                >
                  {(leafId) => {
                    const initial = untrack(selectedPeer)
                    if (!initial || initial.leafId !== leafId) return null
                    const peer = () => {
                      const current = selectedPeer()
                      return current?.leafId === leafId ? current : initial
                    }
                    const hostRuntime = peerFilesRuntime(initial.scope)
                    const guest = createRuntimeGuestBridge(hostRuntime, () => initial.scope)
                    const inSandbox = () => peer().session.executionMode === 'sandbox'
                    const [guestContext, setGuestContext] =
                      createCurrentSignal<SessionExecutionContext>()
                    const resolver = createSessionContextResolver(setGuestContext)
                    const [guestEpoch, setGuestEpoch] = createCurrentSignal(0)
                    const [restartingGuest, setRestartingGuest] = createCurrentSignal(false)
                    let lastStaleGuest: string | undefined
                    let observedGuestIndex:
                      | { context: SessionExecutionContext; status: GitStatus }
                      | undefined
                    onCleanup(() => resolver.dispose())
                    const authority = (): SessionRoutingAuthority => ({
                      runtimeHostId: deviceFolderHostId(initial.scope.runtimeNodeId),
                      granted: peer().access === 'full',
                      guest,
                    })
                    createEffect(
                      () => ({
                        session: peer().session,
                        projectId: peer().projectId,
                        canRead: inSandbox() && peer().access === 'full',
                        epoch: guestEpoch(),
                      }),
                      ({ session, projectId, canRead, epoch }) => {
                        resolver.select(
                          canRead
                            ? {
                                key: `${session.id}\u0000${session.generation}\u0000${session.state}\u0000${epoch}`,
                                sessionId: session.id,
                                resolve: () =>
                                  readSessionExecutionContext(
                                    hostRuntime,
                                    initial.scope,
                                    projectId,
                                    session
                                  ),
                              }
                            : undefined
                        )
                      }
                    )
                    const guestPath = () => {
                      const context = guestContext()
                      return context?.state === 'ready' && context.resource.kind === 'sandbox'
                        ? context.resource.guestPath
                        : undefined
                    }
                    const restartPeerGuest = async (context: SessionExecutionContext) => {
                      if (restartingGuest() || selectedPeer()?.leafId !== leafId) return
                      const { sessionId, generation } = context
                      setRestartingGuest(true)
                      setAnnouncement('Restarting the sandbox…')
                      try {
                        await restartSandbox(hostRuntime, initial.scope, sessionId, generation)
                      } catch (failure) {
                        if (selectedPeer()?.leafId !== leafId) return
                        const error = (
                          failure as { error?: { message?: string; retryable?: boolean } } | null
                        )?.error
                        if (error?.retryable) {
                          const report = await waitForSandbox(
                            hostRuntime,
                            initial.scope,
                            sessionId,
                            {
                              timeoutMs: 30_000,
                            }
                          ).catch(() => undefined)
                          if (report?.state === 'ready') return
                        }
                        if (selectedPeer()?.leafId === leafId) {
                          const message =
                            error?.message ?? 'The sandbox restart could not be confirmed.'
                          setAnnouncement(message)
                          notifyError(message, { key: 'dev-sandbox-restart' })
                        }
                      } finally {
                        if (selectedPeer()?.leafId === leafId) {
                          setRestartingGuest(false)
                          setGuestEpoch((epoch) => epoch + 1)
                        }
                      }
                    }
                    const runtime: DevRuntimeService = {
                      ...hostRuntime,
                      peerWorktreeWatch: () => !inSandbox() && peer().access === 'full',
                      execute: (command) => {
                        if (!inSandbox() || command.operation === 'dev.worktree.list')
                          return hostRuntime.execute(command)
                        const context = guestContext()
                        if (
                          isSandboxGuestOperation(command.operation) &&
                          context?.state === 'ready'
                        )
                          return guest
                            .reply(command, context.sessionId, context.generation)
                            .then((reply) => {
                              const key = `${context.sessionId}\u0000${context.generation}`
                              if (
                                reply.ok &&
                                command.operation === 'dev.git.status' &&
                                guestContext() === context
                              )
                                observedGuestIndex = { context, status: reply.value as GitStatus }
                              if (
                                !reply.ok &&
                                reply.error.code === 'stale_generation' &&
                                lastStaleGuest !== key &&
                                selectedPeer()?.leafId === leafId &&
                                guestContext() === context
                              ) {
                                lastStaleGuest = key
                                setGuestEpoch((epoch) => epoch + 1)
                              }
                              return reply
                            })
                        return Promise.resolve({
                          schemaVersion: 1,
                          operation: command.operation,
                          requestId: command.requestId,
                          ok: false,
                          error: {
                            code: 'unsupported_capability',
                            retryable: false,
                            message: 'Unavailable in Sandbox',
                          },
                        })
                      },
                    }
                    return (
                      <FileSourceControlSlot
                        panes={panesOfSide('left')}
                        visiblePane={filesPane()}
                        runtime={runtime}
                        manageFileEntries={false}
                        splitEditor={false}
                        indexOnly
                        allowStagedCommit={peer().access === 'full'}
                        stageFiles={peer().access === 'full'}
                        changeGuestIndex={
                          inSandbox()
                            ? async (request) => {
                                const context = guestContext()
                                if (
                                  selectedPeer()?.leafId !== leafId ||
                                  peer().access !== 'full' ||
                                  context?.state !== 'ready' ||
                                  context.sessionId !== peer().session.id ||
                                  observedGuestIndex?.context !== context ||
                                  observedGuestIndex.status.worktreeId !== request.worktreeId ||
                                  observedGuestIndex.status.indexSha !== request.expectedIndexSha ||
                                  (observedGuestIndex.status.headSha ?? 'unborn') !==
                                    request.expectedHeadSha ||
                                  (observedGuestIndex.status.headRef ?? '') !==
                                    request.expectedHeadRef
                                )
                                  throw new Error('Refresh the Sandbox session and try again.')
                                await guest.gitIndex(context.sessionId, context.generation, request)
                              }
                            : undefined
                        }
                        runtimeSessionId={peer().session.id}
                        sessionWorktreeId={peer().session.worktreeId}
                        sessionToolLabel={(tool) => {
                          if (peer().access !== 'full')
                            return 'Full access is required to browse this machine’s files.'
                          if (!peer().session.executionMode)
                            return 'Files are unavailable until this session’s execution mode is known.'
                          if (restartingGuest()) return 'Restarting the sandbox…'
                          const context = guestContext()
                          if (inSandbox() && context) {
                            const availability = sessionToolAvailability(context, tool, authority())
                            if (availability.state === 'unavailable') return availability.label
                          }
                          return undefined
                        }}
                        sessionToolAction={() => {
                          const context = guestContext()
                          if (
                            context?.mode !== 'sandbox' ||
                            context.state !== 'stopped' ||
                            peer().access !== 'full' ||
                            restartingGuest()
                          )
                            return undefined
                          return { label: 'Restart', run: () => void restartPeerGuest(context) }
                        }}
                        guestPending={inSandbox() && !guestPath()}
                        guestPath={guestPath()}
                        location={undefined}
                        scope={initial.scope}
                        openPath={activePeerFile()?.file.relativePath}
                        followFolder={undefined}
                        externalOpen={undefined}
                        capabilityOf={capabilityOf}
                        onShow={(pane) => {
                          if (pane === 'files' || pane === 'source_control')
                            setFilesSection({ pane })
                          showPane(pane)
                        }}
                        onOpenFile={(file) => {
                          if (activePeerFile()?.file.relativePath === file.relativePath) return
                          const context = guestContext()
                          if (inSandbox() && context?.state !== 'ready') return
                          const guestStillCurrent =
                            context?.state === 'ready'
                              ? () =>
                                  selectedPeer()?.leafId === leafId && guestContext() === context
                              : undefined
                          const fileRuntime: DevRuntimeService =
                            context?.state === 'ready' && guestStillCurrent
                              ? {
                                  ...runtime,
                                  execute: (command) => {
                                    if (command.operation !== 'dev.files.write')
                                      return runtime.execute(command)
                                    if (guestStillCurrent() && peer().access === 'full')
                                      return guest.save(
                                        command,
                                        context.sessionId,
                                        context.generation
                                      )
                                    return Promise.resolve({
                                      schemaVersion: 1,
                                      requestId: command.requestId,
                                      operation: command.operation,
                                      ok: false,
                                      error: {
                                        code: 'stale_generation',
                                        retryable: false,
                                        message:
                                          'Reopen the file from the current Sandbox session.',
                                      },
                                    })
                                  },
                                }
                              : runtime
                          changePeerFile(() =>
                            setPeerFile({
                              leafId,
                              file,
                              runtime: fileRuntime,
                              ...(guestStillCurrent ? { guestStillCurrent } : {}),
                            })
                          )
                        }}
                        onCollapse={() => setFilesSection({ open: false })}
                        parts={fileSourceControlParts}
                      />
                    )
                  }}
                </Show>
              </Loading>
            </Show>
          }
          pickFolder={props.pickFolder}
          openInEditor={props.openInEditor}
          openInTerminal={props.openInTerminal}
          openInNewWindow={props.openInNewWindow}
          onSelectSession={selectSession}
          pendingStarts={fixtureMode() ? undefined : pendingStarts}
          selectedLocationId={selectedLocation()?.leafId}
          onSelectLocation={(location) => {
            if (!location) {
              setSelectedLocation(undefined)
              return
            }
            changePeerFile(() => {
              setPeerFile(undefined)
              setSelectedPeer(undefined)
              setSelectedLocation(location)
            })
          }}
          selectedPeerLeafId={selectedPeer()?.leafId}
          onSelectPeer={(peer) => {
            if (peer?.leafId === selectedPeer()?.leafId) {
              setSelectedPeer(peer)
              return
            }
            if (!peer && peerFileDirty()) return
            changePeerFile(() => {
              setPeerFile(undefined)
              setSelectedPeer(peer)
            })
          }}
          onBindingsChanged={() => loadProjection()}
          {...(fixtureMode() ? {} : { onWakeSession: wakeFromSidebar })}
          onSelectedLeafChange={setSelectedBreadcrumb}
          announce={setAnnouncement}
          registerAddProject={(open) => {
            openAddProjectPanel = open
          }}
          registerNewWorktree={(open) => {
            openNewWorktree = open
          }}
          registerProjectActions={(open) => {
            openProjectActions = open
          }}
          registerNewSession={(open) => {
            openNewSessionPanel = open
          }}
          sessionTabs={devSessionTabsOn() && !fixtureMode()}
          sessionTabsMount={devSessionTabsOn() ? sessionTabsMount() : undefined}
          registerSessionTabs={(api) => {
            sessionTabs = api
          }}
          onProjectCheckoutChange={setProjectCheckoutId}
          onBrowseCheckoutChange={setBrowseCheckoutId}
        />

        <div class="dev-center-column">
          <Show when={!props.toolbarMount && devSessionTabsOn() && !fixtureMode()}>
            <div class="dev-session-tabs-mount" ref={setSessionTabsMount} />
          </Show>
          <section
            class="dev-center"
            data-center-empty={centerShowsNoTerminal() ? '' : undefined}
            id="dev-center"
            aria-label="Developer workspace panes"
            tabindex={-1}
          >
            <Show
              when={(() => {
                const state = runtimeState()
                if (state.status !== 'unavailable') return undefined
                if (state.waitingForDisk) return 'disk_full' as const
                if (state.reason === 'corrupt_state' || state.reason === 'unsupported_version')
                  return state.reason
                return state.keyringProblem
              })()}
              keyed
            >
              {(problem) => (
                <Loading fallback={null}>
                  <KeyringNotice problem={problem} />
                </Loading>
              )}
            </Show>
            <Show when={selectedWakeState()}>
              {(state) => (
                <Loading fallback={null}>
                  <SessionWakeNotice
                    state={state()}
                    onWake={() => void wakeSessionNow(selectedSession())}
                    onStartFresh={() => void wakeSessionNow(selectedSession(), true)}
                  />
                </Loading>
              )}
            </Show>
            <Show
              when={selectedPeer()}
              fallback={
                <Show
                  when={selectedLocation()}
                  fallback={
                    <Show when={!centerLoading()} fallback={<LoadingBar label="Loading Dev" />}>
                      <Show when={!centerHasNoSession()} fallback={centerPlaceholder()}>
                        <>
                          <div
                            ref={(element) => {
                              centerPanes = element
                              element.addEventListener('click', typeInClickedPane)
                            }}
                            class="dev-center-panes"
                          >
                            <Loading
                              fallback={
                                <LoadingIndicator class="h-full" label="Loading workspace panes" />
                              }
                            >
                              <DevLayoutView
                                state={gridLayout()}
                                floating={floatingLeaf()}
                                paneActions={paneActionHandlers}
                                unavailable={runtimeState().status === 'unavailable'}
                                renderTerminalLeaf={(leaf) => {
                                  if (import.meta.env.DEV && FixtureTerminalPane && fixtureMode())
                                    return (
                                      <Loading
                                        fallback={
                                          <LoadingIndicator label="Loading test terminal" />
                                        }
                                      >
                                        <FixtureTerminalPane
                                          connect={createFixtureTerminalConnect()}
                                          fromSequence="0"
                                          subscribeToObservations={fixtureTerminalObservations}
                                          write={() => true}
                                          worktreeLabel="Example project"
                                        />
                                      </Loading>
                                    )

                                  return (
                                    <AgentPaneSurface
                                      chat={
                                        agentLeafId() === leaf.id
                                          ? chatTarget()
                                          : paneChatTarget(leaf)
                                      }
                                      renderChat={(target) => props.renderSessionChat?.(target)}
                                      contributions={
                                        <Show
                                          when={agentLeafId() === leaf.id && agentPaneTarget()}
                                          keyed
                                        >
                                          {(target) => props.renderAgentPane?.(target)}
                                        </Show>
                                      }
                                    >
                                      {renderRuntimeTerminalLeaf(leaf)}
                                    </AgentPaneSurface>
                                  )
                                }}
                                renderEditorLeaf={(leaf) => {
                                  // Only "is anything open here" re-runs this; the deck follows its tabs
                                  // itself, so a tab change never re-mounts the open editors.
                                  if (!editorPaneOpen(leaf.id)) return undefined
                                  const scope = props.runtime.preferenceScope?.()
                                  if (!scope) return undefined
                                  const update = (
                                    change: (tabs: EditorTabsState) => EditorTabsState
                                  ) =>
                                    setEditorPanes((state) =>
                                      updateEditorPane(state, leaf.id, change)
                                    )
                                  return (
                                    <Loading fallback={<LoadingIndicator label="Loading editor" />}>
                                      <EditorDeck
                                        runtime={props.runtime}
                                        guestRuntime={guestEditorRuntime}
                                        state={editorPaneTabs(editorPanes(), leaf.id)}
                                        sessionId={layoutSessionId()}
                                        onActivate={(key) =>
                                          update((tabs) => activateEditorTab(tabs, key))
                                        }
                                        onPin={(key) => update((tabs) => pinEditorTab(tabs, key))}
                                        onClose={(key) =>
                                          update((tabs) => closeEditorTab(tabs, key))
                                        }
                                        onDirtyChange={(key, dirty) =>
                                          update((tabs) => setEditorTabDirty(tabs, key, dirty))
                                        }
                                      />
                                    </Loading>
                                  )
                                }}
                                onClose={closeLeaf}
                                onRenamePane={setRenamingPaneId}
                                // Beside a shell, its name; beside an app, its window title's
                                // part (the file open in Neovim, an agent's task).
                                paneDetail={(leaf) => {
                                  if (leaf.pane !== 'terminal') return undefined
                                  const terminalId = paneTerminalId(leaf)
                                  return runningTerminalProgram(terminalId)
                                    ? runningTerminalDetail(terminalId)
                                    : terminalShellName(terminalId)
                                }}
                                // The pane is named for what runs in it: its agent, else the TUI
                                // or CLI app (lazygit, btop, Neovim) with that app's mark.
                                // A session launched as a harness is named for it whatever its
                                // terminal's foreground says (a structured lane runs a shell).
                                paneAgent={(leaf) =>
                                  leaf.pane === 'terminal'
                                    ? (runningTerminalProgram(paneTerminalId(leaf)) ??
                                      sessionHarnessAgent(selectedSession() || undefined))
                                    : undefined
                                }
                                paneNeedsYou={(leaf) => isAgentPane(leaf) && sessionNeedsYou()}
                                onFocus={(leafId) => {
                                  updateLayout((state) => focusPane(state, leafId))
                                  seePane(leafId)
                                }}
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
                                  focusPaneElement(leafId, { typing: true })
                                  setAnnouncement('Pane moved')
                                }}
                              />
                            </Loading>
                          </div>
                        </>
                      </Show>
                    </Show>
                  }
                >
                  {(location) => (
                    <Loading fallback={<LoadingIndicator label="Loading terminal" />}>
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
                    </Loading>
                  )}
                </Show>
              }
            >
              {(peer) => (
                <Loading fallback={<LoadingIndicator label="Loading terminal" />}>
                  <Show
                    when={activePeerFile()}
                    keyed
                    fallback={
                      <PeerSessionPane
                        runtime={props.runtime}
                        target={peer()}
                        capabilityStatus={capabilitySnapshotStatus()}
                      />
                    }
                  >
                    {({ file, runtime, guestStillCurrent, unsaved }) => (
                      <PeerFileEditor
                        runtime={runtime}
                        worktree={{
                          worktreeId: file.worktreeId,
                          generation: file.generation,
                          rootIdentity: file.rootIdentity,
                        }}
                        relativePath={file.relativePath}
                        identity={file.identity}
                        machineLabel={peer().machineTitle}
                        maxInlineWriteBytes={PEER_FILE_MAX_WRITE_BYTES}
                        requireContentIdentity={guestStillCurrent !== undefined}
                        restoreUnsaved={unsaved}
                        onMoved={renamePeerFile}
                        onDirtyChange={setPeerFileDirty}
                        onClose={() => changePeerFile(() => setPeerFile(undefined))}
                      />
                    )}
                  </Show>
                </Loading>
              )}
            </Show>
          </section>
        </div>

        <Show when={!props.utilityHostOwnedByShell && visiblePaneOf('right')}>
          <Loading fallback={<LoadingIndicator label="Loading workspace utilities" />}>
            <SharedDevUtilityHost
              owner={utilityOwner}
              restoreFocusRef={() => rightUtilityOpener}
              onOpenSession={(target) =>
                target.agent
                  ? requestDevSessionOpen(target)
                  : selectSession(target.projectId, target.runtimeSessionId)
              }
            />
          </Loading>
        </Show>
      </div>
      <p class="sr-only" aria-live="polite">
        {announcement()}
      </p>
      <AlertDialog
        open={discardPeerFile() !== undefined}
        onOpenChange={(open) => {
          if (!open) setDiscardPeerFile(undefined)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Discard unsaved changes?</AlertDialogTitle>
            <AlertDialogDescription>{peerFile()?.file.relativePath}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel as={Button} type="button" variant="outline">
              Keep editing
            </AlertDialogCancel>
            <AlertDialogAction
              as={Button}
              type="button"
              variant="destructive"
              onClick={() => {
                const pending = discardPeerFile()
                setDiscardPeerFile(undefined)
                setPeerFileDirty(false)
                pending?.run()
              }}
            >
              Discard changes
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <Show when={leafById(renamingPaneId())}>
        {(leaf) => (
          <Loading>
            <DevNameDialog
              title={`Rename ${paneTitle(leaf())}`}
              description="Shown on this pane. Leave it empty to name it Terminal again."
              label="Pane name"
              initialValue={leaf().title ?? ''}
              confirmLabel="Rename"
              allowEmpty
              maxLength={PANE_TITLE_MAX_LENGTH}
              onSubmit={async (title) => renamePane(leaf().id, title)}
              onClose={() => {
                const leafId = leaf().id
                setRenamingPaneId(undefined)
                focusPaneElement(leafId, { typing: true })
              }}
            />
          </Loading>
        )}
      </Show>
      <Show when={pendingClose()} keyed>
        {(pending) => (
          <Loading>
            <CloseRunningPanes
              panes={pending.panes}
              anchor={pending.anchor}
              onShow={showRunningPane}
              onCancel={() => setPendingClose(undefined)}
              onClose={() => {
                setPendingClose(undefined)
                pending.run()
              }}
            />
          </Loading>
        )}
      </Show>
    </main>
  )
}
