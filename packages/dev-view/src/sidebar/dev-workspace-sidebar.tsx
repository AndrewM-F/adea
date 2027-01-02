/*
 * The Dev contextual sidebar (ADR 0011): the shared `WorkspaceNav` accordion,
 * Dev adapter, inside the shared resizable `WorkspaceSidebar` shell. The active
 * workspace lists its cloud projects, each joined with its local repository
 * binding; a bound project lists its checkout and worktrees. Selecting a leaf
 * opens that worktree's most recent session (starting one when it has none).
 * The sidebar lists only the selected workspace; the top bar's switcher
 * changes which one that is.
 *
 * Runtime reads stay bounded: one scope-wide worktree list and harness-run
 * read per refresh (mount, projection change, window becoming visible, and a
 * 30s poll while visible), and one `dev.worktree.diffSummary` batch for the
 * worktree rows on screen (≤50 ids), refreshed when that set changes, when a
 * watched worktree reports a status invalidation, or on visibility — never
 * per keystroke. Mutations load on first use.
 *
 * Source control: one `dev.gitbutler.status` read per refresh says whether the Worktrees switch is
 * on. OFF (GitButler mode) lists each project's main checkout and its sessions, each on its own
 * GitButler branch, and "New session" starts a session in the main checkout; ON lists worktrees
 * and offers the New worktree popover (also on ⌘⇧N). Adding the first git repository offers the
 * GitButler consent card (loaded on demand) when GitButler is missing.
 */
import { dismissNotice, notifyError, notifySuccess } from '@adea-ai/app-ui/lib/notify'
import { displayBranch } from '../branch-name'
import { cn } from '@adea-ai/app-ui/lib/utils'
import { useWorkspaceState, workspaceStore } from '@adea-ai/state'
import type { Scope } from '@adea-ai/types/dev-runtime'
import { writeClipboardText } from '@adea-ai/ui/lib/clipboard'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Kbd, KbdGroup, platformModifierKey } from '@adea-ai/ui/components/ui/kbd'
import { PopoverTrigger } from '@adea-ai/ui/components/ui/popover'
import { toast } from '@adea-ai/ui/components/ui/toast'
import type { GitButlerState } from '@adea-ai/types/dev-runtime'
import { GitBranchPlus } from '@lucide/solid'
import {
  createViewAdapter,
  type NavMenuChoice,
  type NavMenuItem,
  type NavMenuItemId,
  type ViewAdapter,
} from '@adea-ai/workspace-nav/adapters'
import { DEFAULT_PROJECT_ICON_KEY } from '@adea-ai/workspace-nav/project-identity-fields'
import {
  leafStatusLabel,
  stabilizeNavTree,
  type NavHost,
  type NavLeaf,
  type NavProject,
  type NavTree,
} from '@adea-ai/workspace-nav/model'
import { WorkspaceSidebar } from '@adea-ai/workspace-nav/workspace-sidebar'
import { NavLeafTree, type NavLeafTreeProps } from '@adea-ai/workspace-nav/nav-leaf-tree'
import { WorkspaceNav } from '@adea-ai/workspace-nav/workspace-nav'
import { FileTypeIcon } from '../file-icons/file-icon'
import {
  For,
  Show,
  Loading,
  children,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  onSettled,
  untrack,
  type Component,
} from 'solid-js'
import { focusWhenDrawn } from '@adea-ai/app-ui/lib/focus-when-drawn'
import { lazy } from '@adea-ai/app-ui/lib/lazy-surface'
import { type JSX } from '@solidjs/web'
import { Portal } from '@solidjs/web'

import type { GitButlerClient } from '../gitbutler/client'
import type { DevProjectNames, DevRuntimeService } from '../platform'
import { createLatest, createPageVisible, createPoll } from '../polling'
import { followShortcuts, shortcutAria } from '../shortcut-tooltip'
import { effectiveShortcuts, shortcutRows } from '../shortcuts'
import { openInFileManagerLabel, revealInFileManagerLabel } from './file-manager-label'
import type { DevCleanupPlan, MachineFolderRef, MachineFolderTerminal } from './dev-nav-actions'
import type { ProjectAddStarted, ProjectCreateOptions } from './project-picker'
import { withPendingProjects, type DevPendingStarts } from './pending-starts'
import { startDevTiming } from './start-timing'
import { localOsName, navHostOf, resolveHostDisplay } from '../machines/host-display'
import { HostKindIcon } from '@adea-ai/workspace-nav/host-mark'
import {
  LOCAL_FOLDER_HOST_ID,
  sshFolderHostId,
  type FolderHostId,
} from '@adea-ai/types/machine-host'
import type { MachinePrerequisiteSnapshot } from '@adea-ai/types/machine-prerequisites'
import {
  buildDevNavSource,
  fixtureRuns,
  isSessionLeafId,
  leafIdForSession,
  machineFolderLeaf,
  machineProjectId,
  peerProjectId,
  peerSessionLeafId,
  sessionForLeaf,
  sessionLeafId,
  visibleDiffWorktreeIds,
  withWorktreesKept,
  type DevNavBinding,
  type DevNavCloudProject,
  type DevNavLocation,
  type DevNavLocationTarget,
  type DevNavPeer,
  type DevNavPeerTarget,
  type DevNavProjectFolder,
  type DevNavSource,
  type DevNavRun,
  type DevNavTerminal,
  type DevNavWorkspaceInput,
  type DevNavWorktreeRecord,
} from './dev-nav-model'
import {
  listDevHarnessRuns,
  listDevLocations,
  listDevPeers,
  listDevProjectFolders,
  listDevTerminals,
  listDevWorktrees,
  readDevDiffSummaries,
  readDevMachineStates,
  withMachineStatus,
} from './dev-nav-runtime'
import {
  SIDEBAR_MACHINE_STATUS_POLL_MS,
  createMachineStatusPoll,
  machineStatusFor,
} from '../machines/machine-status'
import type { TaskLifecycleState, WorkspaceAccent } from '@adea-ai/types'
import { NewWorktreePopover, type NewWorktreeRequest } from './new-worktree-popover'
import { suggestWorktreeName } from './worktree-name'
import { SidebarSplit } from './sidebar-split'
import { isSleepCandidate, sleepCandidateFor } from '../sleep/sleep-planner'
import type {
  SessionGroup,
  SessionGroupMember,
  SessionGroupProject,
} from '@adea-ai/types/dev-runtime'
import type { SessionGroupFields } from '../groups/session-groups-client'
import type { GroupRowsProps } from '../groups/session-groups-section'
import {
  groupedRows,
  holdsEntry,
  listsProject,
  memberFor,
  memberKey,
  memberPeerMachine,
  peerGroupProject,
  reorderedGroups,
  withEntry,
  withoutEntry,
  type GroupEntry,
  type GroupRows,
} from '../groups/session-groups-model'
import { DevSessionTabs, type DevSessionTab, type DevSessionTabPane } from './session-tabs'
import { createTabOrder } from './tab-order'
import { ExecutionModeMark, type ExecutionModeDescription } from '../execution-mode'
import { NewSessionMenu, type NewSessionModeMenu } from './new-session-menu'
import { ProjectLocationIcon } from './project-location-icon'
import { clampProjectName } from './project-picker-model'
import { isCustomProjectIcon, projectInstanceRowId } from '@adea-ai/types/project-binding'
import { newLockedReview, newSessionExecution, sessionTabMode } from './session-execution'
import { openMachineSettings } from '../machines/machine-settings-target'
import { sidebarMachineIds, workspaceMachines } from '../machines/workspace-machines'
import {
  EXECUTION_MODE_LABELS,
  EXECUTION_MODES,
  type ExecutionMode,
  type SessionAccess,
} from '@adea-ai/types/execution-mode'
import { LOCKED_REVIEW_LABEL } from '@adea-ai/types/locked-review'
import {
  chosenStartFolder,
  folderName,
  projectStartFolders,
  readNewSessionFolder,
  writeNewSessionFolder,
  type DevStartFolder,
} from './start-folders'
import { cliAgentNamed, commandProgramName, type CliAgent } from '../terminal/agents'
import {
  reportSessionHarnesses,
  runningInSession,
  runningSessionAgent,
  runningTerminalAgent,
  runningTerminalCommand,
  runningTerminalDetail,
  runningTerminalProgram,
  sessionHarnessAgent,
} from '../terminal/running-agents'
import { terminalShellName } from '../terminal/terminal-shells'
import { needsYouUnseen, openNeedsYouReporter, reportNeedsYou } from '../layout/needs-you'
import type { RunningPane } from '../layout/close-running-panes'
import { requestDevSessionOpen } from '../layout/open-request'
import { sessionPanes } from '../layout/session-panes'
import { devSessionTabsOn } from '../layout/session-layout'
import {
  applyDevNavMarks,
  clearDevNavUnread,
  readDevNavMarks,
  setDevNavMark,
  writeDevNavMarks,
  type DevNavMarks,
} from './nav-marks'
import { onGitButlerState } from '../gitbutler/state-events'
import { onPrerequisiteReport } from '../prerequisites/report-events'
import {
  cachedGitButlerState,
  knownWorktreeMode,
  rememberGitButlerState,
} from '../gitbutler/worktree-mode'
import { gitButlerUpdateNeeded } from '../gitbutler/update-needed'
import {
  EMPTY_FOCUS_HISTORY,
  focusBackTarget,
  noteFocus,
  type FocusHistory,
} from '../layout/focus-history'
import type { DevWindowTarget } from '../open-window'

const DevNameDialog = lazy(
  () => import('./dev-nav-dialogs').then((module) => ({ default: module.DevNameDialog })),
  { dismiss: (props) => props.onClose() }
)
const DevConfirmDialog = lazy(
  () => import('./dev-nav-dialogs').then((module) => ({ default: module.DevConfirmDialog })),
  { dismiss: (props) => props.onClose() }
)
const CloseRunningPanes = lazy(
  () => import('./dev-nav-dialogs').then((module) => ({ default: module.CloseRunningPanes })),
  { dismiss: (props) => props.onCancel() }
)
const DevSecretFilesDialog = lazy(
  () => import('./dev-nav-dialogs').then((module) => ({ default: module.DevSecretFilesDialog })),
  {
    // Whoever asked waits for an answer, also when the question could not be shown.
    dismiss: (props) => {
      props.onAnswer(undefined)
      props.onClose()
    },
  }
)
const ProjectPicker = lazy(
  () => import('./project-picker').then((module) => ({ default: module.ProjectPicker })),
  { dismiss: (props) => props.onClose() }
)
const DevProjectSettingsDialog = lazy(
  () =>
    import('./dev-nav-dialogs').then((module) => ({ default: module.DevProjectSettingsDialog })),
  { dismiss: (props) => props.onClose() }
)
const PlacementDialog = lazy(
  () => import('./placement-dialog').then((module) => ({ default: module.PeerPlacementDialog })),
  { dismiss: (props) => props.onClose() }
)
const AddFolderDialog = lazy(
  () => import('./add-folder-dialog').then((module) => ({ default: module.AddFolderDialog })),
  { dismiss: (props) => props.onClose() }
)
const ProjectActionsDialog = lazy(
  () =>
    import('../project-actions/project-actions-dialog').then((module) => ({
      default: module.ProjectActionsDialog,
    })),
  { dismiss: (props) => props.onClose() }
)
const TaskFoldersDialog = lazy(
  () =>
    import('../task-folders/task-folders-dialog').then((module) => ({
      default: module.TaskFoldersDialog,
    })),
  { dismiss: (props) => props.onClose() }
)
const GitButlerConsentCard = lazy(
  () =>
    import('../gitbutler/consent-card').then((module) => ({
      default: module.GitButlerConsentCard,
    })),
  { dismiss: (props) => props.onClose() }
)
const loadActions = () => import('./dev-nav-actions')
const loadSleepActions = () => import('../sleep/sleep-actions')
const loadGroupsClient = () => import('../groups/session-groups-client')
const SessionGroupsSection = lazy(() =>
  import('../groups/session-groups-section').then((module) => ({
    default: module.SessionGroupsSection,
  }))
)
/** Why Sleep is shown disabled: the agent is in a turn (adea#394). */
const SLEEP_BUSY_TOOLTIP = 'Agent is busy'
/** A menu opened again within this long reuses the run list the last one read. */
const MENU_RUNS_REREAD_MS = 1_000

/** A host refusal of a sleep that a turn started in between explains: the agent is busy. */
function sleepRefusedBusy(result: Readonly<{ code?: string; message: string }>): boolean {
  return result.code === 'stale_version' || /not finished its turn|still busy/.test(result.message)
}

/** The Add to group submenu's last entry: a new group named in a dialog, holding what was added. */
const NEW_GROUP_CHOICE = 'new-group'
const loadSelectedTerminal = () => import('../terminal/selected-terminal')
/** How long a project's worktree preparation ask stands before selecting it asks again. */
const PREPARE_AGAIN_MS = 60_000
// The GitButler client decodes with the runtime type module; it loads on the first status read so
// the eager sidebar does not carry it.
const loadGitButlerClient = () => import('../gitbutler/client')

/** Set once "Using your GitButler" has been shown on this device. */
const USING_GITBUTLER_TOAST_KEY = 'adea:gitbutler:using-toast-shown'
let usingGitButlerToastShown = false

function claimUsingGitButlerToast(): boolean {
  if (usingGitButlerToastShown) return false
  usingGitButlerToastShown = true
  try {
    if (globalThis.localStorage?.getItem(USING_GITBUTLER_TOAST_KEY)) return false
    globalThis.localStorage?.setItem(USING_GITBUTLER_TOAST_KEY, '1')
  } catch {
    // Storage may be unavailable; the module flag still keeps it to once per page.
  }
  return true
}

/** The New worktree chord as the person has it bound (⌘⇧N by default). */
function newWorktreeChord() {
  return effectiveShortcuts().filter((entry) => entry.id === 'dev.new-worktree')
}

function newWorktreeKeys(): readonly string[] {
  followShortcuts()
  return shortcutRows(newWorktreeChord(), platformModifierKey()).at(0)?.keys ?? []
}

function newWorktreeAriaKeys(): string | undefined {
  return shortcutAria('dev.new-worktree')
}

/** Leaf status follows harness runs and terminal agent reports; the poll stops while hidden. */
const DEV_NAV_POLL_MS = 30_000
/** The Add project palette names an account or paired machine's source with this prefix. */
const PEER_SOURCE_PREFIX = 'peer:'

/** What an account or paired machine is called: the person's nickname for it, else its name. */
const peerTitle = (peer: Readonly<{ name: string; nickname?: string }>) =>
  peer.nickname?.trim() || peer.name
const DIFF_INVALIDATION_DEBOUNCE_MS = 500
/** How long a project's first session start blocks a second one before its session lists. */
const FIRST_SESSION_GUARD_MS = 10_000
/** How often a session start reads the worktree list for a checkout that is not listed yet. */
const CHECKOUT_READS = 6
const CHECKOUT_RETRY_MS = 250

/**
 * What the host that owns the cloud workspace hands the Dev sidebar: the
 * active workspace, its project list and the cloud mutations. Every field is
 * optional so a direct integration (or a fixture) mounts the sidebar with
 * runtime data only.
 */
export type DevWorkspaceNavHost = Readonly<{
  activeWorkspaceId?: string
  activeWorkspaceName?: string
  workspaces?: readonly DevNavWorkspaceInput[]
  /** The active workspace's cloud projects; undefined until the list settles. */
  projects?: readonly DevNavCloudProject[]
  /** Linked cloud task lifecycles by task id (in review shows on the leaf). */
  taskStates?: ReadonlyMap<string, TaskLifecycleState>
  /**
   * Create a cloud project and resolve its id; the repository step binds it. With `options.id`
   * the project takes that client-minted id, so the local bind runs beside the create.
   */
  onCreateProject?: (name: string, options?: ProjectCreateOptions) => Promise<string>
  /** Save a project's shared identity: its name, icon and icon colour. */
  onUpdateProject?: (
    projectId: string,
    update: Readonly<{
      name?: string
      iconKey?: string
      accent?: WorkspaceAccent | null
    }>
  ) => Promise<void>
  /** Record on the cloud project whether a repository backs it. */
  onSetProjectSource?: (projectId: string, sourceKind: 'none' | 'repository') => Promise<void>
  onArchiveProject?: (projectId: string) => Promise<void>
  /** Soft delete: the project leaves every listing and its id is never reused. */
  onDeleteProject?: (projectId: string) => Promise<void>
  onShareProject?: (projectId: string) => void
}>

export type DevWorkspaceSidebarProps = Readonly<{
  runtime: DevRuntimeService
  /**
   * The person's chosen code editor, when the host has one (desktop). While it returns an editor
   * the worktree menu offers "Open in <label>" beside Open in Finder.
   */
  openInEditor?: () => Readonly<{ id: string; label: string }> | undefined
  /**
   * The person's chosen terminal app, when the host has one (desktop). While it returns a terminal
   * the worktree menu offers "Open in <label>" beside Open in Finder.
   */
  openInTerminal?: () => Readonly<{ id: string; label: string }> | undefined
  /**
   * Shows a project or session in a native window of its own, when the host can (desktop). While
   * present, project and session menus offer "Open in new window".
   */
  openInNewWindow?: (target: DevWindowTarget) => void
  /** The bound runtime scope; absent in fixture mode and while unavailable. */
  scope?: Scope
  /** E2E/development fixtures: no runtime reads, statuses from session badges. */
  fixture?: boolean
  bindings: readonly DevNavBinding[]
  /**
   * False until the runtime's project register has been read. Before that every cloud project
   * looks like one without code on this device, so New session waits for the read instead of
   * offering to add code.
   */
  bindingsLoaded?: boolean
  host?: DevWorkspaceNavHost
  projectNames?: DevProjectNames
  selectedProjectId: string
  selectedSessionId: string
  compactOpen: boolean
  onOpenChange: (open: boolean) => void
  wideViewportAtLoad: boolean
  restoreFocusRef?: () => HTMLElement | undefined
  /** The navigation landmark's name inside the sidebar. */
  navigationLabel?: string
  /** Dev-only status line above the tree (runtime unavailable). */
  status?: JSX.Element
  /**
   * The Files / Source control section under Projects. The sidebar splits between the two (the
   * divider drags and the split is kept); without it Projects fills the sidebar.
   */
  filesPanel?: JSX.Element
  /** What stays of the Files section while it is minimized: its bar, at the sidebar's foot. */
  filesCollapsedBar?: JSX.Element
  /**
   * Select a session (or only a project when the leaf has none). `created` marks a session the
   * sidebar just started, which opens its first terminal straight away.
   */
  /** Whether a Sandbox session's sandbox is known to be stopped (its row then offers Restart). */
  sandboxStopped?: (sessionId: string) => boolean
  /** Starts a stopped Sandbox session's sandbox again. */
  onRestartSandbox?: (sessionId: string) => void
  /** A Sandbox session's working folder in its guest, once its sandbox was read ready. */
  sandboxGuestPath?: (sessionId: string) => string | undefined
  onSelectSession: (
    projectId: string,
    sessionId: string | null,
    options?: Readonly<{
      created?: boolean
      /** A session just created: what its pane and first terminal need before it is listed. */
      session?: Readonly<{
        worktreeId: string
        repoId: string
        generation: number
        executionMode?: ExecutionMode
        access?: SessionAccess
      }>
    }>
  ) => void
  /**
   * The entry's record of projects being added and sessions being started, which it draws and
   * selects before the runtime and the workspace service list them. Absent in fixtures.
   */
  pendingStarts?: DevPendingStarts
  /** The approved folder on a machine the person opened instead of a session; undefined clears it. */
  selectedLocationId?: string | undefined
  onSelectLocation?: (target: DevNavLocationTarget | undefined) => void
  /** The session on a directly controlled machine the person opened (adea#315). */
  selectedPeerLeafId?: string | undefined
  onSelectPeer?: (target: DevNavPeerTarget | undefined) => void
  /** The register changed (import, unbind, new session): reload the projection. */
  onBindingsChanged: () => void | Promise<void>
  /**
   * Wakes a sleeping session (adea#394): the session's agent reopens its conversation, and the
   * session is shown. Absent where sessions cannot sleep.
   */
  onWakeSession?: (runtimeSessionId: string) => void
  /** The selected leaf's project and checked-out branch, for the top bar. */
  onSelectedLeafChange?: (
    leaf: Readonly<{ projectId: string; projectName: string; branch?: string }> | undefined
  ) => void
  announce: (message: string) => void
  /**
   * The host's native folder picker for the add surface's authorize step,
   * when the host has one; the typed path input remains the fallback.
   */
  pickFolder?: () => Promise<string | null | undefined>
  /**
   * Registers an opener so center-pane empty states can start "New project". Given an SSH
   * machine's name it opens that machine's folder step (adea#326) instead of the palette.
   */
  registerAddProject?: (open: (machine?: string) => void) => void
  /**
   * Registers the ⌘⇧N handler: it opens the New worktree popover for the selected (or first)
   * project while worktrees are on, and does nothing while they are off.
   */
  registerNewWorktree?: (open: () => void) => void
  /** Registers the Project actions shortcut: the selected worktree's (or project checkout's)
   *  repository-defined actions (adea#396). */
  registerProjectActions?: (open: () => void) => void
  /** Registers an opener so a project's empty center can start its "New session". */
  registerNewSession?: (open: (projectId: string) => void) => void
  /**
   * Where the horizontal layout's session tabs render (above the center). Absent in the vertical
   * layout, where sessions sit under their project in the sidebar.
   */
  sessionTabsMount?: HTMLElement
  /**
   * The host shows session tabs (the horizontal layout). The tabs' mount is a ref the host sets
   * after its first render; this says the layout from the first frame, so the sidebar lists only
   * projects at once instead of drawing the vertical layout's session rows until the mount lands.
   * Defaults to whether a mount is given.
   */
  sessionTabs?: boolean
  /** Registers the session tabs' keyboard moves (next, previous, go to tab N). */
  registerSessionTabs?: (api: DevSessionTabsApi) => void
  /** The selected project's main checkout, which Files shows while no session is selected. */
  onProjectCheckoutChange?: (worktreeId: string | undefined) => void
  /**
   * The checkout of a project row the person just clicked: a project is a folder, so Files shows
   * it at once, over the session's worktree, until a session or folder is opened. Undefined while
   * no project row is being browsed.
   */
  onBrowseCheckoutChange?: (worktreeId: string | undefined) => void
}>

/** The session tabs' keyboard moves; each returns false when there was nowhere to go. */
export type DevSessionTabsApi = Readonly<{
  selectNeighbor(step: 1 | -1): boolean
  selectAt(index: number): boolean
  /** Selects the tab shown before the selected one, as Hyprland's former workspace does. */
  selectLast(): boolean
  /** Closes the selected session, as its tab's close button does. */
  closeSelected(): boolean
  /** Opens the rename dialog for the selected session, where sessions can be renamed. */
  renameSelected(): boolean
}>

type PlacementReference = Readonly<{ machineId: string; projectId: string; projectName: string }>

type DialogState =
  /** Name a new group (with the session or project it was made from), or rename one (adea#397). */
  | Readonly<{ kind: 'group-name'; group?: SessionGroup; entry?: GroupEntry }>
  | Readonly<{ kind: 'group-delete'; group: SessionGroup }>
  | Readonly<{ kind: 'placement'; reference: PlacementReference; mode: ExecutionMode }>
  | Readonly<{
      kind: 'new-worktree'
      project: NavProject
      repoId: string
      baseRef: string
      /** Other bases the popover offers after `baseRef`. */
      baseRefs?: readonly string[]
    }>
  | Readonly<{
      /** The secret-like files a new worktree could copy: the person ticks the ones to copy. */
      kind: 'secret-files'
      paths: readonly string[]
      answer: (chosen: readonly string[] | undefined) => void
    }>
  | Readonly<{
      kind: 'rename-worktree'
      record: DevNavWorktreeRecord
      label: string
    }>
  | Readonly<{
      kind: 'archive-worktree'
      record: DevNavWorktreeRecord
      label: string
    }>
  | Readonly<{
      kind: 'delete-worktree'
      record: DevNavWorktreeRecord
      label: string
      plan: DevCleanupPlan
    }>
  | Readonly<{
      /** A closed tab's worktree with uncommitted changes (or changes that could not be read). */
      kind: 'delete-closed-worktree'
      leafId: string
      record: DevNavWorktreeRecord
      label: string
      sessions: readonly Readonly<{ id: string; generation: number }>[]
      changes: boolean | undefined
    }>
  | Readonly<{
      kind: 'archive-project' | 'delete-project'
      projectId: string
      name: string
    }>
  | Readonly<{
      kind: 'rename-session'
      session: DevNavSessionRef
      label: string
      /** The session's leaf, whose tab keeps a name the person gives it. */
      leafId: string
    }>
  | Readonly<{ kind: 'archive-sessions'; projectId: string; name: string }>
  | Readonly<{
      kind: 'remove-folder'
      projectId: string
      projectName: string
      folderId: string
      folderName: string
      /** The machine the folder stays on: "This computer" or the machine's name. */
      where: string
      /** The folder's row. */
      leafId: string
      /** A folder on this computer, one of the project's repository bindings. */
      local: boolean
    }>
  | Readonly<{ kind: 'project-settings'; projectId: string; name: string }>
  | Readonly<{
      kind: 'add-repository'
      projectId: string
      name: string
      path?: string
    }>
  | Readonly<{ kind: 'new-project' }>
  | Readonly<{ kind: 'add-folder'; projectId: string; name: string }>
  /** A new project on another machine, from the Add project palette's machine sources. */
  | Readonly<{ kind: 'add-project-machine'; machine: string }>
  /** A new project in a folder on one of the person's account or paired machines. */
  | Readonly<{ kind: 'add-project-peer'; machineId: string }>

/** What a session action needs from a session row: its id, generation and current title. */
type DevNavSessionRef = Readonly<{
  id: string
  generation?: number
  title: string
  worktreeId?: string
  hasActivity?: boolean
}>

/** The marks every row can carry on this device: a pin, and a manual unread mark on a leaf. */
const pinItem = (pinned: boolean | undefined): NavMenuItem =>
  pinned ? { id: 'unpin', label: 'Unpin' } : { id: 'pin', label: 'Pin' }
const unreadItem = (leaf: NavLeaf): NavMenuItem =>
  leaf.unread?.marked
    ? { id: 'mark-read', label: 'Mark as read' }
    : { id: 'mark-unread', label: 'Mark as unread' }
/** Listed so the menu keeps one shape, but the runtime cannot do it yet. */
const soon = (id: NavMenuItemId, label: string, more: Partial<NavMenuItem> = {}): NavMenuItem => ({
  id,
  label,
  disabled: true,
  hint: 'Soon',
  ...more,
})

/** Takes a row out of this device's sidebar; nothing is deleted on any machine. */
const hideItem = (): NavMenuItem => ({ id: 'hide', label: 'Remove from sidebar' })

function marksStorage(): Storage | undefined {
  try {
    return globalThis.localStorage
  } catch {
    return undefined
  }
}

/** A Dev deep link to a leaf's session (or its project when it has none). */
function leafLink(projectId: string, sessionId: string | undefined): string {
  const url = new URL(window.location.href)
  // A pop-out window's own id is not part of the link.
  url.searchParams.delete('adeaWindow')
  url.searchParams.set('view', 'dev')
  url.searchParams.set('devProject', projectId)
  if (sessionId) url.searchParams.set('devSession', sessionId)
  else url.searchParams.delete('devSession')
  return url.toString()
}

function message(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

/** Run states that no longer name a session's harness. */
const ENDED_RUN_STATES: ReadonlySet<string> = new Set([
  'completed',
  'failed',
  'cancelled',
  'disconnected',
])

/** Each session's own live harness run, named by the harness the host launched it as. */
export function sessionHarnessesOf(runs: readonly DevNavRun[]): ReadonlyMap<string, CliAgent> {
  const named = new Map<string, CliAgent>()
  for (const run of runs) {
    if (run.alongside === true || ENDED_RUN_STATES.has(run.state) || !run.harnessName) continue
    named.set(
      run.runtimeSessionId,
      cliAgentNamed(run.harnessName) ?? {
        id: run.harnessName.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
        name: run.harnessName,
      }
    )
  }
  return named
}

/** The session's tab, which the ask points at; its row in the vertical layout. */
function tabAnchor(leafId: string): Element | undefined {
  const id = CSS.escape(leafId)
  return (
    document
      .querySelector(`[data-dev-session-tab="${id}"]`)
      ?.closest('[data-dev-session-tab-wrap]') ??
    document.querySelector(`[data-leaf-id="${id}"]`) ??
    undefined
  )
}

/** Rows read from the runtime are plain JSON data: equal text means nothing to redraw. */
function samePlainRows<T>(left: readonly T[], right: readonly T[]): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  return JSON.stringify(left) === JSON.stringify(right)
}

/** Plain projection data is JSON-like: equal contents mean the rendered rows did not change. */
function samePlainValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object')
    return false
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    for (let index = 0; index < left.length; index += 1)
      if (!samePlainValue(left[index], right[index])) return false
    return true
  }
  if (left instanceof Map || right instanceof Map) {
    if (!(left instanceof Map) || !(right instanceof Map) || left.size !== right.size) return false
    const leftEntries = left.entries()
    for (const [key, value] of right) {
      const next = leftEntries.next()
      if (next.done || next.value[0] !== key || !samePlainValue(next.value[1], value)) return false
    }
    return leftEntries.next().done === true
  }
  const leftRecord = left as Record<string, unknown>
  const rightRecord = right as Record<string, unknown>
  const leftKeys = Object.keys(leftRecord)
  if (leftKeys.length !== Object.keys(rightRecord).length) return false
  for (const key of leftKeys)
    if (!Object.hasOwn(rightRecord, key) || !samePlainValue(leftRecord[key], rightRecord[key]))
      return false
  return true
}

/**
 * A rebuild that changed nothing keeps the previous nav source. Every row reads the source it
 * renders from, so a fresh object for equal data re-derived every row's leading mark, label and
 * menu on each poll and projection reload.
 */
export function sameDevNavSource(left: DevNavSource, right: DevNavSource): boolean {
  if (left === right) return true
  if (left.tree !== right.tree) return false
  return (
    samePlainValue(left.targets, right.targets) &&
    samePlainValue(left.projects, right.projects) &&
    samePlainValue(left.hiddenBindingIds, right.hiddenBindingIds) &&
    samePlainValue(left.locationTargets, right.locationTargets) &&
    samePlainValue(left.machineHosts, right.machineHosts) &&
    samePlainValue(left.peerTargets, right.peerTargets) &&
    samePlainValue(left.peerProjects, right.peerProjects) &&
    samePlainValue(left.instanceRows, right.instanceRows)
  )
}

type LeafMenuDeps = Readonly<{
  source: DevNavSource
  production: boolean
  groups: readonly SessionGroup[] | undefined
  runs: readonly DevNavRun[] | undefined
  wake: DevWorkspaceSidebarProps['onWakeSession']
  openInNewWindow: DevWorkspaceSidebarProps['openInNewWindow']
  editor: Readonly<{ id: string; label: string }> | undefined
  terminal: Readonly<{ id: string; label: string }> | undefined
  sandboxStopped: boolean
  folders: readonly DevNavProjectFolder[] | undefined
}>

const sameMenuChoice = (
  left: Readonly<{ id: string; label: string }> | undefined,
  right: Readonly<{ id: string; label: string }> | undefined
) =>
  left === right ||
  (left !== undefined && right !== undefined && left.id === right.id && left.label === right.label)

const sameLeafMenuDeps = (left: LeafMenuDeps, right: LeafMenuDeps) =>
  left.source === right.source &&
  left.production === right.production &&
  left.groups === right.groups &&
  left.runs === right.runs &&
  left.wake === right.wake &&
  left.openInNewWindow === right.openInNewWindow &&
  left.sandboxStopped === right.sandboxStopped &&
  left.folders === right.folders &&
  sameMenuChoice(left.editor, right.editor) &&
  sameMenuChoice(left.terminal, right.terminal)

function sameDiffCounts(
  left: ReadonlyMap<string, { added: number; removed: number }>,
  right: ReadonlyMap<string, { added: number; removed: number }>
): boolean {
  if (left === right) return true
  if (left.size !== right.size) return false
  for (const [id, counts] of left) {
    const other = right.get(id)
    if (!other || other.added !== counts.added || other.removed !== counts.removed) return false
  }
  return true
}

type DiffCount = { added: number; removed: number }

/**
 * The counts after a read lands. The `fresh` worktrees take the read's counts, or none when it has
 * none; with a `batch`, rows outside it drop out. Every other row keeps its counts, and the same map
 * comes back when nothing changed.
 */
export function landDiffCounts(
  current: ReadonlyMap<string, DiffCount>,
  next: ReadonlyMap<string, DiffCount>,
  fresh: readonly string[],
  batch?: ReadonlySet<string>
): ReadonlyMap<string, DiffCount> {
  const merged = new Map<string, DiffCount>()
  for (const [id, counts] of current) if (!batch || batch.has(id)) merged.set(id, counts)
  for (const id of fresh) {
    const counts = next.get(id)
    if (counts) merged.set(id, counts)
    else merged.delete(id)
  }
  return sameDiffCounts(current, merged) ? current : merged
}

/**
 * Orders the diff reads that land on the rows. A read takes the next number when it starts, and a
 * worktree takes a read's counts only if no read that started after it has set them already, so a
 * slow read cannot bring back counts that a newer read replaced.
 */
export function createDiffOrder() {
  let started = 0
  const applied = new Map<string, number>()
  return {
    start: () => ++started,
    /** The worktrees a read that started at `read` may set; they are marked as set by it. */
    claim(read: number, ids: readonly string[]): string[] {
      const fresh = ids.filter((id) => read > (applied.get(id) ?? 0))
      for (const id of fresh) applied.set(id, read)
      return fresh
    },
  }
}

/** This computer's host mark: local rows carry it once another machine is listed. */
const LOCAL_OS = localOsName(typeof navigator === 'undefined' ? undefined : navigator.platform)
const LOCAL_HOST = navHostOf(
  resolveHostDisplay({ hostId: LOCAL_FOLDER_HOST_ID, ...(LOCAL_OS ? { os: LOCAL_OS } : {}) })
)

/** A machine row's icon: the machine's kind in the row's muted tone, its off variant when unreachable. */
function MachineRowIcon(props: { host: NavHost | undefined }) {
  return (
    <span
      class={props.host?.off ? 'flex text-destructive' : 'flex text-sidebar-muted-foreground'}
      data-slot="machine-row-icon"
    >
      <HostKindIcon kind={props.host?.kind} off={props.host?.off} />
    </span>
  )
}

/** A pane's folder as a person reads it: the checkout's path joined with the shell's, `~` for home. */
/** Where a Sandbox session's panes run, under their guest folder on the tab's hover card. */
const SANDBOX_PANE_WHERE = 'Sandbox on This computer'

/** A pane's folder in a sandbox's guest: the guest path as the guest names it. */
function guestFolder(root: string | undefined, relative: string | undefined): string | undefined {
  if (!root) return undefined
  return relative ? `${root.replace(/\/+$/, '')}/${relative}` : root
}

function paneFolder(root: string | undefined, relative: string | undefined): string | undefined {
  if (!root) return relative || undefined
  const path = relative ? `${root.replace(/[\\/]+$/, '')}/${relative}` : root
  return path.replace(/^(?:\/Users|\/home)\/[^/]+(?=\/|$)/, '~')
}

export function DevWorkspaceSidebar(props: DevWorkspaceSidebarProps) {
  // The Files section arrives as an unmemoized JSX getter; resolve it once so the
  // inline panel and the mobile sheet move one instance (the tree keeps its
  // expanded folders and scroll across the crossing).
  const filesPanel = children(() => props.filesPanel)
  const filesCollapsedBar = children(() => props.filesCollapsedBar)
  // One stored width with the Chat and Virtual navigation. The variable must
  // reach the workspace frame (the Dev top bar's section alignment reads it
  // there); hosts without a frame fall back to the dev workspace root.
  // A poll that observed nothing new keeps the arrays it had, so the nav source
  // is not rebuilt every 30 s for the same rows.
  const [worktrees, setWorktrees] = createSignal<readonly DevNavWorktreeRecord[]>([], {
    equals: samePlainRows,
  })
  const [runs, setRuns] = createSignal<readonly DevNavRun[]>([], { equals: samePlainRows })
  const [runsRead, setRunsRead] = createSignal(false)
  const [navTerminals, setNavTerminals] = createSignal<readonly DevNavTerminal[]>([], {
    equals: samePlainRows,
  })
  const [listedLocations, setLocations] = createSignal<readonly DevNavLocation[]>([], {
    equals: samePlainRows,
  })
  // Each machine's connection comes from the one status every surface reads (adea#341), not from
  // this 30 s read alone: the sidebar, a folder's pane and Settings show the same state.
  const locations = createMemo(
    (): readonly DevNavLocation[] => {
      const scope = props.scope
      const listed = listedLocations()
      if (!scope) return listed
      const status = machineStatusFor(scope)
      return withMachineStatus(listed, (machine) => status.connectionOf(machine))
    },
    { equals: samePlainRows }
  )
  const [projectFolders, setProjectFolders] = createSignal<readonly DevNavProjectFolder[]>([], {
    equals: samePlainRows,
  })
  const [peers, setPeers] = createSignal<readonly DevNavPeer[]>([], { equals: samePlainRows })
  // A re-read with the same counts keeps the map, so the nav source is not rebuilt for it.

  const [diffs, setDiffs] = createSignal<ReadonlyMap<string, { added: number; removed: number }>>(
    new Map(),
    { equals: sameDiffCounts }
  )
  const visible = createPageVisible()
  const [dialog, setDialog] = createSignal<DialogState>()
  const [pendingLeafId, setPendingLeafId] = createSignal<string>()
  const [diffTick, setDiffTick] = createSignal(0)
  const diffOrder = createDiffOrder()
  // The runtime's source-control state; undefined (fixtures, a runtime without GitButler support,
  // or before the first read) keeps today's worktree mode. A remount starts from this page's last
  // read for the scope, so switching back into Dev draws the rows the person last saw.
  const [gitButler, setGitButler] = createSignal<GitButlerState | undefined>(
    untrack(() => (props.fixture ? undefined : cachedGitButlerState(props.scope)))
  )
  /** The first GitButler read answered (or failed: a runtime without GitButler support). */
  const [gitButlerSettled, setGitButlerSettled] = createSignal(false)
  const [consentCard, setConsentCard] = createSignal<GitButlerState>()
  let gitButlerClient: GitButlerClient | undefined
  let gitButlerRuntime: DevRuntimeService | undefined
  const loadGitButler = async (): Promise<GitButlerClient> => {
    const runtime = props.runtime
    if (!gitButlerClient || gitButlerRuntime !== runtime) {
      const { createGitButlerClient } = await loadGitButlerClient()
      gitButlerClient = createGitButlerClient(runtime, () => props.scope)
      gitButlerRuntime = runtime
    }
    return gitButlerClient
  }
  const [consentClient, setConsentClient] = createSignal<GitButlerClient>()
  /**
   * The worktree mode, or undefined while it is not known yet: before the first GitButler read
   * answers on a scope this device has never read. Worktree-mode controls wait for it rather than
   * guessing "on" and flashing for people who turned worktrees off.
   */
  const worktreeMode = (): 'on' | 'off' | undefined => {
    const state = gitButler()
    if (state) return state.worktrees === false ? 'off' : 'on'
    // A settled read with no state is a runtime without GitButler support: worktree mode.
    if (gitButlerSettled()) return 'on'
    return knownWorktreeMode(props.scope)
  }
  /** Worktrees OFF: sessions share the main checkout, each on its own GitButler branch. */
  const worktreesOff = () => worktreeMode() === 'off'
  /** Worktrees ON, and known to be: the New worktree row, buttons and shortcut. */
  const worktreesOn = () => worktreeMode() === 'on'
  /**
   * Where a new session in `project` runs (adea#325): the New session menu's one-shot choice, else
   * the project's override, else This computer's default.
   */
  const executionFor = (project: NavProject, sessionOverride?: ExecutionMode) =>
    newSessionExecution({
      gitbutler: gitButler(),
      worktreesOff: worktreesOff(),
      projectOverride: source().projects.get(ownerRowOf(project).id)?.binding?.executionMode,
      sessionOverride,
      browserPlatform: typeof navigator === 'undefined' ? undefined : navigator.platform,
      prerequisites: localPrerequisites(),
      host: newSessionHost(project),
    })
  /**
   * The machine New session in `project` starts on (adea#347): the machine of the folder it starts
   * in, when that folder is on an SSH machine; undefined for This computer.
   */
  const newSessionHost = (
    project: NavProject
  ): Readonly<{ hostId: FolderHostId; reachable: boolean }> | undefined => {
    folderPicks()
    const row = otherFolderRow(project)
    const folder = row
      ? allStartFoldersOf(ownerRowOf(project)).find((entry) => entry.id === row.folderId)
      : chosenStartFolder(startFoldersOf(project), readNewSessionFolder(project.id))
    const location = folder?.location
    if (!location) return undefined
    return {
      hostId: sshFolderHostId(location.machine),
      reachable: location.connection === 'connected' || location.connection === 'connecting',
    }
  }
  /** A project's override and the modes it can pick, for its settings (adea#325). */
  const projectExecution = (project: NavProject, binding: DevNavBinding, version: number) => {
    const execution = executionFor(project)
    return {
      ...(binding.executionMode ? { mode: binding.executionMode } : {}),
      version,
      machineDefault: execution.machineDefault,
      capabilities: execution.capabilities,
    }
  }
  /**
   * The New session menu's modes for `project`, on the machine it starts on: its settings links
   * open Execution for that machine, not This computer (adea#347 Q23).
   */
  const modeMenuFor = (project: NavProject): NewSessionModeMenu | undefined => {
    if (!production() || project.machine) return undefined
    const peer = source().peerProjects.get(project.id)
    if (peer) {
      const placementPeers = directPlacementPeers()
      const canPlace =
        placementPeers.length >= 2 &&
        placementPeers.some((entry) => entry.machineId === peer.machineId)
      if (peer.access !== 'full' || (!peer.worktreeSessions && !peer.sandboxSessions && !canPlace))
        return undefined
      return {
        modes: [
          { mode: 'local', state: 'ready' },
          ...(peer.worktreeSessions ? [{ mode: 'worktree', state: 'ready' } as const] : []),
          ...(peer.sandboxSessions ? [{ mode: 'sandbox', state: 'ready' } as const] : []),
        ],
        defaultMode: 'local',
        onStart: (mode) => newSession(project, undefined, mode),
        ...(canPlace
          ? {
              onPlacement: () =>
                setDialog({
                  kind: 'placement',
                  mode: peer.worktreeSessions ? 'worktree' : 'local',
                  reference: {
                    machineId: peer.machineId,
                    projectId: peer.project.id,
                    projectName: peer.project.name,
                  },
                }),
            }
          : {}),
      }
    }
    const execution = executionFor(project)
    const hostId = newSessionHost(project)?.hostId ?? LOCAL_FOLDER_HOST_ID
    return {
      modes: EXECUTION_MODES.map((mode) => execution.capabilities[mode]),
      defaultMode: execution.projectDefault,
      onStart: (mode) => newSession(project, undefined, mode),
      // This computer only, from the project's own main folder: the clone source a lock needs.
      ...(hostId === LOCAL_FOLDER_HOST_ID && !otherFolderRow(project)
        ? {
            locked: newLockedReview(localPrerequisites()),
            onStartLocked: () => startLockedReview(project),
          }
        : {}),
      onSetup: (mode) => openMachineSettings('machine-execution', hostId, mode),
      onOpenSettings: () => openMachineSettings('machine-execution', hostId),
    }
  }

  const production = () => !props.fixture && Boolean(props.scope)
  /**
   * This computer's prerequisites (#330), read once per scope and again whenever Settings reads
   * them, so the New session menu shows a mode that still lacks one as Set up. A read only:
   * nothing installs from here.
   */
  const [localPrerequisites, setLocalPrerequisites] = createSignal<MachinePrerequisiteSnapshot>()
  createEffect(
    () => (production() ? props.scope : undefined),
    (scope) => {
      if (!scope) return
      const runtime = props.runtime
      const module = import('../prerequisites')
      let live = true
      const stop = onPrerequisiteReport((read, report) => {
        if (read.runtimeNodeId !== scope.runtimeNodeId) return
        void module.then(({ machinePrerequisiteSnapshot }) => {
          if (live) setLocalPrerequisites(machinePrerequisiteSnapshot(LOCAL_FOLDER_HOST_ID, report))
        })
      })
      void module
        .then(({ runtimePrerequisitePort }) =>
          runtimePrerequisitePort({
            execute: (command) => runtime.execute(command),
            scope: () => scope,
          }).status()
        )
        .catch(() => undefined)
      return () => {
        live = false
        stop()
      }
    }
  )
  const activeWorkspaceId = () =>
    props.host?.activeWorkspaceId ?? props.scope?.workspaceId ?? 'dev-workspace'
  const groupBy = useWorkspaceState(
    (state) => state.sidebarGroupBy[activeWorkspaceId()] ?? 'project'
  )
  // One collapse set with Chat and Virtual: they render the same cloud projects.
  const collapsedIds = useWorkspaceState((state) => state.collapsedProjectIds)
  const collapsed = createMemo(() => new Set(collapsedIds()))

  // Fixture statuses come from the session badges; production reads runs.
  const effectiveRuns = () => (props.fixture ? fixtureRuns(props.bindings) : runs())
  // Each session's live harness, for every pane and tab that names its session: a structured
  // session (Claude Code over stream-json) runs a plain shell in its terminal, so the foreground
  // names nothing and its pane and tab read "Terminal" (omarchy device re-run, Dec 18).
  createEffect(runs, (current) => reportSessionHarnesses(sessionHarnessesOf(current)))

  // A machine this workspace turned off (Settings › Workspaces › Machines) leaves its sidebar and
  // its Add folder choices; the machine itself and its folders stay as they are.
  const usedLocations = () =>
    locations().filter((location) =>
      workspaceMachines.uses(activeWorkspaceId(), sidebarMachineIds({ ssh: location.machine }))
    )
  const usedPeers = () =>
    peers().filter((peer) =>
      workspaceMachines.uses(activeWorkspaceId(), sidebarMachineIds({ peer: peer.machineId }))
    )

  const directPlacementPeers = () =>
    usedPeers().filter(
      (peer): peer is Extract<DevNavPeer, { access: 'full' | 'view' }> =>
        peer.waiting === undefined &&
        peer.via === 'direct' &&
        peer.access === 'full' &&
        peer.projects.length > 0
    )

  // Pins and manual unread marks are this device's own arrangement of the list, per workspace.
  const [marks, setMarks] = createSignal<DevNavMarks>(
    readDevNavMarks(activeWorkspaceId(), marksStorage()),
    { equals: (left, right) => JSON.stringify(left) === JSON.stringify(right) }
  )
  let marksStored = true
  createEffect(
    activeWorkspaceId,
    (id) => {
      // Marks reload when the workspace changes (main's `on`), from the storage in use now.
      setMarks(readDevNavMarks(id, untrack(marksStorage)))
    },
    { defer: true }
  )
  const updateMarks = (change: (current: DevNavMarks) => DevNavMarks) => {
    const id = activeWorkspaceId()
    // Changed from what is stored, not from `marks()`: another window may have marked something
    // since, and a change made earlier in this same tick does not read back from the signal yet.
    const current = marksStored ? readDevNavMarks(id, marksStorage()) : marks()
    const next = change(current)
    if (next !== current) marksStored = writeDevNavMarks(id, next, marksStorage())
    setMarks(next)
  }
  /** Sessions being closed: their tabs go at once, before the runtime answers. */
  const [closingSessionIds, setClosingSessionIds] = createSignal<ReadonlySet<string>>(new Set())
  /**
   * Worktrees whose session tab is being closed with the worktree kept, as they were listed: the
   * closed tab shows at once and stays while the host archives the session (and the worktree with
   * it) and the close lists the worktree again (Andrew, Dec 13: the tab went, then came back).
   */
  const [keepingWorktrees, setKeepingWorktrees] = createSignal<
    ReadonlyMap<string, DevNavWorktreeRecord>
  >(new Map())
  const built = createMemo(() => {
    const control = gitButler()
    return buildDevNavSource({
      activeWorkspaceId: activeWorkspaceId(),
      activeWorkspaceName: props.host?.activeWorkspaceName,
      workspaces: props.host?.workspaces ?? [],
      // Fixtures are not cloud projects, so they are never joined against one.
      // A project being added shows (named after its folder) until the cloud list carries it.
      cloudProjects: props.fixture
        ? undefined
        : withPendingProjects(props.host?.projects, props.pendingStarts?.projects() ?? []),
      bindings: props.bindings,
      worktrees: withWorktreesKept(worktrees(), keepingWorktrees()),
      runs: effectiveRuns(),
      terminals: props.fixture ? [] : navTerminals(),
      diffs: diffs(),
      taskStates: props.host?.taskStates,
      locations: props.fixture ? [] : usedLocations(),
      projectFolders: props.fixture ? [] : projectFolders(),
      peers: props.fixture ? [] : usedPeers(),
      localHost: LOCAL_HOST,
      // The OS this computer runs, as its runtime and webview report it: its automatic icon.
      ...(control?.worktreesLocked ? { localOs: 'win32' } : LOCAL_OS ? { localOs: LOCAL_OS } : {}),
      ...(control
        ? {
            sourceControl: {
              worktrees: control.worktrees,
              sessionBranches: control.sessionBranches,
              keptWorktrees: marks().closedWorktreeTabs,
              closingSessions: [...closingSessionIds()],
            },
          }
        : {}),
    })
  })
  // Rebuilds that change nothing keep the rendered rows (and their focus).
  const source = createMemo<DevNavSource>(
    (previous) => {
      const next = built()
      return {
        ...next,
        tree: stabilizeNavTree(previous?.tree, applyDevNavMarks(next.tree, marks())),
      }
    },
    { equals: sameDevNavSource }
  )

  // ─── One project per machine and folder (adea#326) ───────────────────────
  /** A row's machine and folder; undefined for machine rows and rows on controlled machines. */
  const instanceOf = (rowId: string) => source().instanceRows.get(rowId)
  /** A row of a project's other folder, when `project` is one. */
  const otherFolderRow = (project: Pick<NavProject, 'id'>) => {
    const row = instanceOf(project.id)
    return row && !row.main ? row : undefined
  }
  /**
   * The row a project's sessions, settings and runtime commands belong to: the project's own row.
   * A row of another of its folders resolves to it (a bare stand-in when the main row is gone).
   */
  const ownerRowOf = (project: NavProject): NavProject => {
    const row = otherFolderRow(project)
    if (!row) return project
    return (
      allProjects().find((candidate) => candidate.id === row.projectId) ?? {
        ...project,
        id: row.projectId,
        leaves: [],
      }
    )
  }

  // A binding with no cloud project row is hidden; say so once per binding.
  const reportedHidden = new Set<string>()
  createEffect(
    () => source().hiddenBindingIds,
    (hiddenBindingIds) => {
      for (const id of hiddenBindingIds) {
        if (reportedHidden.has(id)) continue
        reportedHidden.add(id)
        console.warn(`[dev-sidebar] hiding local binding ${id}: no cloud project with this id`)
      }
    }
  )

  // A leaf chosen before it has a session (one is starting, or a fixture leaf has none) stays
  // selected until the person picks elsewhere, the selection moves to another project, or, once its
  // start is over, another session is on show.
  createEffect(
    () => ({ projectId: props.selectedProjectId, sessionId: props.selectedSessionId }),
    ({ projectId, sessionId }) => {
      // Only a change of selection clears the pending leaf (main's `on`); the leaf and the targets
      // are read as they are when it changes.
      const pending = untrack(pendingLeafId)
      if (!pending) return
      if (
        untrack(source).targets.get(pending)?.projectId !== projectId ||
        (sessionId && untrack(production) && !leavesStarting.has(pending))
      )
        setPendingLeafId(undefined)
    },
    { defer: true }
  )
  const selectedLocation = createMemo(() =>
    props.selectedLocationId ? source().locationTargets.get(props.selectedLocationId) : undefined
  )
  // The entry holds the opened folder; keep its connection current and drop it when the folder or
  // its machine is gone.
  createEffect(
    () => ({
      selected: props.selectedLocationId !== undefined && props.selectedLocationId !== '',
      onSelectLocation: props.onSelectLocation,
      location: selectedLocation(),
    }),
    ({ selected, onSelectLocation, location }) => {
      if (selected) onSelectLocation?.(location)
    }
  )
  // The entry holds the opened session on a machine; drop it when the machine stops listing it.
  const selectedPeer = createMemo(() =>
    props.selectedPeerLeafId ? source().peerTargets.get(props.selectedPeerLeafId) : undefined
  )
  createEffect(
    () => ({
      selected: Boolean(props.selectedPeerLeafId),
      onSelectPeer: props.onSelectPeer,
      peer: selectedPeer(),
    }),
    ({ selected, onSelectPeer, peer }) => {
      if (selected) onSelectPeer?.(peer)
    }
  )
  const selectedLeafId = createMemo(
    () =>
      selectedPeer()?.leafId ??
      selectedLocation()?.leafId ??
      pendingLeafId() ??
      leafIdForSession(source(), props.selectedSessionId) ??
      null
  )
  createEffect(
    () => ({ notify: props.onSelectedLeafChange, leaf: selectedLeafInfo() }),
    ({ notify, leaf }) => {
      notify?.(leaf)
    }
  )
  function selectedLeafInfo():
    | Readonly<{ projectId: string; projectName: string; branch?: string }>
    | undefined {
    const location = selectedLocation()
    if (location) {
      return {
        projectId: location.project?.id ?? machineProjectId(location.machine),
        projectName: location.project?.name ?? location.machineTitle,
        branch: location.root.label,
      }
    }
    const leafId = selectedLeafId()
    const target = leafId ? source().targets.get(leafId) : undefined
    const projectId = target?.projectId ?? props.selectedProjectId
    const rows =
      source().tree.workspaces.find((workspace) => workspace.id === activeWorkspaceId())
        ?.projects ?? []
    const project = rows.find((candidate) => candidate.id === projectId)
    // A leaf in another of the project's folders is on that folder's row (adea#326).
    const leaf = rows
      .flatMap((row) => row.leaves)
      .find((candidate) => target !== undefined && candidate.id === leafId)
    return project
      ? {
          projectId: project.id,
          projectName: project.name,
          // A session row (Worktrees OFF) names its GitButler branch on its second line.
          ...(leaf?.branchRef || leaf?.secondaryLine
            ? { branch: leaf.branchRef ?? leaf.secondaryLine }
            : {}),
        }
      : undefined
  }
  onCleanup(() => untrack(() => props.onSelectedLeafChange?.(undefined)))

  // ─── Runtime reads ────────────────────────────────────────────────────────
  const gitButlerRead = createLatest()
  // An agent's turn whose work GitButler would not commit: said once, by session and reason.
  let toldProblems = new Set<string>()
  const tellGitButlerProblems = (state: GitButlerState) => {
    const now = new Set<string>()
    for (const { sessionId, problem } of state.sessionBranches) {
      if (problem === undefined) continue
      const key = `${sessionId}\n${problem}`
      now.add(key)
      if (toldProblems.has(key)) continue
      const title = props.bindings
        .flatMap((binding) => binding.sessions)
        .find((session) => session.id === sessionId)?.title
      toast.warning(`${title || 'A session'} has work GitButler did not commit`, {
        description: problem,
      })
    }
    toldProblems = now
  }
  const readGitButler = async (): Promise<GitButlerState | undefined> => {
    const scope = props.scope
    if (!production() || !scope) return undefined
    const current = gitButlerRead.begin()
    try {
      const next = await (await loadGitButler()).status()
      if (current()) {
        setGitButler(next)
        setGitButlerSettled(true)
        rememberGitButlerState(scope, next)
      }
      return next
    } catch {
      // A runtime without GitButler support keeps worktree mode.
      if (current()) {
        setGitButlerSettled(true)
        rememberGitButlerState(scope, null)
      }
      return undefined
    }
  }

  // A state another surface read (Settings › Source control after the Worktrees switch) is the
  // newest one: take it now, and let it win over a read of ours still on its way.
  onCleanup(
    onGitButlerState((next) => {
      if (!production()) return
      gitButlerRead.invalidate()
      setGitButler(next)
      setGitButlerSettled(true)
      rememberGitButlerState(props.scope, next)
      tellGitButlerProblems(next)
    })
  )

  // ─── Session groups (adea#397) ───────────────────────────────────────────
  const [sessionGroups, setSessionGroups] = createSignal<readonly SessionGroup[]>([], {
    equals: samePlainRows,
  })
  const [collapsedGroups, setCollapsedGroups] = createSignal<ReadonlySet<string>>(new Set())
  /** The member a row stands for: the session it opens, here or on a paired machine. */
  const memberOfLeaf = (leafId: string): SessionGroupMember | undefined => {
    const peer = source().peerTargets.get(leafId)
    if (peer) return memberFor(peer.session.id, peer.machineId)
    const target = source().targets.get(leafId)
    const sessionId = target && sessionForLeaf(target)
    return sessionId === undefined ? undefined : memberFor(sessionId)
  }
  /** The project a row stands for; undefined for a machine's own row, which is no project. */
  const groupProjectOf = (rowId: string): SessionGroupProject | undefined => {
    const peer = source().peerProjects.get(rowId)
    if (peer) return peerGroupProject(peer.project.id, peer.machineId)
    const folder = otherFolderRow({ id: rowId })
    if (folder) return { projectId: folder.projectId, instanceId: folder.instanceId }
    return source().projects.has(rowId) ? { projectId: rowId } : undefined
  }
  /** The listed rows a group's links point at. */
  const groupRows: GroupRows = {
    session: (link) => {
      const machine = memberPeerMachine(link)
      const leafId =
        machine !== undefined
          ? peerSessionLeafId(machine, link.runtimeSessionId)
          : link.hostId === undefined
            ? leafIdForSession(source(), link.runtimeSessionId)
            : undefined
      return leafId ? listedLeaves().get(leafId) : undefined
    },
    project: (link) => {
      const machine = memberPeerMachine(link)
      const rowId =
        machine !== undefined
          ? peerProjectId(machine, link.projectId)
          : link.hostId !== undefined
            ? undefined
            : link.instanceId === undefined
              ? link.projectId
              : projectInstanceRowId({ instanceId: link.instanceId, main: false })
      return rowId === undefined ? undefined : listedProjects().get(rowId)
    },
  }
  /**
   * Add to group for what a row stands for. In a group already, it moves to another or leaves:
   * each row has one place. `drawnIn` is a group that draws it under its project.
   */
  const groupMenuItems = (
    entry: GroupEntry,
    drawnIn?: (group: SessionGroup) => boolean
  ): NavMenuItem[] => {
    const held = sessionGroups().some((group) => holdsEntry(group, entry))
    return [
      {
        id: 'add-to-group',
        label: held ? 'Move to group' : 'Add to group',
        choices: [
          ...sessionGroups()
            .filter((group) => !holdsEntry(group, entry) && !drawnIn?.(group))
            .map((group) => ({ value: group.id, label: group.name })),
          { value: NEW_GROUP_CHOICE, label: 'New group…' },
        ],
      },
      ...(held ? [{ id: 'remove-from-group' as const, label: 'Remove from group' }] : []),
    ]
  }
  /** What a session's row puts in a group: the session it opens, and the others behind the row. */
  const leafEntryOf = (leafId: string): GroupEntry | undefined => {
    const member = memberOfLeaf(leafId)
    if (!member) return undefined
    const key = memberKey(member)
    const others = (source().targets.get(leafId)?.sessions ?? [])
      .map((session) => memberFor(session.id))
      .filter((other) => memberKey(other) !== key)
    return others.length > 0 ? { member, others } : { member }
  }
  const groupItems = (leafId: string): NavMenuItem[] => {
    const entry = production() ? leafEntryOf(leafId) : undefined
    if (!entry) return []
    const target = source().targets.get(leafId)
    const peer = source().peerTargets.get(leafId)
    const project = target
      ? groupProjectOf(target.projectId)
      : peer && peerGroupProject(peer.projectId, peer.machineId)
    // With sessions as tabs a project draws none, so one of its sessions can have a row beside it.
    return groupMenuItems(entry, (group) => !horizontal() && listsProject(group, project))
  }
  /** A project row's: the whole project, with every session it has or gets. */
  const projectGroupItems = (rowId: string): NavMenuItem[] => {
    const project = production() ? groupProjectOf(rowId) : undefined
    return project ? groupMenuItems({ project }) : []
  }
  /**
   * Saves a group's new fields over the version this window read last (a dialog can hold an older
   * one); a conflict reads them again, so a second try is made on them.
   */
  const saveGroup = async (
    held: SessionGroup | undefined,
    change: (fields: SessionGroupFields) => SessionGroupFields,
    done?: string
  ): Promise<string | undefined> => {
    const scope = props.scope
    if (!scope) return 'Dev Runtime is unavailable.'
    const client = await loadGroupsClient()
    const group = held && (sessionGroups().find((entry) => entry.id === held.id) ?? held)
    const base = group
      ? client.fieldsOf(group)
      : { name: '', pinned: false, order: sessionGroups().length, members: [] }
    const result = await client.saveSessionGroup(props.runtime, scope, change(base), group)
    const fresh = await client.listSessionGroups(props.runtime, scope)
    if (fresh) setSessionGroups(fresh)
    if (!result.ok)
      return result.code === 'stale_version'
        ? 'The group changed in another window. Its latest version is shown; try again.'
        : result.message
    if (done) props.announce(done)
    return undefined
  }
  /** Puts `entry` in a group and takes it out of the one it was in. */
  const placeEntry = async (
    entry: GroupEntry,
    group: SessionGroup | undefined,
    change: (fields: SessionGroupFields) => SessionGroupFields,
    done: string
  ): Promise<string | undefined> => {
    const before = sessionGroups().filter(
      (held) => held.id !== group?.id && holdsEntry(held, entry)
    )
    let error = await saveGroup(group, change, done)
    for (const held of before)
      error ??= await saveGroup(held, (fields) => withoutEntry(fields, entry))
    return error
  }
  const failGroup = (error: string | undefined) => {
    if (error) fail(error)
  }
  /** Add to group, Move to group and Remove from group, from a row's menu or a tab's. */
  const groupAction = (
    id: NavMenuItemId,
    entry: GroupEntry | undefined,
    choice: string | undefined
  ) => {
    if (!entry) return
    if (id === 'remove-from-group') {
      for (const group of sessionGroups().filter((held) => holdsEntry(held, entry)))
        void saveGroup(
          group,
          (fields) => withoutEntry(fields, entry),
          `Removed from ${group.name}.`
        ).then((error) => {
          failGroup(error)
          // The row left with the menu that had focus; the group is where the person was.
          focusWhenDrawn(() =>
            document.querySelector<HTMLElement>(
              `[data-dev-session-group="${CSS.escape(group.id)}"] button`
            )
          )
        })
      return
    }
    if (choice === NEW_GROUP_CHOICE) {
      setDialog({ kind: 'group-name', entry })
      return
    }
    const group = sessionGroups().find((candidate) => candidate.id === choice)
    if (group)
      void placeEntry(
        entry,
        group,
        (fields) => withEntry(fields, entry),
        `Added to ${group.name}.`
      ).then(failGroup)
  }
  const leafGroupAction = (leafId: string, id: NavMenuItemId, choice: string | undefined) =>
    groupAction(id, leafEntryOf(leafId), choice)
  const moveGroup = (group: SessionGroup, direction: -1 | 1) => {
    const changes = reorderedGroups(sessionGroups(), group.id, direction)
    if (changes.size === 0) return
    void (async () => {
      for (const [groupId, order] of changes) {
        const current = sessionGroups().find((candidate) => candidate.id === groupId)
        if (!current) continue
        const error = await saveGroup(current, (fields) => ({ ...fields, order }))
        if (error) {
          fail(error)
          return
        }
      }
      props.announce(`${group.name} moved ${direction < 0 ? 'up' : 'down'}.`)
    })()
  }
  /** A project row's icon, in the projects list and in a group; undefined draws the chosen one. */
  const projectIcon = (project: NavProject, open: boolean, tooltip: boolean) =>
    // A machine row is drawn as the kind of machine it is, as its folders' marks are.
    project.machine || source().peerProjects.has(project.id) ? (
      <MachineRowIcon host={source().machineHosts.get(project.id)} />
    ) : instanceOf(project.id) ? (
      // Where it runs (adea#326): the automatic icon unless one was chosen, and the machine, OS,
      // folder and reachability on hover either way.
      <ProjectLocationIcon
        row={instanceOf(project.id)!}
        iconKey={isCustomProjectIcon(project.iconKey) ? project.iconKey : undefined}
        accent={project.accent}
        open={open}
        tooltip={tooltip}
      />
    ) : // A project is a folder, drawn as Files draws one; a chosen icon stays.
    !project.iconKey || project.iconKey === DEFAULT_PROJECT_ICON_KEY ? (
      <FileTypeIcon path="" folder open={open} class="dev-sidebar-folder-icon" />
    ) : undefined
  const projectCreateMenu = (project: NavProject) => (
    <Show when={modeMenuFor(project)}>
      {(modes) => (
        <NewSessionMenu
          size="icon-xs"
          modes={modes()}
          folders={startFolderChoices(project)}
          onPickFolder={(folderId) => newSession(whole(project), folderId)}
        />
      )}
    </Show>
  )
  const groupsSection = (tooltips: boolean, Rows: Component<GroupRowsProps>) => (
    <Loading fallback={null}>
      <SessionGroupsSection
        views={grouped().views}
        collapsedIds={collapsedGroups()}
        tooltips={tooltips}
        Rows={Rows}
        onToggle={(id) =>
          setCollapsedGroups((current) => {
            const next = new Set(current)
            if (!next.delete(id)) next.add(id)
            return next
          })
        }
        onNewGroup={() => setDialog({ kind: 'group-name' })}
        onRename={(group) => setDialog({ kind: 'group-name', group })}
        onTogglePin={(group) =>
          void saveGroup(
            group,
            (fields) => ({ ...fields, pinned: !group.pinned }),
            `${group.name} ${group.pinned ? 'unpinned' : 'pinned'}.`
          ).then((error) => error && fail(error))
        }
        onMove={moveGroup}
        onDelete={(group) => setDialog({ kind: 'group-delete', group })}
      />
    </Loading>
  )

  /** Whether a row's or tab's one session can sleep now, with these runs, or why not. */
  const sleepPlanOf = (leafId: string, current: readonly DevNavRun[] = runs()) => {
    if (!production()) return undefined
    const sessions = source().targets.get(leafId)?.sessions ?? []
    if (sessions.length !== 1) return undefined
    const session = sessions[0]!
    return sleepCandidateFor(
      {
        id: session.id,
        state: session.state,
        ...(session.generation !== undefined ? { generation: session.generation } : {}),
        ...(session.hasActivity !== undefined ? { hasActivity: session.hasActivity } : {}),
        sleeping: session.sleep !== undefined,
      },
      current
    )
  }
  /** The candidate a session row or tab offers Sleep for, when its one session can sleep now. */
  const sleepCandidateOf = (leafId: string) => {
    const plan = sleepPlanOf(leafId)
    return plan && isSleepCandidate(plan) ? plan : undefined
  }
  /** A session whose agent could sleep but is in a turn: Sleep shows, disabled, until it ends. */
  const sleepBusyOf = (leafId: string) => {
    const plan = sleepPlanOf(leafId)
    return Boolean(plan && !isSleepCandidate(plan) && plan.busy)
  }
  /** The one sleeping session of a row or tab, for its Wake. */
  const sleepingSessionOf = (leafId: string) => {
    const sessions = source().targets.get(leafId)?.sessions ?? []
    return sessions.length === 1 && sessions[0]!.sleep ? sessions[0] : undefined
  }
  /** Sleep from a row's or tab's menu: the person's own choice, so no idle time is asked for. */
  const sleepLeaf = async (leafId: string, label: string) => {
    const scope = props.scope
    if (!scope || !sleepCandidateOf(leafId)) {
      fail(sleepBusyOf(leafId) ? `${label} is busy.` : `${label} cannot sleep right now.`)
      return
    }
    // The run list is a poll: read it again, so a turn that started since is not slept on.
    const fresh = await listDevHarnessRuns(props.runtime, scope)
    if (fresh) setRuns(fresh)
    const plan = sleepPlanOf(leafId, fresh ?? runs())
    if (!plan || !isSleepCandidate(plan)) {
      fail(plan?.busy ? `${label} is busy.` : `${label} cannot sleep right now.`)
      return
    }
    const actions = await loadSleepActions()
    const result = await actions.sleepSession(props.runtime, scope, plan, {
      reason: 'manual',
    })
    if (!result.ok) {
      // A turn that started in between moves the run (`stale_version`) or is reported busy.
      fail(
        sleepRefusedBusy(result) ? `${label} is busy.` : `${label} did not sleep: ${result.message}`
      )
      return
    }
    props.announce(`${label} is asleep. Open it to wake its agent.`)
    await props.onBindingsChanged()
    void refresh()
  }
  /**
   * A row's or tab's menu opened: the run list is read again, so its Sleep follows the agent's turn
   * as it is now. The list is otherwise read only when the session list changes, and a device run
   * (omarchy, Dec 18) found Sleep missing on every idle Pi row: the list was read while each agent
   * was still starting, before its conversation could reopen, and never again (adea#394).
   */
  let runsRereadAt = Number.NEGATIVE_INFINITY
  const menuRunsRead = createLatest()
  const rereadRunsForMenu = (leafId: string) => {
    const scope = props.scope
    if (!production() || !scope || !props.onWakeSession) return
    const now = Date.now()
    if (now - runsRereadAt < MENU_RUNS_REREAD_MS) return
    runsRereadAt = now
    const current = menuRunsRead.begin()
    void listDevHarnessRuns(props.runtime, scope).then((fresh) => {
      if (fresh && current()) setRuns(fresh)
    })
    // Whether anything was asked in the session (`hasActivity`) comes with the session list, which
    // is read only when it changes here, and the host sets it on the first prompt without saying
    // so. A session listed before its first prompt read "Nothing was asked in this session yet"
    // and offered no Sleep until a reload, with its agent idle and resumable (omarchy device
    // re-run, Dec 18, after !1821). The list is read again too while the row says nothing was asked.
    const sessions = source().targets.get(leafId)?.sessions ?? []
    if (sessions.length === 1 && sessions[0]!.hasActivity !== true) void props.onBindingsChanged()
  }
  const wakeLeaf = (leafId: string) => {
    const session = sleepingSessionOf(leafId)
    if (session) props.onWakeSession?.(session.id)
  }

  const peersRead = createLatest()
  const refreshPeers = async (scope: Scope) => {
    const current = peersRead.begin()
    const next = await listDevPeers(props.runtime, scope, peers)
    if (next && current()) setPeers(next)
  }
  const refreshRead = createLatest()
  /**
   * Reads the lists again. The machines this computer controls answer over the network, and one
   * that is asleep only after its timeout, so they land on their own: `withPeers` waits for them.
   */
  const refresh = async (withPeers = false) => {
    const scope = props.scope
    if (!production() || !scope) return
    void readGitButler()
    const peersLanded = refreshPeers(scope)
    if (withPeers) await peersLanded
    const current = refreshRead.begin()
    const [nextWorktrees, nextRuns, nextTerminals, nextLocations, nextFolders, nextGroups] =
      await Promise.all([
        listDevWorktrees(props.runtime, scope),
        listDevHarnessRuns(props.runtime, scope),
        listDevTerminals(props.runtime, scope),
        listDevLocations(props.runtime, scope),
        listDevProjectFolders(props.runtime, scope),
        loadGroupsClient().then((client) => client.listSessionGroups(props.runtime, scope)),
      ])
    if (!current()) return
    if (nextGroups) setSessionGroups(nextGroups)
    if (nextWorktrees) setWorktrees(nextWorktrees)
    // Idle sleep plans for the whole desktop workspace (sleep/idle-sleep-scheduler.ts).
    if (nextRuns) {
      setRuns(nextRuns)
      setRunsRead(true)
    }
    if (nextTerminals) setNavTerminals(nextTerminals)
    if (nextLocations) setLocations(nextLocations)
    if (nextFolders) setProjectFolders(nextFolders)
    setDiffTick((tick) => tick + 1)
  }

  // The scope and the register's sessions both change what the reads return.
  // Keyed on a cheap string rather than the arrays: every projection reload
  // hands back new binding arrays, which re-ran the whole read set (gitbutler,
  // worktrees, runs, locations and the diff summaries) for nothing.
  const readKey = createMemo(() => {
    const scope = props.scope
    const scopePart = scope ? `${scope.accountId}/${scope.workspaceId}/${scope.runtimeNodeId}` : ''
    const bindingPart = props.bindings
      .map(
        (binding) =>
          `${binding.id}@${binding.version ?? ''}[${binding.sessions
            .map((session) => `${session.id}:${session.state}:${session.worktreeId ?? ''}`)
            .join(',')}]`
      )
      .join(';')
    return `${props.fixture ? 'fixture' : 'runtime'}|${scopePart}|${bindingPart}`
  })
  // readKey already folds in what decides a reload; production and what refresh reads are taken
  // as they are when it changes (main's `on`).
  createEffect(readKey, () => {
    if (!untrack(production)) {
      setWorktrees([])
      setRuns([])
      setNavTerminals([])
      setLocations([])
      setProjectFolders([])
      setPeers([])
      setDiffs(new Map())
      setGitButler(undefined)
      setGitButlerSettled(false)
      return
    }
    void untrack(refresh)
  })

  // The read-key effect above does the first read; the poll pauses while the
  // window is hidden and catches up once when it comes back.
  createPoll(
    () => refresh(),
    () => (production() ? DEV_NAV_POLL_MS : false),
    { immediate: false }
  )
  // While a machine is listed, its state alone is read every few seconds (machine-status.ts).
  createMachineStatusPoll({
    scope: () => props.scope,
    active: () => production() && listedLocations().length > 0,
    intervalMs: SIDEBAR_MACHINE_STATUS_POLL_MS,
    read: (scope) => readDevMachineStates(props.runtime, scope),
  })

  // One batched diff read for the worktree rows on screen, on mount, when the
  // visible set changes and on each refresh. The key changes only when the
  // visible set does, so typing, hovering or selecting never re-reads it. A git
  // change reads only its own worktree (the subscription below).
  const diffKey = createMemo(() => visibleDiffWorktreeIds(source(), collapsed()).join(','))
  const diffRead = createLatest()
  createEffect(
    () => {
      void diffTick()
      const scope = props.scope
      if (!production() || !scope || !visible()) return undefined
      return { key: diffKey(), scope, runtime: props.runtime }
    },
    (read) => {
      if (!read) return
      const { key, scope, runtime } = read
      const ids = key ? key.split(',') : []
      const current = diffRead.begin()
      const started = diffOrder.start()
      void readDevDiffSummaries(runtime, scope, ids).then((next) => {
        if (!current() || !next) return
        const batch = new Set(ids)
        const fresh = diffOrder.claim(started, ids)
        setDiffs((counts) => landDiffCounts(counts, next, fresh, batch))
      })
    }
  )

  createEffect(
    () => {
      const scope = props.scope
      const events = production() && scope ? props.runtime.events?.() : undefined
      return events && scope ? { events, scope, runtime: props.runtime } : undefined
    },
    (subscription) => {
      if (!subscription) return
      const { events, scope, runtime } = subscription
      // A git change re-reads the counts of the worktrees it names, on screen, and no others.
      let active = true
      const pending = new Set<string>()
      let timer: ReturnType<typeof setTimeout> | undefined
      // One read at a time: ids named while one is out wait for it, so slow diffs never pile up.
      let reading = false
      const read = () => {
        if (reading) return
        const ids = [...pending]
        pending.clear()
        // A hidden page reads the whole batch when it shows again.
        if (!active || !visible() || ids.length === 0) return
        const started = diffOrder.start()
        reading = true
        void readDevDiffSummaries(runtime, scope, ids).then((next) => {
          reading = false
          if (active && next) {
            const fresh = diffOrder.claim(started, ids)
            setDiffs((counts) => landDiffCounts(counts, next, fresh))
          }
          read()
        })
      }
      const unsubscribe = events.on('git.statusInvalidated', scope, (event) => {
        if (!untrack(diffKey).split(',').includes(event.worktreeId)) return
        pending.add(event.worktreeId)
        clearTimeout(timer)
        timer = setTimeout(read, DIFF_INVALIDATION_DEBOUNCE_MS)
      })
      return () => {
        active = false
        clearTimeout(timer)
        unsubscribe()
      }
    }
  )

  onSettled(() =>
    props.registerAddProject?.((machine) => {
      if (machine === undefined) openNewProject()
      else if (production()) setDialog({ kind: 'add-project-machine', machine })
    })
  )
  onSettled(() => props.registerNewWorktree?.(() => openNewWorktreeFromShortcut()))
  onSettled(() =>
    props.registerNewSession?.((projectId) => {
      const project = source()
        .tree.workspaces.flatMap((workspace) => workspace.projects ?? [])
        .find((candidate) => candidate.id === projectId)
      if (project) newSession(project)
    })
  )

  // ─── Adapter and menus ────────────────────────────────────────────────────
  const baseAdapter = createViewAdapter()
  // The chosen editor and terminal are the same for every row: resolve them once, not per menu.
  const editorChoice = createMemo(() => props.openInEditor?.(), {
    equals: (left, right) => left?.id === right?.id && left?.label === right?.label,
  })
  const terminalChoice = createMemo(() => props.openInTerminal?.(), {
    equals: (left, right) => left?.id === right?.id && left?.label === right?.label,
  })
  const projectMenu = (project: NavProject): readonly NavMenuItem[] => {
    const entry = source().projects.get(project.id)
    const host = props.host
    return baseAdapter.projectMenu(project).filter((item) => {
      if (item.id === 'share') return Boolean(host?.onShareProject)
      if (item.id === 'archive') return Boolean(host?.onArchiveProject && entry?.cloud)
      if (item.id === 'delete') return Boolean(host?.onDeleteProject && entry?.cloud)
      return true
    })
  }
  /** "Open in new window", where the host can make windows (desktop, adea#404). */
  const newWindowItem = (): NavMenuItem[] =>
    props.openInNewWindow ? [{ id: 'open-in-new-window', label: 'Open in new window' }] : []
  /** The checkout folder's actions: on each session row and on the project row (Worktrees OFF). */
  const checkoutFolderMenu = (): readonly NavMenuItem[] => {
    const editor = editorChoice()
    const terminal = terminalChoice()
    return [
      { id: 'copy-path', label: 'Copy path' },
      { id: 'open-in-finder', label: openInFileManagerLabel() },
      ...(editor ? [{ id: 'open-in-editor' as const, label: `Open in ${editor.label}` }] : []),
      ...(terminal
        ? [{ id: 'open-in-terminal' as const, label: `Open in ${terminal.label}` }]
        : []),
      ...projectActionsItem(),
    ]
  }
  /** The repository's own actions; only where a runtime can read and run them. */
  const projectActionsItem = (): readonly NavMenuItem[] =>
    production() ? [{ id: 'project-actions', label: 'Project actions' }] : []
  /** Whether a session row is a Sandbox session whose sandbox is known to be stopped. */
  const sandboxStoppedOn = (leafId: string) => {
    const session = source().targets.get(leafId)?.sessions[0]
    return session?.executionMode === 'sandbox' && Boolean(props.sandboxStopped?.(session.id))
  }
  /** Sleep for a row whose agent may sleep now, Wake for a sleeping one (adea#394). */
  const sleepItems = (leafId: string): NavMenuItem[] => {
    if (!props.onWakeSession) return []
    if (sleepingSessionOf(leafId)) return [{ id: 'wake', label: 'Wake' }]
    if (sleepCandidateOf(leafId)) return [{ id: 'sleep', label: 'Sleep' }]
    return sleepBusyOf(leafId)
      ? [{ id: 'sleep', label: 'Sleep', disabled: true, tooltip: SLEEP_BUSY_TOOLTIP }]
      : []
  }
  const leafMenuCache = new WeakMap<
    NavLeaf,
    Readonly<{ deps: LeafMenuDeps; menu: readonly NavMenuItem[] }>
  >()
  const leafMenu = (leaf: NavLeaf): readonly NavMenuItem[] => {
    const currentSource = source()
    const location = currentSource.locationTargets.get(leaf.id)?.project !== undefined
    const session = !location && isSessionLeafId(leaf.id)
    const currentProduction = location ? false : production()
    const groups = currentProduction ? sessionGroups() : undefined
    const wake = location ? undefined : props.onWakeSession
    const runsNow = wake && currentProduction ? runs() : undefined
    const hasSession =
      session || (!location && Boolean(currentSource.targets.get(leaf.id)?.sessions[0]))
    const openInNewWindow = session || hasSession ? props.openInNewWindow : undefined
    const editor = !location && !session ? editorChoice() : undefined
    const terminal = !location && !session ? terminalChoice() : undefined
    const sandboxStopped = session ? sandboxStoppedOn(leaf.id) : false
    const folders =
      currentProduction && !session && leaf.kind === 'checkout' ? projectFolders() : undefined
    const deps: LeafMenuDeps = {
      source: currentSource,
      production: currentProduction,
      groups,
      runs: runsNow,
      wake,
      openInNewWindow,
      editor,
      terminal,
      sandboxStopped,
      folders,
    }
    const cached = leafMenuCache.get(leaf)
    if (cached && sameLeafMenuDeps(cached.deps, deps)) return cached.menu
    const menu = computeLeafMenu(leaf, { location, session, sandboxStopped, editor, terminal })
    leafMenuCache.set(leaf, { deps, menu })
    return menu
  }
  const computeLeafMenu = (
    leaf: NavLeaf,
    state: Readonly<{
      location: boolean
      session: boolean
      sandboxStopped: boolean
      editor: Readonly<{ id: string; label: string }> | undefined
      terminal: Readonly<{ id: string; label: string }> | undefined
    }>
  ): readonly NavMenuItem[] => {
    // A project's folder on another machine: its path, and taking it out of the project.
    if (state.location)
      return [
        { id: 'copy-path', label: 'Copy path' },
        { id: 'remove-folder', label: 'Remove from project', separatorBefore: true },
      ]
    // A session row (Worktrees OFF) runs in the project's checkout: it is renamed, pinned and
    // archived as a session, and the checkout's folder actions sit on its project row.
    if (state.session)
      return [
        // A Sandbox session whose sandbox stopped (a Docker Sandboxes restart) starts it again here.
        ...(state.sandboxStopped ? [{ id: 'restart-session' as const, label: 'Restart' }] : []),
        { id: 'rename', label: 'Rename' },
        pinItem(leaf.pinned),
        unreadItem(leaf),
        ...sleepItems(leaf.id),
        ...groupItems(leaf.id),
        soon('move', 'Project'),
        soon('fork', 'Fork'),
        soon('share', 'Share'),
        { id: 'copy-link', label: 'Copy link' },
        ...newWindowItem(),
        { id: 'archive', label: 'Archive', separatorBefore: true },
        soon('delete', 'Permanently delete', { destructive: true }),
      ]
    const editor = state.editor
    const terminal = state.terminal
    // Leaf sharing ships separately; until then Share stays out of the worktree menu.
    const items = baseAdapter
      .leafMenu(leaf)
      .filter((item) => item.id !== 'share')
      .flatMap((item) =>
        item.id === 'open-in-finder'
          ? [
              { ...item, label: openInFileManagerLabel() },
              ...(editor
                ? [{ id: 'open-in-editor' as const, label: `Open in ${editor.label}` }]
                : []),
              ...(terminal
                ? [{ id: 'open-in-terminal' as const, label: `Open in ${terminal.label}` }]
                : []),
              ...projectActionsItem(),
            ]
          : [item]
      )
    // A row with a session can show it in a window of its own.
    // It sits with the other Open actions, before Archive and Delete.
    if (source().targets.get(leaf.id)?.sessions[0]) {
      const end = items.findIndex((item) => item.id === 'archive' || item.separatorBefore)
      items.splice(end < 0 ? items.length : end, 0, ...newWindowItem())
    }
    // The checkout is the repository itself and always leads its project, so it is not pinned.
    // A project's other folder on this computer can be taken out of it, as a machine's can.
    if (leaf.kind === 'checkout')
      return [
        ...groupItems(leaf.id),
        ...items,
        ...(extraLocalFolder(leaf)
          ? [{ id: 'remove-folder' as const, label: 'Remove from project', separatorBefore: true }]
          : []),
      ]
    // Rename leads, as on a session row; the device marks follow it, then sleep and groups.
    return items.flatMap((item, index) =>
      index === 0
        ? [
            item,
            pinItem(leaf.pinned),
            unreadItem(leaf),
            ...sleepItems(leaf.id),
            ...groupItems(leaf.id),
          ]
        : [item]
    )
  }
  /**
   * The project row's ⋯ menu, which is also its right-click menu. Settings used to be a button of
   * its own on the row; it and the checkout folder's actions now share this one list.
   */
  const projectRowMenu = (project: NavProject): readonly NavMenuItem[] => {
    // A project on a directly controlled machine is that machine's to change: here it can only
    // leave this sidebar (a machine whose access ended stayed listed with no way to remove it).
    // A machine's own row (its folders, or a machine waiting on or no longer giving access) has
    // nothing else to act on here either.
    if (project.machine) return [hideItem()]
    if (source().peerProjects.has(project.id))
      return [...projectGroupItems(project.id), { ...hideItem(), separatorBefore: true }]
    const other = otherFolderRow(project)
    if (other) return otherFolderRowMenu(project, other)
    const entry = source().projects.get(project.id)
    const hasFolder = project.source !== 'remote_only' && Boolean(primaryCheckout(project.id))
    const sessionCount = liveSessionsOf(project.id).length
    const unreadCount = project.leaves.filter((leaf) => leaf.unread?.marked).length
    const startIn = production() ? startFolderChoices(project) : []
    const removable = production() ? removableFolderChoices(project) : []
    return [
      ...(startIn.length > 1
        ? [{ id: 'new-session-in' as const, label: 'New session in', choices: startIn }]
        : []),
      pinItem(project.pinned),
      ...projectGroupItems(project.id),
      ...newWindowItem(),
      { id: 'settings', label: 'Project settings' },
      // One branch across several of the project's repositories, side by side (adea#401).
      ...(production() && hasFolder && !project.machine
        ? [{ id: 'task-folders' as const, label: 'Task folders' }]
        : []),
      ...(production() && !project.machine
        ? [{ id: 'add-folder' as const, label: 'Add on another machine' }]
        : []),
      // Every layout reaches it here, whether or not the folder has a row of its own.
      ...(removable.length > 0
        ? [{ id: 'remove-folder' as const, label: 'Remove folder', choices: removable }]
        : []),
      ...(hasFolder
        ? checkoutFolderMenu().map((item) =>
            item.id === 'open-in-finder' ? { ...item, label: revealInFileManagerLabel() } : item
          )
        : []),
      {
        id: 'mark-all-read',
        label: 'Mark all as read',
        disabled: unreadCount === 0,
      },
      {
        id: 'archive-sessions',
        label: 'Archive sessions',
        disabled: sessionCount === 0 || !production(),
        separatorBefore: true,
      },
      ...(props.host?.onDeleteProject && entry?.cloud
        ? [
            {
              id: 'remove' as const,
              label: 'Remove project',
              destructive: true,
            },
          ]
        : // A row nothing here can delete (a machine's folders, a project on a machine this
          // computer can no longer reach, a folder bound only on this device) still leaves the
          // sidebar when the person wants it gone.
          [{ ...hideItem(), separatorBefore: true }]),
    ]
  }
  /** Hides a row, with Undo on the toast that says so. */
  const hideRow = (project: NavProject) => {
    updateMarks((current) => setDevNavMark(current, 'hiddenProjects', project.id, true))
    notifySuccess(`${project.name} removed from the sidebar`, {
      key: `dev-sidebar-hide:${project.id}`,
      action: () => (
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => {
            updateMarks((current) => setDevNavMark(current, 'hiddenProjects', project.id, false))
            dismissNotice(`dev-sidebar-hide:${project.id}`)
          }}
        >
          Undo
        </Button>
      ),
    })
    props.announce(`${project.name} removed from the sidebar.`)
  }
  /**
   * The menu of a row for another of a project's folders (adea#326): its settings are the
   * project's, its checkout actions act on its own folder, and removing it takes only that folder.
   */
  const otherFolderRowMenu = (
    project: NavProject,
    row: NonNullable<ReturnType<typeof otherFolderRow>>
  ): readonly NavMenuItem[] => {
    const checkout =
      row.hostId === 'local' && row.repoId ? primaryCheckout(row.projectId, row.repoId) : undefined
    const unreadCount = project.leaves.filter((leaf) => leaf.unread?.marked).length
    return [
      pinItem(project.pinned),
      ...projectGroupItems(project.id),
      { id: 'settings', label: 'Project settings' },
      ...(checkout
        ? checkoutFolderMenu().map((item) =>
            item.id === 'open-in-finder' ? { ...item, label: revealInFileManagerLabel() } : item
          )
        : []),
      { id: 'mark-all-read', label: 'Mark all as read', disabled: unreadCount === 0 },
      {
        id: 'archive-sessions',
        label: 'Archive sessions',
        disabled: liveSessionsOf(project.id).length === 0 || !production(),
        separatorBefore: true,
      },
      ...(production()
        ? [{ id: 'remove-folder' as const, label: 'Remove project', destructive: true }]
        : []),
    ]
  }
  const leafNoun = (leaf: NavLeaf) =>
    isSessionLeafId(leaf.id)
      ? 'Session'
      : source().locationTargets.get(leaf.id)?.project
        ? 'Folder'
        : baseAdapter.leafNoun(leaf)
  const adapter: ViewAdapter = {
    ...baseAdapter,
    // The register keeps no times: Recent said every row was active on Jan 1.
    undatedLeaves: true,
    projectMenu,
    projectRowMenu: (project) => projectRowMenu(whole(project)),
    leafMenu,
    leafMenuOpened: (leaf) => {
      if (sleepPlanOf(leaf.id) !== undefined) rereadRunsForMenu(leaf.id)
    },
    leafNoun,
  }

  // A later copy or failure supersedes an earlier copy's outcome.
  const copyOutcome = createLatest()
  // A failed row action is a toast: an error line inside the sidebar wrapped and pushed the tree
  // down, and a long runtime message never fit its width.
  const fail = (text: string) => {
    copyOutcome.invalidate()
    notifyError(text, { key: 'dev-sidebar-action' })
    props.announce(text)
  }
  /**
   * A session start that failed: said at once, and kept on the project (its center says why)
   * until the next start, so a refusal never reads as a session still starting (adea#336).
   */
  const failStart = (projectId: string, text: string) => {
    fail(text)
    props.pendingStarts?.failStart(projectId, text)
  }

  const copyText = (text: string, label: string) => {
    const current = copyOutcome.begin()
    void writeClipboardText(text).then(
      () => {
        if (current()) props.announce(`${label} copied.`)
      },
      () => {
        if (current()) fail(`${label} could not be copied.`)
      }
    )
  }

  const leafLabel = (leaf: NavLeaf, project: NavProject) => adapter.leafLabel(leaf, project).text

  const runAction = async (
    run: (actions: Awaited<ReturnType<typeof loadActions>>, scope: Scope) => Promise<unknown>
  ) => {
    const scope = props.scope
    if (!scope) {
      fail('Dev Runtime isn’t ready yet.')
      return
    }
    await run(await loadActions(), scope)
  }

  /** The project's sessions that are still listed (not archived). */
  const liveSessionsOf = (projectId: string): readonly DevNavSessionRef[] => {
    // A row of another of the project's folders holds the sessions its leaves show.
    if (otherFolderRow({ id: projectId })) {
      const row = allProjects().find((project) => project.id === projectId)
      const seen = new Map<string, DevNavSessionRef>()
      for (const leaf of row?.leaves ?? [])
        for (const session of source().targets.get(leaf.id)?.sessions ?? [])
          if (session.state !== 'archived') seen.set(session.id, session)
      return [...seen.values()]
    }
    const binding =
      source().projects.get(projectId)?.binding ??
      props.bindings.find((candidate) => candidate.id === projectId)
    return binding?.sessions.filter((session) => session.state !== 'archived') ?? []
  }

  const archiveSessions = async (
    sessions: readonly DevNavSessionRef[],
    label: string
  ): Promise<string | undefined> => {
    const scope = props.scope
    if (!scope) return 'Dev Runtime isn’t ready yet.'
    const actions = await loadActions()
    const failures: string[] = []
    // Closed one by one: a session no agent was prompted in is deleted, not archived.
    for (const session of sessions) {
      const result = await actions.closeSession(props.runtime, scope, session)
      if (!result.ok) failures.push(result.message)
    }
    await props.onBindingsChanged()
    if (failures.length > 0)
      return sessions.length === 1
        ? `${label} could not be archived: ${failures[0]}`
        : `${failures.length} of ${sessions.length} sessions could not be archived: ${failures[0]}`
    props.announce(`${label} archived.`)
    return undefined
  }

  /**
   * Closes one session (its tab's close button, or Archive on its row): archived when it had
   * activity, deleted when it had none. The session leaves the tabs and the list at once; a refusal
   * brings it back with the reason.
   */
  const closeOneSession = async (
    session: DevNavSessionRef,
    label: string
  ): Promise<string | undefined> => {
    const scope = props.scope
    if (!scope) return 'Dev Runtime isn’t ready yet.'
    setClosingSessionIds((ids) => new Set(ids).add(session.id))
    try {
      const actions = await loadActions()
      const result = await actions.closeSession(props.runtime, scope, session)
      await props.onBindingsChanged()
      if (!result.ok) return `${label} could not be archived: ${result.message}`
      props.announce(result.value === 'deleted' ? `${label} closed.` : `${label} archived.`)
      return undefined
    } finally {
      setClosingSessionIds((ids) => {
        const next = new Set(ids)
        next.delete(session.id)
        return next
      })
    }
  }

  /**
   * A session tab's "Open in new window" (adea#404): the horizontal layout lists a project's
   * sessions only as tabs, so the tab is where one session pops out, as its row does in the
   * vertical layout.
   */
  const openTabInNewWindow = (leafId: string) => {
    const project = selectedNavProject()
    const leaf = project?.leaves.find((candidate) => candidate.id === leafId)
    if (project && leaf) leafAction('open-in-new-window', leaf, project)
  }
  const leafAction = (id: NavMenuItemId, leaf: NavLeaf, project: NavProject, choice?: string) => {
    if (id === 'open-in-new-window') {
      const target = source().targets.get(leaf.id)
      const sessionId = target ? sessionForLeaf(target) : undefined
      if (!sessionId) fail(`${leafLabel(leaf, project)} is not listed by the runtime yet.`)
      else
        props.openInNewWindow?.({
          kind: 'session',
          projectId: ownerRowOf(project).id,
          sessionId,
          title: leafLabel(leaf, project),
        })
      return
    }
    const folder = source().locationTargets.get(leaf.id)
    if (folder?.project) {
      projectFolderAction(id, folder)
      return
    }
    if (id === 'remove-folder') {
      const local = extraLocalFolder(leaf)
      if (local)
        setDialog({
          kind: 'remove-folder',
          projectId: local.projectId,
          projectName: project.name,
          folderId: local.id,
          folderName: folderName(local),
          where: LOCAL_HOST.title,
          leafId: leaf.id,
          local: true,
        })
      return
    }
    const target = source().targets.get(leaf.id)
    const label = leafLabel(leaf, project)
    if (id === 'copy-link') {
      copyText(
        leafLink(ownerRowOf(project).id, target ? sessionForLeaf(target) : undefined),
        'Link'
      )
      return
    }
    if (id === 'pin' || id === 'unpin') {
      updateMarks((current) => setDevNavMark(current, 'pinnedLeaves', leaf.id, id === 'pin'))
      props.announce(`${label} ${id === 'pin' ? 'pinned' : 'unpinned'}.`)
      return
    }
    if (id === 'mark-unread' || id === 'mark-read') {
      updateMarks((current) =>
        setDevNavMark(current, 'unreadLeaves', leaf.id, id === 'mark-unread')
      )
      return
    }
    if (id === 'sleep') {
      void sleepLeaf(leaf.id, label)
      return
    }
    if (id === 'wake') {
      wakeLeaf(leaf.id)
      return
    }
    if (id === 'add-to-group' || id === 'remove-from-group') {
      leafGroupAction(leaf.id, id, choice)
      return
    }
    if (isSessionLeafId(leaf.id)) {
      const session = target?.sessions[0]
      if (!session) fail(`${label} is not listed by the runtime yet.`)
      else if (id === 'restart-session') props.onRestartSandbox?.(session.id)
      else if (id === 'rename')
        setDialog({ kind: 'rename-session', session, label, leafId: leaf.id })
      else if (id === 'archive') {
        // Archiving only takes the session off the list, and the archive shelf restores it, so
        // it needs no confirmation. A session with no activity is deleted instead (closeSession).
        void closeOneSession(session, label).then((error) => {
          if (error) fail(error)
          else updateMarks((current) => clearDevNavUnread(current, [leaf.id]))
        })
      }
      return
    }
    // Closing a worktree's row or tab (Archive, Close, ×, the shortcut) closes its sessions: each
    // Worktree session is archived with its own worktree, so the row leaves the list and the
    // session waits in Archived sessions with Restore and Delete (#336 Q32). This also clears a
    // row left behind by a worktree archived on its own. A row with no session archives the
    // worktree itself, after its confirmation.
    const sessions = target?.sessions ?? []
    if (id === 'archive' && sessions.length > 0) {
      void closeLeafSessions(sessions, label).then(async (error) => {
        // The worktree was archived with its sessions: the list reads it again, so its row goes.
        if (target?.worktree?.kind !== 'primary') await refresh()
        if (error) fail(error)
        else updateMarks((current) => clearDevNavUnread(current, [leaf.id]))
      })
      return
    }
    worktreeAction(id, target?.worktree, label)
  }

  /** Closes every session of a row, one at a time; the first refusal is said. */
  const closeLeafSessions = async (
    sessions: readonly DevNavSessionRef[],
    label: string
  ): Promise<string | undefined> => {
    let failure: string | undefined
    for (const session of sessions) {
      const error = await closeOneSession(
        session,
        sessions.length === 1 ? label : session.title || label
      )
      failure ??= error
    }
    return failure
  }

  /** Whether the workspace has the project. Before its list is read every project counts as listed. */
  const projectListed = (projectId: string) => {
    const listed = props.host?.projects
    return (
      !listed ||
      listed.some((project) => project.id === projectId) ||
      (props.pendingStarts?.projects().some((project) => project.id === projectId) ?? false)
    )
  }
  /** The record that still ties a machine's folder to a project removed from the workspace. */
  const orphanFolderOf = (rootId: string) =>
    projectFolders().find((folder) => folder.rootId === rootId && !projectListed(folder.projectId))
  /** The machines Add folder offers, each with its approved folders that no project has. */
  const addFolderMachines = () => {
    const attached = new Set(
      projectFolders().flatMap((folder) =>
        folder.rootId && projectListed(folder.projectId) ? [folder.rootId] : []
      )
    )
    const hosts = source().machineHosts
    return usedLocations().map((location) => ({
      machine: location.machine,
      title: hosts.get(machineProjectId(location.machine))?.title ?? location.machine,
      connected: location.connection === 'connected',
      roots: location.roots
        .filter((root) => !attached.has(root.id) && !root.needsApproval)
        .map((root) => ({ id: root.id, label: root.label, path: root.path })),
    }))
  }

  /** The account and paired machines this computer may start work on (a `full` grant there). */
  const controllablePeers = () =>
    usedPeers().flatMap((peer) =>
      peer.waiting === undefined && peer.access === 'full' ? [peer] : []
    )

  /** The Add project palette's sources for those machines; their folders are browsed there. */
  const peerProjectSources = () =>
    controllablePeers().map((peer) => ({
      machine: `${PEER_SOURCE_PREFIX}${peer.machineId}`,
      title: peerTitle(peer),
      connected: peer.state === 'reachable',
    }))

  /**
   * A folder on another machine became a project there: list it, then start its first session on
   * that machine, as a new project here starts one here.
   */
  const onPeerProjectImported = async (
    peer: Readonly<{ machineId: string }>,
    title: string,
    projectId: string | undefined
  ) => {
    await refresh(true)
    props.announce(`Project added on ${title}.`)
    if (!projectId) return
    const navId = peerProjectId(peer.machineId, projectId)
    const project = source()
      .tree.workspaces.flatMap((workspace) => workspace.projects ?? [])
      .find((candidate) => candidate.id === navId)
    if (project) createPeerLeaf(project)
  }

  /** Add folder: a failure message, or undefined once the folder is in the project. */
  const addFolderTo = async (
    project: Readonly<{ projectId: string; name: string }>,
    folder: Readonly<
      | { kind: 'local'; absolutePath: string }
      | { kind: 'root'; rootId: string }
      | { kind: 'machine-path'; machine: string; path: string }
    >
  ): Promise<string | undefined> => {
    const scope = props.scope
    if (!scope) return 'Dev Runtime isn’t ready yet.'
    const actions = await loadActions()
    const result = await actions.addProjectFolder(
      props.runtime,
      scope,
      { projectId: project.projectId, ...folder },
      orphanFolderOf
    )
    if (!result.ok) return result.message
    // A folder on this computer is one more repository of the project's binding.
    if (folder.kind === 'local') await props.onBindingsChanged()
    await refresh()
    props.announce(`Folder added to ${project.name}.`)
    return undefined
  }

  /** Lists folders inside a machine's approved folders for the path field's typeahead. */
  const machineBrowse = (machine: string) => {
    const scope = props.scope
    const roots = (
      locations().find((location) => location.machine === machine)?.roots ?? []
    ).filter((root) => !root.needsApproval)
    if (!scope || roots.length === 0) return undefined
    return async (directoryPath: string) =>
      (await loadActions()).machineFolderBrowse(props.runtime, scope, roots)(directoryPath)
  }

  /**
   * A new project on another machine (adea#326): the folder is approved there first (a typed path)
   * or already approved (a listed one), then the project is created and bound to that machine and
   * folder. A failure message, or undefined once the project is listed.
   */
  const addProjectOnMachine = async (
    machine: string,
    folder: Readonly<{ kind: 'root'; rootId: string } | { kind: 'machine-path'; path: string }>
  ): Promise<string | undefined> => {
    const scope = props.scope
    const create = props.host?.onCreateProject
    if (!scope) return 'Dev Runtime isn’t ready yet.'
    if (!create) return 'Projects cannot be added here.'
    const actions = await loadActions()
    let host = machine
    let rootId: string
    let path: string
    if (folder.kind === 'root') {
      rootId = folder.rootId
      const holder = locations().find((entry) => entry.roots.some((root) => root.id === rootId))
      host = holder?.machine ?? machine
      path = holder?.roots.find((root) => root.id === rootId)?.path ?? ''
    } else {
      const approved = await actions.approveMachineFolder(props.runtime, scope, {
        machine: host,
        path: folder.path,
      })
      if (!approved.ok) return approved.message
      rootId = approved.value
      path = folder.path
    }
    const title = source().machineHosts.get(machineProjectId(host))?.title ?? host
    const name = clampProjectName(path.split('/').filter(Boolean).at(-1) ?? host)
    let projectId: string
    try {
      projectId = await create(name, { sourceKind: 'repository' })
    } catch (error) {
      return message(error, 'The project could not be created.')
    }
    const bound = await actions.addProjectFolder(
      props.runtime,
      scope,
      { projectId, kind: 'root', rootId },
      orphanFolderOf
    )
    if (!bound.ok) {
      // A workspace project made for a folder that never bound goes with it, as with a local add.
      await props.host?.onDeleteProject?.(projectId).catch(() => undefined)
      return bound.message
    }
    await refresh()
    props.announce(`${name} added on ${title}.`)
    props.onSelectSession(projectId, null)
    return undefined
  }

  /** A project's folder on another machine: copy its path, or take it out of the project. */
  const projectFolderAction = (id: NavMenuItemId, folder: DevNavLocationTarget) => {
    const owner = folder.project
    if (!owner) return
    if (id === 'copy-path') {
      copyText(folder.root.path, 'Path')
      return
    }
    if (id !== 'remove-folder') return
    const listed = projectFolders().find((entry) => entry.id === owner.folderId)
    setDialog({
      kind: 'remove-folder',
      projectId: owner.id,
      projectName: owner.name,
      folderId: owner.folderId,
      folderName: listed ? folderName(listed) : folder.root.label,
      where: folder.machineTitle,
      leafId: folder.leafId,
      local: false,
    })
  }

  /**
   * A project's folder on this computer other than its main one: the checkout row of a repository
   * that is not the project's first. Its folder, when the folder list has it.
   */
  const extraLocalFolder = (leaf: NavLeaf): DevNavProjectFolder | undefined => {
    if (!production() || leaf.kind !== 'checkout') return undefined
    const target = source().targets.get(leaf.id)
    const record = target?.worktree
    if (!target || record?.kind !== 'primary' || !record.repoId) return undefined
    const main = source().projects.get(target.projectId)?.binding?.repoIds?.[0]
    if (!main || record.repoId === main) return undefined
    return projectFolders().find(
      (folder) =>
        folder.projectId === target.projectId &&
        folder.hostId === 'local' &&
        folder.repoId === record.repoId
    )
  }

  /**
   * Remove from project, once confirmed. The folder stays where it is; a refusal (the project's
   * main folder, a session or worktree still in it) is said as the runtime words it.
   */
  const removeFolder = async (
    state: Extract<DialogState, { kind: 'remove-folder' }>
  ): Promise<undefined> => {
    await runAction(async (actions, scope) => {
      const result = await actions.removeProjectFolder(props.runtime, scope, {
        projectId: state.projectId,
        folderId: state.folderId,
      })
      if (!result.ok) {
        fail(`${state.folderName} could not be removed: ${result.message}`)
        return
      }
      if (!state.local && props.selectedLocationId === state.leafId)
        props.onSelectLocation?.(undefined)
      // A folder on this computer was one of the project's repositories.
      if (state.local) await props.onBindingsChanged()
      await refresh()
      props.announce(`${state.folderName} removed from ${state.projectName}.`)
    })
    return undefined
  }

  /** Worktrees OFF: the project row's ⋯ menu acts on the project's checkout. */
  const projectCheckoutAction = (id: NavMenuItemId, project: NavProject) =>
    worktreeAction(id, primaryCheckout(project.id), project.name)

  /** The project row's ⋯ and right-click menu. */
  const projectRowAction = (id: NavMenuItemId, project: NavProject, choice?: string) => {
    if (id === 'hide') {
      hideRow(project)
      return
    }
    if (id === 'add-to-group' || id === 'remove-from-group') {
      const listed = groupProjectOf(project.id)
      groupAction(id, listed && { project: listed }, choice)
      return
    }
    const other = otherFolderRow(project)
    if (other) {
      const owner = ownerRowOf(project)
      if (id === 'remove-folder') confirmRemoveFolder(owner, other.folderId)
      else if (id === 'settings') openProjectSettings(owner)
      else if (
        id === 'pin' ||
        id === 'unpin' ||
        id === 'mark-all-read' ||
        id === 'archive-sessions'
      )
        projectRowActionOn(id, project)
      else
        worktreeAction(
          id,
          other.repoId ? primaryCheckout(other.projectId, other.repoId) : undefined,
          project.name
        )
      return
    }
    projectRowActionOn(id, project, choice)
  }
  const projectRowActionOn = (id: NavMenuItemId, project: NavProject, choice?: string) => {
    if (id === 'open-in-new-window') {
      props.openInNewWindow?.({ kind: 'project', projectId: project.id, title: project.name })
      return
    }
    if (id === 'new-session-in') {
      if (choice) newSession(project, choice)
      return
    }
    if (id === 'remove-folder') {
      if (choice) confirmRemoveFolder(project, choice)
      return
    }
    if (id === 'pin' || id === 'unpin') {
      updateMarks((current) => setDevNavMark(current, 'pinnedProjects', project.id, id === 'pin'))
      props.announce(`${project.name} ${id === 'pin' ? 'pinned' : 'unpinned'}.`)
    } else if (id === 'settings') openProjectSettings(project)
    else if (id === 'task-folders') openTaskFolders(project)
    else if (id === 'add-folder')
      setDialog({ kind: 'add-folder', projectId: project.id, name: project.name })
    else if (id === 'mark-all-read')
      updateMarks((current) =>
        clearDevNavUnread(
          current,
          project.leaves.map((leaf) => leaf.id)
        )
      )
    else if (id === 'archive-sessions')
      setDialog({
        kind: 'archive-sessions',
        projectId: project.id,
        name: project.name,
      })
    else if (id === 'remove') openProjectConfirm('delete-project', project)
    else projectCheckoutAction(id, project)
  }

  const worktreeAction = (
    id: NavMenuItemId,
    record: DevNavWorktreeRecord | undefined,
    label: string
  ) => {
    if (id === 'copy-path') {
      if (record?.canonicalRoot) copyText(record.canonicalRoot, 'Path')
      else fail('This checkout has no reported path yet.')
      return
    }
    if (!record) {
      fail(`${label} is not listed by the runtime yet.`)
      return
    }
    if (id === 'project-actions') openProjectActions(record, label)
    else if (id === 'rename') setDialog({ kind: 'rename-worktree', record, label })
    else if (id === 'archive') setDialog({ kind: 'archive-worktree', record, label })
    else if (id === 'open-in-finder')
      void runAction(async (actions, scope) => {
        const result = await actions.openWorktreeExternally(props.runtime, scope, record)
        if (!result.ok) fail(`${label} could not be opened: ${result.message}`)
      })
    else if (id === 'open-in-editor') {
      const editor = props.openInEditor?.()
      if (!editor) fail('Choose a default editor in Settings first.')
      else
        void runAction(async (actions, scope) => {
          const result = await actions.openWorktreeExternally(
            props.runtime,
            scope,
            record,
            editor.id
          )
          if (!result.ok) fail(`${label} could not be opened in ${editor.label}: ${result.message}`)
        })
    } else if (id === 'open-in-terminal') {
      const terminal = props.openInTerminal?.()
      if (!terminal) fail('Choose a default terminal app in Settings first.')
      else
        void runAction(async (actions, scope) => {
          const result = await actions.openWorktreeExternally(
            props.runtime,
            scope,
            record,
            terminal.id
          )
          if (!result.ok)
            fail(`${label} could not be opened in ${terminal.label}: ${result.message}`)
        })
    } else if (id === 'delete')
      void runAction(async (actions, scope) => {
        const plan = await actions.planWorktreeCleanup(props.runtime, scope, record)
        if (!plan.ok) fail(`${label} cannot be deleted: ${plan.message}`)
        else setDialog({ kind: 'delete-worktree', record, label, plan: plan.value })
      })
  }

  const projectAction = (id: NavMenuItemId, project: NavProject) => {
    if (id === 'share') props.host?.onShareProject?.(project.id)
    else if (id === 'archive' || id === 'delete')
      openProjectConfirm(id === 'archive' ? 'archive-project' : 'delete-project', project)
  }

  /** Ends the terminals of the project's machine folders along with it; the dialog's choice. */
  const [endMachineTerminals, setEndMachineTerminals] = createSignal(true)
  /**
   * The live terminals in that project's folders on machines, once read (adea#347). Beside the
   * dialog's state, not in it: a new state makes a new dialog, and the open one lost the press or
   * the focus it had when the read answered.
   */
  const [projectTerminals, setProjectTerminals] =
    createSignal<
      Readonly<{ projectId: string; terminals: readonly MachineFolderTerminal[]; text: string }>
    >()
  /**
   * Asks before archiving or removing a project. Its folders on machines keep no session record,
   * so their live terminals are read and listed, with an offer to end them (adea#347 Q18/Q32).
   */
  const openProjectConfirm = (
    kind: 'archive-project' | 'delete-project',
    project: Pick<NavProject, 'id' | 'name'>
  ) => {
    setEndMachineTerminals(true)
    setProjectTerminals(undefined)
    setDialog({ kind, projectId: project.id, name: project.name })
    const scope = props.scope
    const folders = machineFoldersOf(project.id)
    if (!scope || folders.length === 0) return
    void loadActions()
      .then(async (actions) => {
        const terminals = await actions.listMachineFolderTerminals(props.runtime, scope, folders)
        if (terminals.length === 0) return
        const text = actions.machineTerminalsSummary(terminals)
        setProjectTerminals({ projectId: project.id, terminals, text })
      })
      .catch(() => undefined)
  }
  /** The project's folders on SSH machines that this computer lists, with their location sessions. */
  const machineFoldersOf = (projectId: string): readonly MachineFolderRef[] =>
    projectFolders().flatMap((folder) => {
      if (folder.projectId !== projectId || folder.hostId === 'local' || !folder.rootId) return []
      const target = source().locationTargets.get(folder.rootId)
      return target
        ? [
            {
              rootId: target.root.id,
              runtimeSessionId: target.root.runtimeSessionId,
              machineTitle: target.machineTitle,
            },
          ]
        : []
    })

  /**
   * The project's main checkout (its first repository's, when the project has more than one
   * folder here), or with `repoId` that repository's own checkout. A checkout the list has not
   * reported yet is undefined.
   */
  const primaryCheckout = (projectId: string, repoId?: string) => {
    if (repoId !== undefined)
      return worktrees().find(
        (record) =>
          record.projectId === projectId &&
          record.kind === 'primary' &&
          record.repoId === repoId &&
          !record.archived
      )
    const primaries = [...source().targets.values()].flatMap((target) =>
      target.projectId === projectId && target.worktree?.kind === 'primary' ? [target.worktree] : []
    )
    const main = source().projects.get(projectId)?.binding?.repoIds?.[0]
    return primaries.find((record) => record.repoId === main) ?? primaries[0]
  }
  /** A row's own checkout: the project's main one, or its other folder's when the row is one. */
  const checkoutOfRow = (rowId: string) => {
    const row = otherFolderRow({ id: rowId })
    if (!row) return primaryCheckout(rowId)
    return row.hostId === 'local' && row.repoId
      ? primaryCheckout(row.projectId, row.repoId)
      : undefined
  }

  // ─── Where New session starts (adea#316) ──────────────────────────────────
  /** Bumped as a folder is picked, so the check in the pickers follows it. */
  const [folderPicks, setFolderPicks] = createSignal(0)
  /**
   * The folder a project row starts in: with one row per folder (adea#326) its own folder only, so
   * the row never offers to start on another machine.
   */
  const startFoldersOf = (project: NavProject): readonly DevStartFolder[] => {
    const all = allStartFoldersOf(project)
    const row = instanceOf(project.id)
    const several = [...source().instanceRows.values()].some(
      (other) => other.projectId === project.id && !other.main
    )
    return row && several ? all.filter((folder) => folder.id === row.folderId) : all
  }
  /** Every folder of a project, on this computer and on machines. */
  const allStartFoldersOf = (project: NavProject): readonly DevStartFolder[] => {
    if (project.machine || source().peerProjects.has(project.id)) return []
    const binding = source().projects.get(project.id)?.binding
    return projectStartFolders({
      projectId: project.id,
      repoIds: binding?.repoIds ?? [],
      folders: projectFolders(),
      locationTargets: source().locationTargets,
      localHost: LOCAL_HOST,
      rootHost: (rootId) => project.leaves.find((leaf) => leaf.id === rootId)?.host,
    })
  }
  /** The project's folders as a "Start in" list, the one New session uses checked. */
  const startFolderChoices = (project: NavProject): readonly NavMenuChoice[] => {
    folderPicks()
    const folders = startFoldersOf(project)
    if (folders.length < 2) return []
    const current = chosenStartFolder(folders, readNewSessionFolder(project.id))
    return folders.map((folder) => ({
      value: folder.id,
      label: folder.name,
      detail: folder.where,
      host: folder.host,
      checked: folder.id === current?.id,
    }))
  }

  /** The project's folders other than its main one, for the project row's "Remove folder". */
  const removableFolderChoices = (project: NavProject): readonly NavMenuChoice[] =>
    startFoldersOf(project)
      .filter((folder) => !folder.main)
      .map((folder) => ({
        value: folder.id,
        label: folder.name,
        detail: folder.where,
        host: folder.host,
      }))

  /** Asks before taking one of the project's folders (by its folder id) out of it. */
  const confirmRemoveFolder = (project: NavProject, folderId: string) => {
    const folder = allStartFoldersOf(project).find((entry) => entry.id === folderId)
    if (!folder || folder.main) return
    setDialog({
      kind: 'remove-folder',
      projectId: project.id,
      projectName: project.name,
      folderId: folder.id,
      folderName: folder.name,
      where: folder.where,
      leafId: folder.location?.leafId ?? folder.id,
      local: folder.location === undefined,
    })
  }

  /**
   * New session: starts at once in the folder last used for the project (its main folder until
   * another is picked). Picking a folder (`folderId`) starts there and remembers it. `mode` is the
   * New session menu's choice for this session only.
   */
  const newSession = (project: NavProject, folderId?: string, mode?: ExecutionMode) => {
    // A row of another of the project's folders starts there, in the project (adea#326).
    const row = otherFolderRow(project)
    if (row) {
      const owner = ownerRowOf(project)
      const folder = allStartFoldersOf(owner).find((entry) => entry.id === row.folderId)
      if (!folder) {
        fail(`${project.name} on ${row.hostTitle} is not listed yet.`)
        return
      }
      startInFolder(owner, folder, mode)
      return
    }
    const folders = startFoldersOf(project)
    if (folderId !== undefined && folders.some((folder) => folder.id === folderId)) {
      writeNewSessionFolder(project.id, folderId)
      setFolderPicks((count) => count + 1)
    }
    startInFolder(
      project,
      chosenStartFolder(folders, folderId ?? readNewSessionFolder(project.id)),
      mode
    )
  }

  /** Starts a session in one of `project`'s folders: its main one when `folder` is absent. */
  const startInFolder = (
    project: NavProject,
    folder: DevStartFolder | undefined,
    mode?: ExecutionMode
  ) => {
    if (!folder || folder.main) {
      createLeaf(project, false, undefined, mode)
      return
    }
    if (folder.location) {
      // A machine's folder runs its terminals there, as Local. A one-shot Worktree or Sandbox
      // cannot start there: say why rather than opening the folder as if it had (adea#347 Q10).
      const capability = mode ? executionFor(project).capabilities[mode] : undefined
      if (mode && mode !== 'local' && capability && capability.state !== 'ready') {
        fail(capability.hint)
        return
      }
      setPendingLeafId(undefined)
      props.onSelectLocation?.(folder.location)
      return
    }
    createLeaf(project, false, folder.repoId, mode)
  }

  /** What a new worktree in `project` branches from, or why it cannot be made. */
  const newWorktreeFor = (
    project: NavProject,
    inRepoId?: string
  ): Extract<DialogState, { kind: 'new-worktree' }> | Readonly<{ error: string }> | undefined => {
    // A row of another of the project's folders branches from that folder's own checkout.
    const row = otherFolderRow(project)
    if (row)
      return row.hostId === 'local' && row.repoId
        ? newWorktreeFor(ownerRowOf(project), row.repoId)
        : undefined
    const binding = source().projects.get(project.id)?.binding
    if (!binding || binding.source === 'none') return undefined
    const checkout = primaryCheckout(project.id, inRepoId)
    const repoId = inRepoId ?? checkout?.repoId ?? binding.repoIds?.[0] ?? binding.repository
    // New worktrees branch from the project's default base, else the checkout's current branch.
    // The default base is the main folder's: another folder's worktree branches from its own.
    const projectBase = inRepoId === undefined || inRepoId === binding.repoIds?.[0]
    const baseRef =
      (projectBase ? binding.branch : '') || checkout?.headRef || checkout?.branchRef || 'HEAD'
    if (!repoId) return { error: `${project.name} has no registered repository to branch from.` }
    const baseRefs = [
      ...new Set(
        [baseRef, checkout?.headRef, checkout?.branchRef].filter(
          (ref): ref is string => typeof ref === 'string' && ref !== ''
        )
      ),
    ]
    return { kind: 'new-worktree', project, repoId, baseRef, baseRefs }
  }

  /** Reads the register and the worktree list side by side: what a session start looks at. */
  const readBindingsAndWorktrees = () =>
    Promise.all([Promise.resolve(props.onBindingsChanged()), refresh()]).then(
      () => undefined,
      () => undefined
    )

  /** Marks a project's session start in flight until `work` settles: its center shows the
   *  terminal coming instead of a "no session" page. */
  const whileStarting = (projectId: string, work: () => Promise<unknown>): void => {
    const end = props.pendingStarts?.beginStart(projectId)
    void work()
      .catch((error: unknown) =>
        failStart(projectId, message(error, 'The session could not start.'))
      )
      .finally(() => end?.())
  }

  /**
   * Shows a session the sidebar just created at once, with what its first terminal needs: the
   * projection and the worktree list catch up behind it rather than in front of it.
   */
  const openCreatedSession = (
    projectId: string,
    created: Readonly<{
      id: string
      generation: number
      worktreeId: string
      repoId: string
      executionMode?: ExecutionMode
      access?: SessionAccess
    }>,
    mark?: (phase: string) => void
  ) => {
    setPendingLeafId(undefined)
    props.onSelectSession(projectId, created.id, {
      created: true,
      session: {
        worktreeId: created.worktreeId,
        repoId: created.repoId,
        generation: created.generation,
        // A Sandbox session is drawn as its own row from the start, never as the checkout's.
        ...(created.executionMode ? { executionMode: created.executionMode } : {}),
        ...(created.access ? { access: created.access } : {}),
      },
    })
    mark?.('session shown')
    void props.onBindingsChanged()
    void refresh()
    void readGitButler()
  }

  /** New session in a project on a directly controlled machine: it starts there (adea#315). */
  const createPeerLeaf = (project: NavProject, mode?: ExecutionMode): boolean => {
    const peer = source().peerProjects.get(project.id)
    if (!peer) return false
    if (peer.access !== 'full') {
      fail(`${peer.machineTitle} lets this computer look, not start sessions.`)
      return true
    }
    if (
      (mode === 'sandbox' && !peer.sandboxSessions) ||
      (mode === 'worktree' && !peer.worktreeSessions)
    ) {
      fail(`${EXECUTION_MODE_LABELS[mode]} is unavailable on ${peer.machineTitle}.`)
      return true
    }
    props.announce(`Starting a session on ${peer.machineTitle}…`)
    whileStarting(project.id, async () => {
      const { startPeerSession } = await import('../peers/peer-session-controller')
      const started = await startPeerSession(props.runtime, peer.scope, peer.project.id, mode)
      if (!started.ok) {
        fail(`A session could not start on ${peer.machineTitle}: ${started.message}`)
        return
      }
      await refresh(true)
      const target = source().peerTargets.get(peerSessionLeafId(peer.machineId, started.sessionId))
      if (target) {
        props.onSelectLocation?.(undefined)
        props.onSelectPeer?.(target)
      }
    })
    return true
  }

  const createLeaf = (
    project: NavProject,
    afterReload = false,
    repoId?: string,
    mode?: ExecutionMode
  ) => {
    // A row of another of the project's folders starts in that folder, in the project.
    if (otherFolderRow(project)) {
      newSession(project, undefined, mode)
      return
    }
    if (createPeerLeaf(project, mode)) return
    const next = newWorktreeFor(project, repoId)
    if (!next) {
      // A project whose only folders are on other machines starts there: its first such folder
      // opens, and its terminals and harnesses run on that machine through the folder's root.
      const remoteFolder = [...source().locationTargets.values()].find(
        (target) => target.project?.id === project.id
      )
      if (remoteFolder) {
        setPendingLeafId(undefined)
        props.onSelectLocation?.(remoteFolder)
        return
      }
      // Before the register is read (or just after a project was added, before the read that
      // lists its folder comes back) the project looks like one without code: read it, then decide.
      if (production() && !afterReload) {
        whileStarting(project.id, async () => {
          await readBindingsAndWorktrees()
          const current = activeProjects().find((candidate) => candidate.id === project.id)
          createLeaf(current ?? project, true, repoId, mode)
        })
        return
      }
      // A session is always in its project's folder. A project with no folder on this device gets
      // one now: the picker opens for it.
      if (production()) {
        const binding = source().projects.get(project.id)?.binding
        console.warn(
          `[dev-sidebar] no folder for project ${project.id}: ` +
            (binding
              ? `binding source ${binding.source ?? 'local_repo'}, ${binding.repoIds?.length ?? 0} repo(s)`
              : `no binding among ${props.bindings.length} listed (${props.bindings.map(({ id }) => id).join(', ')})`)
        )
        fail(`${project.name} has no folder on this device yet. Choose its folder to start.`)
        setDialog({ kind: 'add-repository', projectId: project.id, name: project.name })
      } else fail(`${project.name} has no local repository on this device.`)
      return
    }
    if ('error' in next) {
      fail(next.error)
      return
    }
    // A remote-only project has no checkout to share; it keeps its worktrees.
    const remoteOnly = source().projects.get(project.id)?.binding?.source === 'remote_only'
    const execution = executionFor(project, mode)
    const capability = execution.capabilities[execution.mode]
    if (
      (execution.mode === 'sandbox' || !remoteOnly) &&
      (capability.state !== 'ready' || (execution.mode === 'sandbox' && remoteOnly))
    ) {
      const hint =
        capability.state !== 'ready'
          ? ` ${capability.hint}`
          : " Sandboxes start from the project's main checkout."
      failStart(
        project.id,
        `${EXECUTION_MODE_LABELS[execution.mode]} can't start in ${project.name}.${hint}`
      )
      return
    }
    if (execution.mode === 'sandbox') {
      whileStarting(project.id, () => startSessionInSandbox(project, repoId))
      return
    }
    if (execution.mode === 'local' && !remoteOnly) {
      whileStarting(project.id, () => startSessionInCheckout(project, repoId))
      return
    }
    // Worktree: New session starts at once on a fresh worktree with a suggested branch name, and
    // its first terminal opens into the default harness. Naming a branch first is what the New
    // worktree row is for.
    whileStarting(project.id, () => startSessionInNewWorktree(next))
  }

  /**
   * A locked review (adea#452): a new Sandbox session that can read the project and change
   * nothing. Always its own launch; the host refuses it where it cannot enforce the lock, and
   * nothing starts unlocked instead.
   */
  const startLockedReview = (project: NavProject): void => {
    const folder = chosenStartFolder(startFoldersOf(project), readNewSessionFolder(project.id))
    whileStarting(project.id, () =>
      startSessionInSandbox(project, folder?.main ? undefined : folder?.repoId, 'locked_read_only')
    )
  }

  const takenBranchNames = (projectId: string) =>
    worktrees()
      .filter((record) => record.projectId === projectId)
      .flatMap((record) => [record.branchRef, record.headRef])
      .filter((ref): ref is string => typeof ref === 'string')

  const startSessionInNewWorktree = async (
    state: Extract<DialogState, { kind: 'new-worktree' }>
  ): Promise<void> => {
    const branchName = suggestWorktreeName(takenBranchNames(state.project.id))
    const mark = import.meta.env.DEV ? startDevTiming('new session (worktree)') : undefined
    props.announce(`Starting a session in ${state.project.name}…`)
    let problem = await createWorktreeSession(state, branchName, true, mark)
    if (problem?.code === 'invalid_state') {
      const plain = await recheckPlainFolders(state.project.id, state.repoId)
      if (plain === 'git') problem = await createWorktreeSession(state, branchName, true, mark)
      else if (plain) {
        // Part of a repository, or without Git: it has no worktrees, so the session works in the
        // folder itself.
        await startSessionInCheckout(state.project, state.repoId)
        return
      }
    }
    // The name is ADEA's own pick, and a branch outlives its worktree (closed, deleted), which the
    // list above cannot show: a taken one is made unique, never a session that did not start.
    if (problem?.code === 'name_collision')
      problem = await createWorktreeSession(
        state,
        `${branchName}-${Date.now().toString(36).slice(-5)}`,
        true,
        mark
      )
    if (!problem || problem.cancelled) return
    // The folder prompt belongs to the New worktree dialog, which New session does not open.
    setWorktreeNeedsRoot(false)
    // A Worktree that failed never becomes a Local session in the project's checkout: the session
    // did not start, and the center says why (adea#336).
    failStart(
      state.project.id,
      `A session could not start in ${state.project.name}: ${problem.message}`
    )
  }

  const folderIsGit = async (projectId: string, repoId?: string) => {
    const scope = props.scope
    return scope
      ? (await loadActions()).projectFolderIsGit(props.runtime, scope, projectId, repoId)
      : undefined
  }

  const recheckPlainFolders = async (projectId: string, repoId?: string) => {
    const scope = props.scope
    return scope
      ? (await loadActions()).recheckPlainFolders(props.runtime, scope, projectId, repoId)
      : undefined
  }

  /**
   * The project's main checkout, read again a few times while it is not listed: the runtime lists
   * a just-added folder's checkout once it has proven the repository, which can land a moment
   * after the project itself. Answers in words why there is none.
   */
  const awaitPrimaryCheckout = async (project: NavProject, repoId?: string) => {
    let checkout = primaryCheckout(project.id, repoId)
    for (let attempt = 0; !checkout && attempt < CHECKOUT_READS; attempt += 1) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, CHECKOUT_RETRY_MS))
      await refresh()
      checkout = primaryCheckout(project.id, repoId)
    }
    if (checkout) return checkout
    if (await recheckPlainFolders(project.id, repoId)) await refresh()
    return (
      primaryCheckout(project.id, repoId) ??
      `${project.name}'s main checkout is not listed by the runtime yet. Try again in a moment.`
    )
  }

  /**
   * Worktrees OFF: "New session" starts a session in the main checkout (or in `repoId`'s, a
   * folder picked for it); the runtime branches it.
   */
  const startSessionInCheckout = async (project: NavProject, repoId?: string): Promise<void> => {
    const mark = import.meta.env.DEV ? startDevTiming('new session (checkout)') : undefined
    const scope = props.scope
    if (!scope) {
      fail('Dev Runtime isn’t ready yet.')
      return
    }
    const checkout = await awaitPrimaryCheckout(project, repoId)
    if (typeof checkout === 'string') {
      failStart(project.id, checkout)
      return
    }
    props.announce(`Starting a session in ${project.name}…`)
    const actions = await loadActions()
    const created = await actions.startSessionOn(props.runtime, scope, project.id, checkout)
    if (import.meta.env.DEV) mark?.('session created')
    if (!created.ok) {
      failStart(project.id, `A session could not start in ${project.name}: ${created.message}`)
      return
    }
    openCreatedSession(project.id, created.value, mark)
  }

  /**
   * Sandbox (adea#329): a session whose sandbox is cloned from the project's main checkout. The
   * session opens once its sandbox is ready; a refusal or a failed sandbox says why, and nothing
   * starts in another mode instead.
   */
  const startSessionInSandbox = async (
    project: NavProject,
    repoId?: string,
    access?: 'locked_read_only'
  ): Promise<void> => {
    const mark = import.meta.env.DEV ? startDevTiming('new session (sandbox)') : undefined
    const scope = props.scope
    if (!scope) {
      fail('Dev Runtime isn’t ready yet.')
      return
    }
    const checkout = await awaitPrimaryCheckout(project, repoId)
    if (typeof checkout === 'string') {
      failStart(project.id, checkout)
      return
    }
    props.announce(`Starting a sandbox for ${project.name}…`)
    const [actions, sandbox] = await Promise.all([
      loadActions(),
      import('../execution/sandbox-session'),
    ])
    const created = await actions.startSessionOn(
      props.runtime,
      scope,
      project.id,
      checkout,
      'sandbox',
      access
    )
    if (import.meta.env.DEV) mark?.('session created')
    if (!created.ok) {
      const what = access ? LOCKED_REVIEW_LABEL : EXECUTION_MODE_LABELS.sandbox
      failStart(project.id, `${what} can't start in ${project.name}. ${created.message}`)
      return
    }
    // The new session is drawn and selected at once, so its center says what the sandbox waits
    // on ("Preparing sandbox"; "Waiting for Docker Sandboxes" past 15 s while it does not answer)
    // instead of the session that
    // was on show (#336 Q15). Its first terminal opens once the sandbox is ready.
    props.pendingStarts?.noteStart(project.id, sandbox.sandboxProgressLine(0))
    props.onSelectSession(project.id, created.value.id, {
      session: {
        worktreeId: created.value.worktreeId,
        repoId: created.value.repoId,
        generation: created.value.generation,
        executionMode: 'sandbox',
        ...(access ? { access } : {}),
      },
    })
    const report = await sandbox
      .waitForSandbox(props.runtime, scope, created.value.id, {
        onProgress: (progress, elapsedMs) =>
          props.pendingStarts?.noteStart(
            project.id,
            sandbox.sandboxProgressLine(elapsedMs, progress)
          ),
      })
      .catch(() => undefined)
    if (import.meta.env.DEV) mark?.('sandbox ready')
    if (report?.state !== 'ready') {
      // The center says "Session didn't start" with the reason, first: a project whose start failed
      // resolves to no session, so it never moves to another live session meanwhile (#336 Q15).
      failStart(
        project.id,
        `A sandbox could not start in ${project.name}: ${
          report ? sandbox.sandboxReportLine(report) : 'Docker Sandboxes did not answer.'
        }`
      )
      // A session whose sandbox never came up leaves no row: it is removed, with what its create
      // left in the project.
      if (report?.state === 'failed') {
        await actions.discardFailedSession(props.runtime, scope, created.value)
        props.pendingStarts?.dropSession(created.value.id)
        if (props.selectedSessionId === created.value.id) props.onSelectSession(project.id, null)
        void props.onBindingsChanged()
      }
      return
    }
    openCreatedSession(
      project.id,
      access ? { ...created.value, executionMode: 'sandbox', access } : created.value,
      mark
    )
  }

  // ─── New worktree popover (Worktrees ON) ──────────────────────────────────
  /** Which popover is open: the "New worktree" row's, or a project row's. */
  const [worktreePopover, setWorktreePopover] =
    createSignal<Readonly<{ anchor: 'row' | 'project'; projectId: string }>>()

  const activeProjects = () =>
    source()
      .tree.workspaces.find((workspace) => workspace.id === activeWorkspaceId())
      ?.projects?.filter((project) => !project.machine && !source().peerProjects.has(project.id)) ??
    []

  /** The selected project when it has a repository, else the first one that does. */
  const defaultWorktreeProject = (): NavProject | undefined => {
    const candidates = activeProjects()
      .filter((project) => {
        const next = newWorktreeFor(project)
        return next !== undefined && !('error' in next)
      })
      .toSorted((left, right) => left.sortOrder - right.sortOrder)
    return candidates.find((project) => project.id === props.selectedProjectId) ?? candidates.at(0)
  }

  const openWorktreePopover = (anchor: 'row' | 'project', project: NavProject | undefined) => {
    if (!project) {
      fail('Add a project with a git repository first.')
      return
    }
    const next = newWorktreeFor(project)
    if (!next) {
      if (production())
        setDialog({ kind: 'add-repository', projectId: project.id, name: project.name })
      return
    }
    if ('error' in next) {
      fail(next.error)
      return
    }
    setWorktreeNeedsRoot(false)
    setWorktreePopover({ anchor, projectId: project.id })
  }

  /** The project whose Task folders dialog is open (adea#401). */
  const [taskFolders, setTaskFolders] = createSignal<Readonly<{ id: string; name: string }>>()
  const openTaskFolders = (project: NavProject) => {
    if (!production() || !props.scope) return
    setTaskFolders({ id: project.id, name: project.name })
  }

  /** The worktree whose Project actions palette is open (adea#396). */
  const [projectActions, setProjectActions] =
    createSignal<Readonly<{ record: DevNavWorktreeRecord; label: string }>>()
  const openProjectActions = (record: DevNavWorktreeRecord, label: string) => {
    if (!production() || !props.scope) return
    setProjectActions({ record, label })
  }
  /** The shortcut: the selected session's worktree, else the selected project's checkout. */
  const openProjectActionsFromShortcut = () => {
    if (!production()) return
    const leafId = selectedLeafId()
    const record = leafId ? source().targets.get(leafId)?.worktree : undefined
    const project = selectedNavProject()
    if (record) {
      const leaf = project?.leaves.find((candidate) => candidate.id === leafId)
      openProjectActions(record, leaf && project ? leafLabel(leaf, project) : 'Worktree')
      return
    }
    const checkout = project ? checkoutOfRow(project.id) : undefined
    if (project && checkout) openProjectActions(checkout, project.name)
    else fail('Select a project with a folder on this computer to see its actions.')
  }
  onSettled(() => props.registerProjectActions?.(() => openProjectActionsFromShortcut()))

  // GitButler mode (worktrees off) keeps New worktree: it is a folder of its own beside the
  // checkout GitButler manages, so nothing there blocks it.
  const openNewWorktreeFromShortcut = () => {
    if (!production() || worktreeMode() === undefined) return
    openWorktreePopover('row', defaultWorktreeProject())
  }

  const popoverState = () => {
    const open = worktreePopover()
    const project = open
      ? activeProjects().find((candidate) => candidate.id === open.projectId)
      : undefined
    const next = project ? newWorktreeFor(project) : undefined
    return next && !('error' in next) ? next : undefined
  }

  const popoverTarget = () => {
    const state = popoverState()
    if (!state) return undefined
    const taken = takenBranchNames(state.project.id)
    return {
      projectName: state.project.name,
      baseRefs: state.baseRefs ?? [state.baseRef],
      suggestedName: suggestWorktreeName(taken),
    }
  }

  const submitPopover = (request: NewWorktreeRequest, authorize = false) => {
    const state = popoverState()
    if (!state) return Promise.resolve('This project is no longer listed.')
    const chosen = { ...state, baseRef: request.baseRef }
    return authorize
      ? authorizeWorktreeRoot(chosen, request.branchName, request.startSession)
      : submitNewWorktree(chosen, request.branchName, request.startSession)
  }

  const worktreePopoverProps = (anchor: 'row' | 'project', projectId?: string) => ({
    open:
      worktreePopover()?.anchor === anchor &&
      (projectId === undefined || worktreePopover()?.projectId === projectId),
    target: popoverTarget,
    onSubmit: (request: NewWorktreeRequest) => submitPopover(request),
    recovery: () =>
      worktreeNeedsRoot()
        ? {
            label: 'Choose the folder…',
            run: (request: NewWorktreeRequest) => submitPopover(request, true),
          }
        : undefined,
  })

  /** Worktrees ON: the highlighted "New worktree" row at the top of the projects. */
  const newWorktreeRow = () => (
    <NewWorktreePopover
      {...worktreePopoverProps('row')}
      onOpenChange={(open) =>
        open ? openWorktreePopover('row', defaultWorktreeProject()) : setWorktreePopover(undefined)
      }
    >
      <PopoverTrigger
        as={Button}
        type="button"
        variant="subtle"
        size="sm"
        class="w-full justify-start"
        data-slot="dev-new-worktree-row"
        aria-keyshortcuts={newWorktreeAriaKeys()}
      >
        <GitBranchPlus aria-hidden="true" />
        <span class="min-w-0 flex-1 truncate text-start">New worktree</span>
        <KbdGroup size="compact" aria-hidden="true">
          <For each={newWorktreeKeys()}>{(key) => <Kbd size="compact">{key}</Kbd>}</For>
        </KbdGroup>
      </PopoverTrigger>
    </NewWorktreePopover>
  )

  const openNewProject = () => {
    if (!production()) return
    setDialog({ kind: 'new-project' })
  }

  const openProjectSettings = (project: NavProject) => {
    setDialog({ kind: 'project-settings', projectId: project.id, name: project.name })
  }

  /** Rows whose first session is being started, so a second click does not start another. */
  const leavesStarting = new Set<string>()
  const selectLeaf = (leaf: NavLeaf, project: NavProject, closeSheet: () => void) => {
    setBrowsedProjectId(undefined)
    // A session on a directly controlled machine opens its terminals there.
    const peer = source().peerTargets.get(leaf.id)
    if (peer) {
      setPendingLeafId(undefined)
      props.onSelectLocation?.(undefined)
      props.onSelectPeer?.(peer)
      closeSheet()
      return
    }
    props.onSelectPeer?.(undefined)
    // A folder on a machine opens its own terminals; it has no session and no worktree record.
    const location = source().locationTargets.get(leaf.id)
    if (location) {
      setPendingLeafId(undefined)
      props.onSelectLocation?.(location)
      closeSheet()
      return
    }
    props.onSelectLocation?.(undefined)
    // Opening a session reads it.
    updateMarks((current) => clearDevNavUnread(current, [leaf.id]))
    const target = source().targets.get(leaf.id)
    if (!target) return
    // A row of a project's other folder (adea#326) selects in its source project.
    setPickedRowId(project.id)
    const sessionId = sessionForLeaf(target, props.selectedSessionId)
    if (sessionId) {
      setPendingLeafId(undefined)
      props.onSelectSession(target.projectId, sessionId)
      closeSheet()
      return
    }
    setPendingLeafId(leaf.id)
    props.onSelectSession(target.projectId, null)
    closeSheet()
    const record = target.worktree
    if (!production() || !record || leavesStarting.has(leaf.id)) return
    leavesStarting.add(leaf.id)
    const label = leafLabel(leaf, project)
    // The session belongs to the project; a row of its other folder has an id of its own.
    const projectId = target.projectId
    props.announce(`Starting a session on ${label}…`)
    whileStarting(projectId, () =>
      runAction(async (actions, scope) => {
        const created = await actions.startSessionOn(props.runtime, scope, projectId, record)
        if (!created.ok) {
          failStart(projectId, `A session could not start on ${label}: ${created.message}`)
          return
        }
        // With Worktrees OFF the new session is a row of its own: its tab takes the closed one's place.
        if (worktreesOff() && !isSessionLeafId(leaf.id))
          tabOrder.replace(project.id, leaf.id, sessionLeafId(created.value.id))
        if (pendingLeafId() === leaf.id) openCreatedSession(projectId, created.value)
        else await props.onBindingsChanged()
      }).finally(() => leavesStarting.delete(leaf.id))
    )
  }

  // ─── Dialog submissions ───────────────────────────────────────────────────
  const afterWorktreeChange = async () => {
    await refresh()
  }

  const submitNewWorktree = async (
    state: Extract<DialogState, { kind: 'new-worktree' }>,
    branchName: string,
    startSession = true
  ): Promise<string | undefined> => {
    const problem = await createWorktreeSession(state, branchName, startSession)
    if (!problem?.asked) return problem?.message
    // The question took the place of the popover the name was typed in, so the reason is said here.
    if (!problem.cancelled) fail(problem.message)
    return undefined
  }

  /** Creates the worktree (and, by default, its session); what went wrong, with its code. */
  const createWorktreeSession = async (
    state: Extract<DialogState, { kind: 'new-worktree' }>,
    branchName: string,
    startSession = true,
    mark?: (phase: string) => void
  ): Promise<
    | Readonly<{
        message: string
        code?: string
        /** The person was asked which secret-like files to copy. */
        asked?: boolean
        /** They closed the question without an answer, so nothing was made. */
        cancelled?: boolean
      }>
    | undefined
  > => {
    const scope = props.scope
    if (!scope) return { message: 'Dev Runtime is unavailable.' }
    const actions = await loadActions()
    const create = (includeApprovals?: readonly string[]) =>
      actions.createWorktree(props.runtime, scope, {
        projectId: state.project.id,
        repoId: state.repoId,
        baseRef: state.baseRef,
        branchName,
        ...(includeApprovals ? { includeApprovals } : {}),
      })
    let result = await create()
    const secretFiles = actions.secretFilesToChoose(result)
    if (secretFiles) {
      const chosen = await new Promise<readonly string[] | undefined>((answer) => {
        setDialog({ kind: 'secret-files', paths: secretFiles, answer })
      })
      if (!chosen) {
        props.announce('No worktree was created.')
        return { message: 'No worktree was created.', asked: true, cancelled: true }
      }
      result = await create(chosen)
      if (!result.ok) return { message: result.message, asked: true }
    }
    if (!result.ok) {
      if (result.code === 'unauthorized_root' && props.pickFolder) {
        setWorktreeNeedsRoot(true)
        return { message: 'Choose the folder ADEA keeps worktrees in.', code: result.code }
      }
      return { message: result.message, ...(result.code ? { code: result.code } : {}) }
    }
    mark?.('worktree created')
    props.announce(`Worktree ${branchName} created in ${state.project.name}.`)
    // An unreachable remote never blocks a worktree: it starts from the local base (adea#343).
    const notes = [
      actions.baseNotUpdatedNote(result.value),
      actions.projectFolderLinkedNote(result.value),
      actions.secretFilesLeftOutNote(result.value),
    ]
    for (const note of notes) {
      if (!note) continue
      toast.show({ title: note, tone: 'info' })
      props.announce(note)
    }
    // "New session" is how a person asks for a terminal: start the session on the worktree just
    // made instead of leaving a session-less worktree to find and click. The worktree list is
    // read beside it, not before it: the session names its worktree by id.
    const worktreeId = (result.value as { worktree?: { id?: unknown } } | undefined)?.worktree?.id
    if (!startSession || typeof worktreeId !== 'string') {
      await afterWorktreeChange()
      return undefined
    }
    void afterWorktreeChange()
    props.announce(`Starting a session on ${branchName}…`)
    const created = await actions.startSessionOn(props.runtime, scope, state.project.id, {
      id: worktreeId,
      repoId: state.repoId,
    })
    mark?.('session created')
    if (created.ok) openCreatedSession(state.project.id, created.value, mark)
    else
      failStart(state.project.id, `A session could not start on ${branchName}: ${created.message}`)
    return undefined
  }

  // Set when a worktree could not be made for want of an authorized folder above the repository;
  // the dialog then offers to authorize one and try again.
  const [worktreeNeedsRoot, setWorktreeNeedsRoot] = createSignal(false)
  const authorizeWorktreeRoot = async (
    state: Extract<DialogState, { kind: 'new-worktree' }>,
    branchName: string,
    startSession = true
  ): Promise<string | undefined> => {
    const scope = props.scope
    if (!scope) return 'Dev Runtime is unavailable.'
    const folder = await props.pickFolder?.().catch(() => null)
    if (!folder) return 'Choose the repository folder.'
    const actions = await loadActions()
    const authorized = await actions.authorizeRoot(props.runtime, scope, folder)
    if (!authorized.ok) return authorized.message
    props.announce(`Authorized ${folder}. Creating the worktree…`)
    return submitNewWorktree(state, branchName, startSession)
  }

  const confirmProject = async (
    state: Extract<DialogState, { kind: 'archive-project' | 'delete-project' }>
  ): Promise<string | undefined> => {
    // Taken as they are now: a dialog opened for another project meanwhile has its own.
    const shown = projectTerminals()
    const end = endMachineTerminals()
    const host = props.host
    const archive = state.kind === 'archive-project'
    const run = archive ? host?.onArchiveProject : host?.onDeleteProject
    if (!run) return 'This project cannot be changed here.'
    // Read the binding first: the cloud list drops the project as soon as it is gone, and the
    // joined source drops its binding with it.
    const binding = source().projects.get(state.projectId)?.binding
    // This device lets go of the project first: its sessions are archived and its binding removed,
    // which revokes the folder access no other project uses. Done after the cloud change, the
    // runtime refused the unbind while a session was live, so the binding (and the folder) stayed
    // behind and adding the folder again left the new project with no folder.
    const scope = props.scope
    if (binding && scope) {
      const actions = await loadActions()
      const released = await actions.releaseProject(
        props.runtime,
        scope,
        state.projectId,
        binding.version ?? 1
      )
      if (!released.ok) {
        await props.onBindingsChanged()
        return `${state.name} could not be removed from this device: ${released.message}`
      }
    }
    try {
      await run(state.projectId)
    } catch (error) {
      await props.onBindingsChanged()
      return message(error, `${state.name} could not be ${archive ? 'archived' : 'removed'}.`)
    }
    await props.onBindingsChanged()
    // Its terminals on machines end only once the project is gone, and only when asked to.
    const terminals = shown?.projectId === state.projectId ? shown.terminals : []
    if (scope && end && terminals.length > 0) {
      const actions = await loadActions()
      const left = await actions.endMachineFolderTerminals(props.runtime, scope, terminals)
      if (left > 0) {
        props.announce(
          `${state.name} ${archive ? 'archived' : 'removed'}. ${left === 1 ? 'A terminal' : `${left} terminals`} on its machines could not be ended.`
        )
        return undefined
      }
    }
    props.announce(`${state.name} ${archive ? 'archived' : 'removed'}.`)
    return undefined
  }

  const repositoryFlow = () => ({
    scope: props.scope!,
    execute: (command: Parameters<DevRuntimeService['execute']>[0]) =>
      props.runtime.execute(command),
    knownProjectNames: props.bindings.map((binding) => binding.name),
    announce: props.announce,
    ...(props.pickFolder ? { pickFolder: props.pickFolder } : {}),
  })

  /** Frees a folder a project this workspace no longer lists still holds, for the picker. */
  const releaseBoundRoot = async (
    root: Readonly<{ canonicalRoot: string; rootBookmarkId?: string }>
  ): Promise<Readonly<{ ok: true } | { ok: false; message: string }>> => {
    const scope = props.scope
    if (!scope) return { ok: false, message: 'Dev Runtime isn’t ready yet.' }
    const listed = props.host?.projects
    const actions = await loadActions()
    const released = await actions.releaseOrphanRoot(props.runtime, scope, {
      ...root,
      // Without the workspace's list nothing is known to be orphaned: every project keeps its folder.
      isListed: projectListed,
      nameOf: (projectId) => listed?.find((project) => project.id === projectId)?.name,
    })
    return released.ok ? { ok: true } : { ok: false, message: released.message }
  }

  /**
   * A project add the picker handed over as it closed: the project shows and is selected now,
   * named after what was picked, while the workspace project is created and the source bound side
   * by side. Once bound, its first session starts straight into the default harness; a failed
   * add takes the row away again and says why.
   */
  const projectAddStarted = (add: ProjectAddStarted) => {
    const mark = import.meta.env.DEV ? startDevTiming('project add') : undefined
    const pending = props.pendingStarts
    const first = !props.bindings.some((binding) => (binding.source ?? 'local_repo') !== 'none')
    // A failed add gives back what was on show; its project is gone, so the selection would
    // otherwise recover to the first project and say its link is no longer available.
    const before = { projectId: props.selectedProjectId, sessionId: props.selectedSessionId }
    const takeBack = () => {
      if (!add.existing && before.projectId && props.selectedProjectId === add.projectId)
        props.onSelectSession(before.projectId, before.sessionId || null)
      pending?.removeProject(add.projectId)
    }
    if (!add.existing) pending?.addProject({ id: add.projectId, name: add.name })
    setPendingLeafId(undefined)
    setBrowsedProjectId(undefined)
    props.onSelectLocation?.(undefined)
    props.onSelectSession(add.projectId, null)
    if (import.meta.env.DEV) mark?.('row shown and selected')
    whileStarting(add.projectId, async () => {
      const outcome = await add.bound
      if (import.meta.env.DEV) mark?.('bound')
      if (!outcome.ok) {
        takeBack()
        fail(outcome.message)
        // A workspace project made for a source that never bound goes with it.
        void add.created.then((created) => {
          if (created === 'created')
            void props.host?.onDeleteProject?.(add.projectId).catch(() => undefined)
        })
        return
      }
      props.announce(outcome.message)
      if (add.existing)
        void props.host?.onSetProjectSource?.(add.projectId, 'repository').catch(() => undefined)
      void add.created.then((created) => {
        if (import.meta.env.DEV) mark?.(`workspace project ${created}`)
        if (created !== 'failed') return
        takeBack()
        fail(`${add.name} could not be saved to the workspace. Add it again once it is reachable.`)
      })
      await readBindingsAndWorktrees()
      if (import.meta.env.DEV) mark?.('listed')
      const project = activeProjects().find((candidate) => candidate.id === add.projectId)
      if (project) startFirstSessionIfEmpty(project, true)
      // GitButler works on a repository, so a folder without Git is not asked.
      if (first && (await folderIsGit(add.projectId)) !== false) void offerGitButler()
    })
  }

  // The rows the cloud list now carries stop being drawn from the pending record.
  createEffect(
    () => props.host?.projects,
    (listed) => {
      const pending = props.pendingStarts
      if (!listed || !pending) return
      for (const project of untrack(pending.projects))
        if (listed.some(({ id }) => id === project.id)) pending.removeProject(project.id)
    }
  )

  /** A host without `onAddStarted` support (fixtures): the picker waited for the add. */
  const onRepositoryImported = async (projectId: string | undefined) => {
    if (projectId) void props.host?.onSetProjectSource?.(projectId, 'repository').catch(() => {})
    await readBindingsAndWorktrees()
    if (!projectId) return
    props.onSelectLocation?.(undefined)
    props.onSelectSession(projectId, null)
    const project = activeProjects().find((candidate) => candidate.id === projectId)
    if (project) startFirstSessionIfEmpty(project, true)
  }

  /** Projects whose first session is being started, so a second open does not start another. */
  const firstSessionsStarting = new Set<string>()
  /**
   * After a project becomes selected with no live session, start one the way New session does:
   * its terminal opens into the default harness. A project without code on this device is only
   * selected (unless it was just added, which reads its folder again first), and a project whose
   * start is in flight is left to finish.
   */
  const startFirstSessionIfEmpty = (project: NavProject, justAdded = false) => {
    if (!production() || firstSessionsStarting.has(project.id)) return
    // What the person sees decides: a session whose worktree is gone is still in the binding
    // but shows no tab or row, so the project reads "no session yet" and gets its first one.
    if (sessionLeavesOf(project).length > 0) return
    const next = newWorktreeFor(project)
    if (!next && !justAdded) return
    if (next && 'error' in next) {
      toast.error(next.error)
      return
    }
    firstSessionsStarting.add(project.id)
    // The new session lists within a projection read; until then a repeat open is ignored.
    setTimeout(() => firstSessionsStarting.delete(project.id), FIRST_SESSION_GUARD_MS)
    createLeaf(project)
  }

  /**
   * The first git repository on this device: offer GitButler once. A person who already has it
   * is told Adea uses it; Windows (unavailable) is never asked.
   */
  const offerGitButler = async () => {
    const state = await readGitButler()
    if (!state || state.consent !== 'pending') return
    if (state.gitbutler.state === 'installed') {
      // Too old to drive: ADEA keeps worktrees, so it must not say it uses this GitButler.
      if (!state.gitbutler.supported) {
        toast.warning(gitButlerUpdateNeeded(state.gitbutler.version))
        return
      }
      if (claimUsingGitButlerToast())
        toast.show({ title: `Using your GitButler ${state.gitbutler.version}`, tone: 'info' })
      return
    }
    if (state.gitbutler.state === 'missing') {
      setConsentClient(await loadGitButler())
      setConsentCard(state)
    }
  }

  const closeConsentCard = () => {
    setConsentCard(undefined)
    void readGitButler()
  }

  // ─── Horizontal layout: projects in the sidebar, sessions as tabs ─────────
  const horizontal = () =>
    devSessionTabsOn() && !props.fixture && (props.sessionTabs ?? Boolean(props.sessionTabsMount))
  const allProjects = () =>
    source().tree.workspaces.flatMap((workspace) => workspace.projects ?? [])
  // Every session that waits for the person, so a pane the person focuses can mark its wait seen
  // and the tab and the pane header drop the dot together (layout/needs-you).
  // Nothing is known before the sessions and their runs are read: saying that nobody waits would
  // forget the waits seen the last time Dev view was open.
  onCleanup(openNeedsYouReporter())
  createEffect(
    () =>
      production() && (!runsRead() || props.bindingsLoaded === false)
        ? undefined
        : allProjects().flatMap((project) =>
            project.leaves
              .filter((leaf) => leaf.status === 'needs_you')
              .flatMap(
                (leaf) =>
                  source()
                    .targets.get(leaf.id)
                    ?.sessions.map((s) => s.id) ?? []
              )
          ),
    (waiting) => {
      if (waiting) reportNeedsYou(waiting)
    }
  )
  /**
   * The sidebar's tree with each wait the person has seen marked so (`needsYouSeen`): its row
   * drops the dot and "N needs you" stops counting it, as its tab already does. A wait counts as
   * seen only when every session behind the row has been seen.
   */
  const navTree = createMemo(() => {
    const tree = source().tree
    // Only a session on this computer is ever marked seen: a machine's folder or session that waits
    // has none here, and keeps its dot until it stops waiting.
    const seenWait = (leaf: NavLeaf) => {
      if (leaf.status !== 'needs_you') return false
      const sessions = source().targets.get(leaf.id)?.sessions ?? []
      return sessions.length > 0 && !needsYouUnseen(sessions.map((session) => session.id))
    }
    const changed = tree.workspaces.some((workspace) =>
      (workspace.projects ?? []).some((project) => project.leaves.some(seenWait))
    )
    if (!changed) return tree
    return {
      ...tree,
      workspaces: tree.workspaces.map((workspace) =>
        workspace.projects
          ? {
              ...workspace,
              projects: workspace.projects.map((project) =>
                project.leaves.some(seenWait)
                  ? {
                      ...project,
                      leaves: project.leaves.map((leaf) =>
                        seenWait(leaf) ? { ...leaf, needsYouSeen: true } : leaf
                      ),
                    }
                  : project
              ),
            }
          : workspace
      ),
    }
  })
  // ─── Session groups, drawn from the tree (adea#397) ─────────────────────
  // Made after `navTree`: a memo computes when it is made, and one made before `navTree` kept the
  // ReferenceError it hit, then threw it at the first group member it drew (the device check of
  // Dec 18, "Unable to open ADEA" on New group… and on each reload).
  /** Every row the tree lists now, by id, with its project: what a group member resolves to. */
  const listedLeaves = createMemo(() => {
    const rows = new Map<string, { leaf: NavLeaf; project: NavProject }>()
    for (const workspace of navTree().workspaces)
      for (const project of workspace.projects ?? [])
        for (const leaf of project.leaves) rows.set(leaf.id, { leaf, project })
    return rows
  })
  /** Every project row the tree lists now, by its id. */
  const listedProjects = createMemo(
    () =>
      new Map(
        navTree().workspaces.flatMap((workspace) =>
          (workspace.projects ?? []).map((project) => [project.id, project] as const)
        )
      ),
    {
      // The same rows in a new tree: a group's project icons are not drawn again for them.
      equals: (left, right) =>
        left.size === right.size && [...right].every(([id, project]) => left.get(id) === project),
    }
  )
  /** Each group's rows, and what the projects list outside them keeps: a row is drawn once. */
  const grouped = createMemo(() => groupedRows(sessionGroups(), groupRows, horizontal()))
  const ungroupedTree = createMemo((): NavTree => {
    const tree = navTree()
    const { ungrouped } = grouped()
    const workspaces = tree.workspaces.map((workspace) => {
      const projects = workspace.projects && ungrouped(workspace.projects)
      return projects === workspace.projects ? workspace : { ...workspace, projects }
    })
    return workspaces.every((workspace, index) => workspace === tree.workspaces[index])
      ? tree
      : { ...tree, workspaces }
  })
  /**
   * The project a row stands for, with every session it has: its row can be drawn without the ones
   * a group draws, and what its menu and buttons do is about the whole project.
   */
  const whole = (project: NavProject) => listedProjects().get(project.id) ?? project
  /** The row of another folder of a project that the person picked last, when they did. */
  const [pickedRowId, setPickedRowId] = createSignal<string>()
  /**
   * The selected row (adea#326): the one listing the selected leaf, else the row last picked while
   * it is still in the selected project, else the selected project's own row.
   */
  const selectedRowId = createMemo(() => {
    const leafId = selectedLeafId()
    const projects = allProjects()
    if (leafId) {
      const holder = projects.find((project) => project.leaves.some((leaf) => leaf.id === leafId))
      if (holder) return holder.id
    }
    const picked = pickedRowId()
    if (picked && instanceOf(picked)?.projectId === props.selectedProjectId) return picked
    return props.selectedProjectId
  })
  const selectedNavProject = createMemo(() =>
    allProjects().find((project) => project.id === selectedRowId() && !project.machine)
  )
  /** A project's leaves that hold a session (and are not being closed): its tabs. */
  const sessionLeavesOf = (project: NavProject) =>
    project.leaves.filter((leaf) => {
      const sessions = source().targets.get(leaf.id)?.sessions ?? []
      return (
        sessions.length > 0 && !sessions.every((session) => closingSessionIds().has(session.id))
      )
    })
  // Each row reopens on the session it last showed (a project's other folder is a row of its own).
  const lastLeafByRow = new Map<string, string>()
  createEffect(
    () => {
      const leafId = selectedLeafId()
      const target = leafId ? source().targets.get(leafId) : undefined
      return leafId && target ? { leafId, rowId: selectedRowId() } : undefined
    },
    (selected) => {
      if (selected) lastLeafByRow.set(selected.rowId, selected.leafId)
    }
  )
  /** When each project last asked the runtime to prepare a worktree (one ask per minute). */
  const preparedAt = new Map<string, number>()
  /**
   * Worktrees ON: ask the runtime to have a checkout ready for this project's next New session,
   * so it skips `git worktree add`. Fire and forget: a miss only means the usual create runs.
   */
  const prepareNewSession = (project: NavProject) => {
    const scope = props.scope
    if (!production() || !scope) return
    // A project with no session starts its first one as it opens: nothing to get ahead of.
    if (sessionLeavesOf(project).length === 0) return
    // A remote-only project keeps its worktrees with worktrees off, as New session does.
    if (worktreesOff() && source().projects.get(project.id)?.binding?.source !== 'remote_only')
      return
    const last = preparedAt.get(project.id)
    if (last !== undefined && Date.now() - last < PREPARE_AGAIN_MS) return
    const next = newWorktreeFor(project)
    if (!next || 'error' in next) return
    preparedAt.set(project.id, Date.now())
    void loadActions()
      .then((actions) => actions.prepareWorktree(props.runtime, scope, next.repoId))
      .catch(() => undefined)
  }

  /** The folder each row last opened on a machine, by row id. */
  const lastFolderByRow = new Map<string, string>()
  createEffect(
    () => {
      const location = selectedLocation()
      if (!location) return undefined
      const row = allProjects().find((project) =>
        project.leaves.some((leaf) => leaf.id === location.leafId)
      )
      return row ? { rowId: row.id, leafId: location.leafId } : undefined
    },
    (opened) => {
      if (opened) lastFolderByRow.set(opened.rowId, opened.leafId)
    }
  )
  /**
   * The folder on a machine a row opens when it is selected: only for a row whose every leaf is
   * such a folder (a row with this computer's folders keeps selecting its project).
   */
  const machineFolderLeafOf = (project: NavProject) =>
    machineFolderLeaf(project, source().locationTargets, lastFolderByRow.get(project.id))
  /** Selecting a project opens its last (or first) session; with none it selects the project. */
  const selectProject = (project: NavProject, closeSheet: () => void) => {
    // A project on a directly controlled machine opens its first session there, if it has one.
    if (source().peerProjects.has(project.id)) {
      const first = project.leaves[0]
      if (first) selectLeaf(first, project, closeSheet)
      return
    }
    const leaves = sessionLeavesOf(project)
    const leaf =
      leaves.find((candidate) => candidate.id === lastLeafByRow.get(project.id)) ?? leaves[0]
    if (leaf) {
      selectLeaf(leaf, project, closeSheet)
      return
    }
    // A row whose folders are all on a machine (a project there, or the machine's own row) has no
    // session here to select: selecting its project id recovered with "That project link is no
    // longer available" (adea#341). It opens the folder it last showed, else its first.
    const folder = machineFolderLeafOf(project)
    if (folder) {
      selectLeaf(folder, project, closeSheet)
      return
    }
    setPendingLeafId(undefined)
    props.onSelectLocation?.(undefined)
    setPickedRowId(project.id)
    props.onSelectSession(ownerRowOf(project).id, null)
    closeSheet()
    startFirstSessionIfEmpty(project)
  }
  /**
   * How a session's leaf runs, for its mark: the same description on a horizontal tab and a
   * vertical sidebar row. Undefined for a leaf with no session on this computer.
   */
  const leafExecution = (leafId: string): ExecutionModeDescription | undefined => {
    const target = source().targets.get(leafId)
    if (!target || target.sessions.length === 0) return undefined
    const mode = sessionTabMode(target.sessions[0]?.executionMode, target.worktree?.kind)
    if (!mode) return undefined
    // A Sandbox session's row sits over the checkout it started from; that checkout's branch is not
    // where it runs, so it names no environment here.
    const branch =
      mode === 'sandbox' ? undefined : (target.worktree?.branchRef ?? target.worktree?.headRef)
    return {
      mode,
      machine: 'This computer',
      environment: branch ? displayBranch(branch) : undefined,
      ...(target.sessions[0]?.access === 'locked_read_only' ? { locked: true } : {}),
    }
  }
  /**
   * A worktree whose session tab was closed with the worktree kept: its tab stays, muted, until a
   * click starts a new session there or the worktree is deleted. Only while the worktree is listed
   * and no session is live in it.
   */
  const closedWorktreeTab = (leaf: NavLeaf): boolean => {
    if (!marks().closedWorktreeTabs.includes(leaf.id)) return false
    const target = source().targets.get(leaf.id)
    const record = target?.worktree
    if (!target || record?.kind !== 'managed' || record.archived) return false
    return target.sessions.every((session) => closingSessionIds().has(session.id))
  }
  /** A project's tabs: its leaves with a live session, and its closed worktree tabs. */
  const tabLeavesOf = (project: NavProject) => {
    const live = new Set(sessionLeavesOf(project).map((leaf) => leaf.id))
    return project.leaves.filter((leaf) => live.has(leaf.id) || closedWorktreeTab(leaf))
  }
  const tabOrder = createTabOrder()
  const sessionTabs = createMemo<readonly DevSessionTab[]>(() => {
    const project = selectedNavProject()
    if (!project) return []
    const renamed = new Set(marks().renamedLeaves)
    // Tabs keep their places and a new one opens at the right end, whatever the sidebar's
    // activity order does.
    const leaves = tabLeavesOf(project)
    const byId = new Map(leaves.map((leaf) => [leaf.id, leaf]))
    const ordered = tabOrder
      .arrange(
        project.id,
        leaves.map((leaf) => leaf.id)
      )
      .map((id) => byId.get(id)!)
    return ordered.map((leaf): DevSessionTab => {
      if (closedWorktreeTab(leaf)) {
        const record = source().targets.get(leaf.id)?.worktree
        const branch = record?.branchRef ?? record?.headRef
        return {
          id: leaf.id,
          label: record?.title ?? leafLabel(leaf, project),
          status: 'idle',
          closed: true,
          execution: {
            mode: 'worktree',
            machine: 'This computer',
            environment: branch ? displayBranch(branch) : undefined,
          },
        }
      }
      const target = source().targets.get(leaf.id)
      const runtimeSessionIds = target?.sessions.map((session) => session.id) ?? []
      // The session's own harness when its terminals name none (a structured lane's plain shell).
      const launchedAs = runtimeSessionIds
        .map((id) => sessionHarnessAgent(id))
        .find((found) => found !== undefined)
      const agent = runningSessionAgent(runtimeSessionIds) ?? launchedAs
      // A Sandbox session's panes run in its guest: the hover card shows the guest folder and
      // the machine the sandbox is on, never the host checkout it was cloned from (#336 Q11).
      const sandboxSession = target?.sessions[0]?.executionMode === 'sandbox'
      const guestRoot = sandboxSession
        ? props.sandboxGuestPath?.(runtimeSessionIds[0] ?? '')
        : undefined
      const root = sandboxSession ? undefined : target?.worktree?.canonicalRoot
      // Each terminal pane the session shows, the focused one first: its program's name (the
      // agent, else the shell) unless the person named the pane, its folder and what it is doing.
      const panes = (sessionPanes(runtimeSessionIds) ?? []).map((pane): DevSessionTabPane => {
        const paneAgent = runningTerminalAgent(pane.terminalId)
        const runningCommand = runningTerminalCommand(pane.terminalId)
        const paneProgram = paneAgent ?? runningTerminalProgram(pane.terminalId) ?? launchedAs
        // What the app shows (Neovim's file, an agent's task), unless the person named the pane.
        const detail =
          paneProgram && pane.title === undefined
            ? runningTerminalDetail(pane.terminalId)
            : undefined
        const runningProgram = runningCommand ? commandProgramName(runningCommand) : undefined
        const folder = sandboxSession
          ? guestFolder(guestRoot, pane.folder)
          : paneFolder(root, pane.folder)
        return {
          id: pane.leafId,
          name:
            pane.title ??
            paneProgram?.name ??
            runningProgram ??
            terminalShellName(pane.terminalId) ??
            'Terminal',
          ...(paneProgram ? { agent: paneProgram } : {}),
          ...(detail ? { detail } : {}),
          ...(folder ? { folder } : {}),
          ...(sandboxSession ? { where: SANDBOX_PANE_WHERE } : {}),
          status: paneAgent ? leafStatusLabel[leaf.status] : runningCommand ? 'Running' : 'Idle',
        }
      })
      const label = leafLabel(leaf, project)
      const execution = leafExecution(leaf.id)
      return {
        id: leaf.id,
        ...(execution ? { execution } : {}),
        // The tab is named for its focused pane, unless the person named the session or its
        // worktree: for an app, what it shows (its tile already says which app), else the pane's
        // name. A title of the session's own is not one the person gave.
        label:
          (target?.worktree?.id === leaf.id ? target.worktree.title : undefined) ??
          (renamed.has(leaf.id) ? label : (panes[0]?.detail ?? panes[0]?.name ?? label)),
        status: leaf.status,
        // A wait the person has seen (they focused one of its panes) keeps its status but drops
        // its dot.
        ...(leaf.status === 'needs_you' && !needsYouUnseen(runtimeSessionIds)
          ? { needsYouSeen: true }
          : {}),
        ...(leaf.statusDetail ? { detail: leaf.statusDetail } : {}),
        ...(agent ? { agent } : {}),
        ...(props.onWakeSession && sleepCandidateOf(leaf.id) ? { sleepable: true } : {}),
        ...(props.onWakeSession && sleepBusyOf(leaf.id) ? { sleepBusy: true } : {}),
        panes,
      }
    })
  })
  /**
   * A hover or focus on a session's row or tab: its terminal is resolved now, so selecting it shows
   * the terminal at once instead of after the pane's own lookup.
   */
  const prefetchLeaf = (leafId: string) => {
    const scope = props.scope
    if (!production() || !scope) return
    const target = source().targets.get(leafId)
    if (!target) return
    const sessionId = sessionForLeaf(target, props.selectedSessionId)
    if (!sessionId || sessionId === props.selectedSessionId) return
    const session = target.sessions.find((candidate) => candidate.id === sessionId)
    const terminalId = session?.terminalId
    const worktreeId = session?.worktreeId
    if (!terminalId || !worktreeId) return
    void loadSelectedTerminal()
      .then((module) =>
        module.prefetchSessionTerminal({
          runtime: props.runtime,
          scope,
          selection: { runtimeSessionId: sessionId, worktreeId, terminalId },
        })
      )
      .catch(() => undefined)
  }
  const selectTab = (leafId: string) => {
    const project = selectedNavProject()
    const leaf = project?.leaves.find((candidate) => candidate.id === leafId)
    if (project && leaf) selectLeaf(leaf, project, () => undefined)
  }
  const renameTab = (leafId: string) => {
    const project = selectedNavProject()
    const leaf = project?.leaves.find((candidate) => candidate.id === leafId)
    if (project && leaf) leafAction('rename', leaf, project)
  }
  /**
   * Closing a session's tab ends every agent and command in it, so the close asks first when
   * something runs, with the card a pane's close shows. An idle session closes at once.
   */
  const [closingTab, setClosingTab] =
    createSignal<
      Readonly<{ leafId: string; panes: readonly RunningPane[]; anchor: Element | undefined }>
    >()
  // The card asks about a tab of the project on show.
  createEffect(
    () => selectedNavProject()?.id,
    () => void setClosingTab(undefined),
    { defer: true }
  )
  /** What runs in a tab's sessions; a sleeping session's agent has ended already. */
  const runningInTab = (leaf: NavLeaf): readonly RunningPane[] => {
    const sessions = (source().targets.get(leaf.id)?.sessions ?? []).filter(
      (session) => session.sleep === undefined
    )
    const running = sessions.flatMap((session) =>
      runningInSession(
        session.id,
        (sessionPanes([session.id]) ?? []).flatMap((pane) => pane.terminalId ?? [])
      )
    )
    // The tab shows an agent at work that no terminal here named.
    const first = sessions[0]
    if (running.length === 0 && first && (leaf.status === 'running' || leaf.status === 'needs_you'))
      running.push({ runtimeSessionId: first.id, running: 'An agent' })
    return running.map(({ running: name, agent, runtimeSessionId, terminalId }) => ({
      running: name,
      ...(agent ? { agent } : {}),
      show: () => {
        setClosingTab(undefined)
        requestDevSessionOpen({ runtimeSessionId, ...(terminalId ? { terminalId } : {}) })
      },
    }))
  }
  const askCloseTab = (leafId: string) => {
    const leaf = selectedNavProject()?.leaves.find((candidate) => candidate.id === leafId)
    const panes = leaf && !closedWorktreeTab(leaf) ? runningInTab(leaf) : []
    if (panes.length === 0) closeTab(leafId)
    else setClosingTab({ leafId, panes, anchor: tabAnchor(leafId) })
  }
  const closeTab = (leafId: string) => {
    const project = selectedNavProject()
    const leaf = project?.leaves.find((candidate) => candidate.id === leafId)
    if (!project || !leaf) return
    // A closed worktree tab has no session left to close.
    if (closedWorktreeTab(leaf)) return
    const target = source().targets.get(leafId)
    const record = target?.worktree
    const keepWorktree =
      production() &&
      target !== undefined &&
      record?.kind === 'managed' &&
      !record.archived &&
      target.sessions.length > 0 &&
      target.sessions.every((session) => (session.executionMode ?? 'worktree') === 'worktree')
    // Closing the tab on show moves to its neighbour now, not after the runtime answers. A closed
    // worktree tab is no neighbour to move to: picking it starts a session.
    if (selectedLeafId() === leafId) {
      const tabs = sessionTabs().filter((tab) => !tab.closed || tab.id === leafId)
      const index = tabs.findIndex((tab) => tab.id === leafId)
      const neighbour = tabs[index + 1] ?? tabs[index - 1]
      if (neighbour) selectTab(neighbour.id)
      // A tab that stays must not stay selected, or a click on it would pick nothing.
      else if (keepWorktree) props.onSelectSession(target.projectId, null)
    }
    if (keepWorktree && record) {
      closeWorktreeTab(leaf, project, record, target.sessions)
      return
    }
    leafAction('archive', leaf, project)
  }

  /**
   * Closes a Worktree session's tab: its sessions end (archived, as any close) and its worktree is
   * kept, listed, with every file. The tab stays, muted: a click starts a new session in the
   * worktree, and its trash can deletes the worktree. The mark names the worktree: with Worktrees
   * OFF the tab was the session's own row, and the worktree's row takes its place in the strip.
   */
  const closeWorktreeTab = (
    leaf: NavLeaf,
    project: NavProject,
    record: DevNavWorktreeRecord,
    sessions: readonly DevNavSessionRef[]
  ) => {
    const scope = props.scope
    if (!scope) return
    const label = leafLabel(leaf, project)
    const tabId = record.id
    if (leaf.id !== tabId) tabOrder.replace(project.id, leaf.id, tabId)
    updateMarks((current) => setDevNavMark(current, 'closedWorktreeTabs', tabId, true))
    const ids = sessions.map((session) => session.id)
    setKeepingWorktrees((current) => new Map(current).set(tabId, record))
    setClosingSessionIds((current) => new Set([...current, ...ids]))
    void (async () => {
      const actions = await loadActions()
      let failure: string | undefined
      for (const session of sessions) {
        // Archived, never deleted: deleting a Worktree session removes its worktree's folder.
        const result = await actions.closeSession(props.runtime, scope, session, {
          keepEnvironment: true,
        })
        if (!result.ok) failure ??= result.message
      }
      // The host archives a Worktree session's own worktree with it; the closed tab keeps it.
      const kept = failure
        ? undefined
        : await actions.keepWorktreeListed(props.runtime, scope, record)
      await props.onBindingsChanged()
      await refresh()
      setClosingSessionIds((current) => {
        const next = new Set(current)
        for (const id of ids) next.delete(id)
        return next
      })
      setKeepingWorktrees((current) => {
        const next = new Map(current)
        next.delete(tabId)
        return next
      })
      if (failure) {
        updateMarks((current) => setDevNavMark(current, 'closedWorktreeTabs', tabId, false))
        fail(`${label} could not be closed: ${failure}`)
        return
      }
      updateMarks((current) => clearDevNavUnread(current, [leaf.id]))
      if (kept && !kept.ok) {
        // The session closed and its worktree went to the archive with it, as before.
        updateMarks((current) => setDevNavMark(current, 'closedWorktreeTabs', tabId, false))
        props.announce(`${label} archived.`)
        return
      }
      props.announce(`${label} closed. Its worktree is kept.`)
    })()
  }

  /**
   * A closed tab's trash can (or Delete worktree in its menu): the worktree goes with the sessions
   * that worked in it, its uncommitted and untracked files saved to ADEA's handoff folder first.
   * Asks first only when the worktree has uncommitted changes, or they cannot be read.
   */
  const deleteClosedWorktree = (leafId: string) => {
    const project = selectedNavProject()
    const leaf = project?.leaves.find((candidate) => candidate.id === leafId)
    const record = source().targets.get(leafId)?.worktree
    if (!project || !leaf || !record) return
    const label = leafLabel(leaf, project)
    void runAction(async (actions, scope) => {
      const sessions = await actions.archivedSessionsOn(props.runtime, scope, record.id)
      if (!sessions.ok) {
        fail(`${label} cannot be deleted: ${sessions.message}`)
        return
      }
      // No session leads to it any more: the worktree's own cleanup, with its plan.
      if (sessions.value.length === 0) {
        worktreeAction('delete', record, label)
        return
      }
      const changes = await actions.worktreeHasChanges(props.runtime, scope, record)
      if (changes !== false) {
        setDialog({
          kind: 'delete-closed-worktree',
          leafId,
          record,
          label,
          sessions: sessions.value,
          changes,
        })
        return
      }
      const error = await removeClosedWorktree(leafId, label, sessions.value)
      if (error) fail(error)
    })
  }

  /** Deletes the sessions that worked in a closed tab's worktree, and with them the worktree. */
  const removeClosedWorktree = async (
    leafId: string,
    label: string,
    sessions: readonly Readonly<{ id: string; generation: number }>[]
  ): Promise<string | undefined> => {
    const scope = props.scope
    if (!scope) return 'Dev Runtime isn’t ready yet.'
    const actions = await loadActions()
    const result = await actions.deleteWorktreeSessions(props.runtime, scope, sessions)
    await props.onBindingsChanged()
    await refresh()
    if (!result.ok) return `${label} could not be deleted: ${result.message}`
    updateMarks((current) => setDevNavMark(current, 'closedWorktreeTabs', leafId, false))
    props.announce(`${label} deleted.`)
    return undefined
  }
  // The tab shown before this one, per project, for Back to the last tab.
  let tabHistory: FocusHistory = EMPTY_FOCUS_HISTORY
  createEffect(
    () => ({ project: selectedNavProject()?.id, leafId: selectedLeafId() }),
    ({ project, leafId }) => {
      tabHistory = noteFocus(tabHistory, project, leafId)
    }
  )
  onSettled(() =>
    props.registerSessionTabs?.({
      selectNeighbor: (step) => {
        // A closed worktree tab starts a session when picked: stepping through tabs skips it.
        const tabs = sessionTabs().filter((tab) => !tab.closed || tab.id === selectedLeafId())
        if (tabs.length < 2) return false
        const index = tabs.findIndex((tab) => tab.id === selectedLeafId())
        const next = tabs[(Math.max(index, 0) + step + tabs.length) % tabs.length]
        if (!next) return false
        selectTab(next.id)
        return true
      },
      selectAt: (index) => {
        const tab = sessionTabs().filter((entry) => !entry.closed)[index]
        if (!tab) return false
        selectTab(tab.id)
        return true
      },
      selectLast: () => {
        const target = focusBackTarget(tabHistory, selectedNavProject()?.id, (id) =>
          sessionTabs().some((tab) => tab.id === id && !tab.closed)
        )
        if (!target) return false
        selectTab(target)
        return true
      },
      closeSelected: () => {
        const leafId = selectedLeafId()
        if (!leafId) return false
        askCloseTab(leafId)
        return true
      },
      renameSelected: () => {
        const leafId = selectedLeafId()
        if (!leafId || !production()) return false
        renameTab(leafId)
        return true
      },
    })
  )
  // A clicked project row points Files at the project's folder straight away, whether the click
  // expanded, collapsed or selected it. Opening a session (or any selection change) ends that.
  const [browsedProjectId, setBrowsedProjectId] = createSignal<string>()
  createEffect(
    () => [props.selectedProjectId, props.selectedSessionId, props.selectedLocationId] as const,
    () => setBrowsedProjectId(undefined),
    { defer: true }
  )
  createEffect(
    () => {
      const projectId = browsedProjectId()
      return {
        notify: props.onBrowseCheckoutChange,
        checkoutId: projectId ? checkoutOfRow(projectId)?.id : undefined,
      }
    },
    ({ notify, checkoutId }) => {
      notify?.(checkoutId)
    }
  )
  // Files and Source control show the selected project's checkout until a session is open: its main
  // one, or that of the row picked for another of its folders.
  createEffect(
    () => {
      const rowId = selectedRowId()
      const picked = instanceOf(rowId)?.projectId === props.selectedProjectId
      const checkout = props.selectedProjectId
        ? checkoutOfRow(picked ? rowId : props.selectedProjectId)
        : undefined
      return { notify: props.onProjectCheckoutChange, checkoutId: checkout?.id }
    },
    ({ notify, checkoutId }) => {
      notify?.(checkoutId)
    }
  )

  const workspaceName = () =>
    source().tree.workspaces.find((workspace) => workspace.id === activeWorkspaceId())?.name ??
    'this workspace'

  return (
    <>
      <div class={cn('dev-sidebar', { 'dev-sidebar--open': props.compactOpen })}>
        <WorkspaceSidebar
          fallbackRootSelector=".dev-workspace"
          label="Workspace navigation"
          title={workspaceName()}
          open={props.compactOpen}
          onOpenChange={props.onOpenChange}
          wideViewportAtLoad={props.wideViewportAtLoad}
          restoreFocusRef={props.restoreFocusRef}
          sidebarClass="h-full w-full"
          titleVisibility="mobile"
          content={(context) => {
            const closeSheet = () => {
              if (context.mobile) props.onOpenChange(false)
            }
            // Shared by the projects list and the groups: a row is the same row in either.
            const rows: Omit<NavLeafTreeProps, 'label' | 'projects' | 'groupBy'> = {
              adapter,
              get selectedLeafId() {
                return selectedLeafId()
              },
              onSelectLeaf: (leaf, project) => selectLeaf(leaf, whole(project), closeSheet),
              onLeafIntent: (leaf) => prefetchLeaf(leaf.id),
              get projectsOnly() {
                return horizontal()
              },
              get selectedProjectId() {
                return selectedRowId() || null
              },
              onSelectProject: (project) => selectProject(whole(project), closeSheet),
              onProjectActivate: (project) => {
                setBrowsedProjectId(project.id)
                prepareNewSession(whole(project))
              },
              onProjectMenuAction: (id, project, choice) =>
                projectRowAction(id, whole(project), choice),
              onCreateLeaf: (project) => newSession(whole(project)),
              get projectCreateMenu() {
                return production() ? projectCreateMenu : undefined
              },
              onLeafMenuAction: (id, leaf, project, choice) =>
                leafAction(id, leaf, whole(project), choice),
              leafLeading: (leaf) => {
                // A vertical session row puts its execution mode in the leading icon slot
                // (no idle bullet), matching the Files tree's single-icon row spacing.
                const execution = leafExecution(leaf.id)
                return execution ? (
                  <ExecutionModeMark
                    {...execution}
                    open={selectedLeafId() === leaf.id}
                    tooltip={!context.mobile}
                  />
                ) : undefined
              },
              projectCreateIcon: (project) =>
                modeMenuFor(project)?.defaultMode === 'worktree' ? GitBranchPlus : undefined,
              fileRows: true,
              projectLeading: (project, expanded) =>
                projectIcon(project, expanded || selectedRowId() === project.id, !context.mobile),
              get collapsedProjectIds() {
                return collapsed()
              },
              onProjectExpandedChange: (projectId, expanded) => {
                if (expanded === collapsed().has(projectId))
                  workspaceStore.getState().toggleProjectCollapsed(projectId)
              },
              get portalMount() {
                return context.mobile ? context.portalMount() : undefined
              },
              tooltips: !context.mobile,
            }
            const Rows = (group: GroupRowsProps) => (
              <NavLeafTree
                {...rows}
                label={group.label}
                projects={group.projects}
                groupBy={group.flat ? 'recent' : 'project'}
              />
            )
            return (
              <SidebarSplit
                bottomId="dev-sidebar-files"
                bottom={filesPanel() ? filesPanel() : undefined}
                collapsed={filesCollapsedBar() ? filesCollapsedBar() : undefined}
                top={
                  <WorkspaceNav
                    {...rows}
                    label={props.navigationLabel ?? 'Workspaces'}
                    tree={ungroupedTree()}
                    projectsElsewhere={listedProjects().size > 0}
                    groupBy={groupBy()}
                    onGroupByChange={(mode) =>
                      workspaceStore.getState().setSidebarGroupBy(activeWorkspaceId(), mode)
                    }
                    onCreateProject={props.fixture ? undefined : () => openNewProject()}
                    createDisabled={!production()}
                    createDisabledReason="Start the runtime to add projects."
                    projectsLeading={
                      production() ? (
                        <>
                          {groupsSection(!context.mobile, Rows)}
                          {/* Worktrees off: the row shows only while the shortcut has it open. */}
                          {(worktreesOn() || worktreePopover()) && activeProjects().length > 0
                            ? newWorktreeRow()
                            : undefined}
                        </>
                      ) : undefined
                    }
                    quickActions={props.status}
                  />
                }
              />
            )
          }}
        />
      </div>
      <Show when={horizontal() && props.sessionTabsMount}>
        {(mount) => (
          <Portal mount={mount()}>
            <DevSessionTabs
              {...(selectedNavProject() ? { projectName: selectedNavProject()!.name } : {})}
              tabs={selectedNavProject() ? sessionTabs() : []}
              activeId={selectedLeafId() ?? undefined}
              onSelect={selectTab}
              onIntent={prefetchLeaf}
              onMenuOpen={(leafId) => {
                if (sleepPlanOf(leafId) !== undefined) rereadRunsForMenu(leafId)
              }}
              onClose={askCloseTab}
              groupItems={groupItems}
              onGroupItem={leafGroupAction}
              {...(production()
                ? { onRename: renameTab, onDeleteWorktree: deleteClosedWorktree }
                : {})}
              {...(production() && props.onWakeSession
                ? {
                    onSleep: (leafId: string) => {
                      const leaf = selectedNavProject()?.leaves.find(
                        (candidate) => candidate.id === leafId
                      )
                      const project = selectedNavProject()
                      void sleepLeaf(leafId, leaf && project ? leafLabel(leaf, project) : 'Session')
                    },
                    onWake: wakeLeaf,
                  }
                : {})}
              {...(props.openInNewWindow ? { onOpenInNewWindow: openTabInNewWindow } : {})}
              {...(production() && selectedNavProject()
                ? {
                    onNew: () => newSession(selectedNavProject()!),
                    startFolders: startFolderChoices(selectedNavProject()!),
                    onNewIn: (folderId: string) => newSession(selectedNavProject()!, folderId),
                    ...(modeMenuFor(selectedNavProject()!)
                      ? { modeMenu: modeMenuFor(selectedNavProject()!)! }
                      : {}),
                  }
                : {})}
            />
          </Portal>
        )}
      </Show>
      <Loading fallback={null}>
        <Show when={closingTab()} keyed>
          {(closing) => (
            <CloseRunningPanes
              session
              panes={closing.panes}
              anchor={closing.anchor}
              onCancel={() => setClosingTab(undefined)}
              onClose={() => {
                setClosingTab(undefined)
                closeTab(closing.leafId)
              }}
            />
          )}
        </Show>
      </Loading>
      <Loading fallback={null}>
        <Show when={taskFolders()} keyed>
          {(project) => (
            <Show when={props.scope}>
              {(scope) => (
                <TaskFoldersDialog
                  runtime={props.runtime}
                  scope={scope()}
                  projectId={project.id}
                  projectName={project.name}
                  onWorktreesChanged={() => void refresh()}
                  onClose={() => setTaskFolders(undefined)}
                />
              )}
            </Show>
          )}
        </Show>
      </Loading>
      <Loading fallback={null}>
        <Show when={projectActions()} keyed>
          {(state) => (
            <Show when={props.scope}>
              {(scope) => (
                <ProjectActionsDialog
                  runtime={props.runtime}
                  scope={scope()}
                  target={{
                    worktreeId: state.record.id,
                    generation: state.record.generation ?? 1,
                  }}
                  label={state.label}
                  onClose={() => setProjectActions(undefined)}
                />
              )}
            </Show>
          )}
        </Show>
      </Loading>
      <Loading fallback={null}>
        <Show when={consentCard()} keyed>
          {(state) => (
            <Show when={consentClient()}>
              {(client) => (
                <GitButlerConsentCard client={client()} state={state} onClose={closeConsentCard} />
              )}
            </Show>
          )}
        </Show>
      </Loading>
      <Loading fallback={null}>
        <Show when={dialog()} keyed>
          {(state) => {
            // Captures the dialog signal from the component scope.
            // oxlint-disable-next-line unicorn/consistent-function-scoping
            const close = () => setDialog(undefined)
            if (state.kind === 'placement') {
              const { scope, choices } = untrack(() => ({
                scope: props.scope,
                choices: directPlacementPeers(),
              }))
              if (!scope) return null
              return (
                <PlacementDialog
                  runtime={props.runtime}
                  scope={scope}
                  reference={state.reference}
                  initialMode={state.mode}
                  peers={choices}
                  titleOf={peerTitle}
                  currentScope={() => props.scope}
                  refresh={() => refresh(true)}
                  fail={fail}
                  select={(machineId, sessionId) => {
                    const target = source().peerTargets.get(peerSessionLeafId(machineId, sessionId))
                    if (target) {
                      props.onSelectLocation?.(undefined)
                      props.onSelectPeer?.(target)
                    }
                  }}
                  onClose={close}
                />
              )
            }
            if (state.kind === 'add-folder') {
              const pick = props.pickFolder
              return (
                <AddFolderDialog
                  projectName={state.name}
                  machines={addFolderMachines()}
                  browseMachine={machineBrowse}
                  {...(pick
                    ? {
                        addLocal: async () => {
                          const picked = await pick().catch(() => null)
                          if (!picked) return 'cancelled' as const
                          return addFolderTo(state, { kind: 'local', absolutePath: picked })
                        },
                      }
                    : {
                        addLocalPath: (absolutePath: string) =>
                          addFolderTo(state, { kind: 'local', absolutePath }),
                      })}
                  addRoot={(rootId) => addFolderTo(state, { kind: 'root', rootId })}
                  addRemotePath={(machine, path) =>
                    addFolderTo(state, { kind: 'machine-path', machine, path })
                  }
                  onClose={close}
                />
              )
            }
            if (state.kind === 'add-project-peer') {
              const peer = controllablePeers().find((entry) => entry.machineId === state.machineId)
              if (!peer) return null
              const title = peerTitle(peer)
              // The same workspace on both machines: the project is the workspace's, listed on
              // every machine, and bound there. Otherwise it stays that machine's own.
              const shared =
                props.scope !== undefined && peer.scope.workspaceId === props.scope.workspaceId
              return (
                <ProjectPicker
                  scope={peer.scope}
                  execute={(command) => props.runtime.execute(command)}
                  announce={props.announce}
                  remoteTitle={title}
                  {...(shared && props.host?.onCreateProject
                    ? { onCreateProject: props.host.onCreateProject }
                    : {})}
                  onImported={(projectId) => void onPeerProjectImported(peer, title, projectId)}
                  onClose={close}
                />
              )
            }
            if (state.kind === 'add-project-machine')
              return (
                <AddFolderDialog
                  machines={addFolderMachines()}
                  initialMachine={state.machine}
                  browseMachine={machineBrowse}
                  addRoot={(rootId) => addProjectOnMachine(state.machine, { kind: 'root', rootId })}
                  addRemotePath={(machine, path) =>
                    addProjectOnMachine(machine, { kind: 'machine-path', path })
                  }
                  onClose={close}
                />
              )
            if (state.kind === 'new-worktree')
              return (
                <DevNameDialog
                  title={`New worktree in ${state.project.name}`}
                  description={`Creates a branch from ${displayBranch(state.baseRef)} in its own worktree.`}
                  label="Branch name"
                  placeholder="feature/my-change"
                  confirmLabel="Create worktree"
                  maxLength={200}
                  onSubmit={(branchName) => submitNewWorktree(state, branchName)}
                  recovery={() =>
                    worktreeNeedsRoot()
                      ? {
                          label: 'Choose the folder…',
                          run: (branchName) => authorizeWorktreeRoot(state, branchName),
                        }
                      : undefined
                  }
                  onClose={() => {
                    setWorktreeNeedsRoot(false)
                    close()
                  }}
                />
              )
            if (state.kind === 'secret-files')
              return (
                <DevSecretFilesDialog paths={state.paths} onAnswer={state.answer} onClose={close} />
              )
            if (state.kind === 'rename-worktree')
              return (
                <DevNameDialog
                  title={`Rename ${state.label}`}
                  description="The title stays on this device; the branch keeps its name."
                  label="Worktree title"
                  initialValue={state.record.title ?? ''}
                  confirmLabel="Rename"
                  allowEmpty
                  onSubmit={async (title) => {
                    const scope = props.scope
                    if (!scope) return 'Dev Runtime is unavailable.'
                    const actions = await loadActions()
                    const result = await actions.renameWorktree(
                      props.runtime,
                      scope,
                      // The record as last read: the dialog's own can be older than a rename in
                      // another window, and every try from it would be refused.
                      worktrees().find((entry) => entry.id === state.record.id) ?? state.record,
                      title
                    )
                    if (!result.ok) {
                      if (result.code === 'stale_version') await refresh()
                      return result.message
                    }
                    await afterWorktreeChange()
                    return undefined
                  }}
                  onClose={close}
                />
              )
            if (state.kind === 'group-name')
              return (
                <DevNameDialog
                  title={state.group ? `Rename ${state.group.name}` : 'New group'}
                  description="A group holds projects and sessions, from any machine. Each shows in one place: its group, or the projects list."
                  label="Group name"
                  initialValue={state.group?.name ?? ''}
                  confirmLabel={state.group ? 'Rename' : 'Create group'}
                  maxLength={80}
                  onSubmit={(name) => {
                    const { entry } = state
                    return entry
                      ? placeEntry(
                          entry,
                          undefined,
                          (fields) => withEntry({ ...fields, name }, entry),
                          `Group ${name} created.`
                        )
                      : saveGroup(
                          state.group,
                          (fields) => ({ ...fields, name }),
                          state.group ? `Group renamed to ${name}.` : `Group ${name} created.`
                        )
                  }}
                  onClose={close}
                />
              )
            if (state.kind === 'group-delete')
              return (
                <DevConfirmDialog
                  title={`Delete ${state.group.name}?`}
                  description="Only the group goes. Its projects and sessions go back to the projects list."
                  confirmLabel="Delete group"
                  destructive
                  onConfirm={async () => {
                    const scope = props.scope
                    if (!scope) return 'Dev Runtime is unavailable.'
                    const client = await loadGroupsClient()
                    const result = await client.deleteSessionGroup(
                      props.runtime,
                      scope,
                      sessionGroups().find((entry) => entry.id === state.group.id) ?? state.group
                    )
                    const fresh = await client.listSessionGroups(props.runtime, scope)
                    if (fresh) setSessionGroups(fresh)
                    if (!result.ok)
                      return result.code === 'stale_version'
                        ? 'The group changed in another window. Check it and try again.'
                        : result.message
                    props.announce(
                      `${state.group.name} deleted. Its projects and sessions are in the projects list.`
                    )
                    return undefined
                  }}
                  onClose={close}
                />
              )
            if (state.kind === 'rename-session')
              return (
                <DevNameDialog
                  title={`Rename ${state.label}`}
                  description="Leave blank to name the tab after its focused pane."
                  label="Session name"
                  initialValue={
                    marks().renamedLeaves.includes(state.leafId) ? state.session.title : ''
                  }
                  confirmLabel="Rename"
                  allowEmpty
                  onSubmit={async (name) => {
                    // Blank: the tab follows its focused pane again; the session keeps its name.
                    if (name.trim() === '') {
                      updateMarks((current) =>
                        setDevNavMark(current, 'renamedLeaves', state.leafId, false)
                      )
                      return undefined
                    }
                    const scope = props.scope
                    if (!scope) return 'Dev Runtime is unavailable.'
                    const actions = await loadActions()
                    const result = await actions.renameSession(
                      props.runtime,
                      scope,
                      state.session,
                      name
                    )
                    if (!result.ok) return result.message
                    updateMarks((current) =>
                      setDevNavMark(current, 'renamedLeaves', state.leafId, true)
                    )
                    await props.onBindingsChanged()
                    return undefined
                  }}
                  onClose={close}
                />
              )
            if (state.kind === 'archive-sessions')
              return (
                <DevConfirmDialog
                  title={`Archive every session in ${state.name}?`}
                  description="Hides them from the list. Restore them from Archived sessions."
                  confirmLabel="Archive sessions"
                  onConfirm={() =>
                    archiveSessions(liveSessionsOf(state.projectId), `${state.name}'s sessions`)
                  }
                  onClose={close}
                />
              )
            if (state.kind === 'remove-folder')
              return (
                <DevConfirmDialog
                  title={`Remove ${state.folderName} from ${state.projectName}?`}
                  description={`The folder stays on ${state.local ? 'this computer' : state.where}. Sessions in it must be archived first.`}
                  confirmLabel="Remove"
                  destructive
                  onConfirm={() => removeFolder(state)}
                  onClose={close}
                />
              )
            if (state.kind === 'archive-worktree')
              return (
                <DevConfirmDialog
                  title={`Archive ${state.label}?`}
                  description="Hides the worktree. Folder, branch and sessions stay."
                  confirmLabel="Archive"
                  onConfirm={async () => {
                    const scope = props.scope
                    if (!scope) return 'Dev Runtime is unavailable.'
                    const actions = await loadActions()
                    const result = await actions.archiveWorktree(props.runtime, scope, state.record)
                    if (!result.ok) return result.message
                    props.announce(`${state.label} archived.`)
                    await afterWorktreeChange()
                    return undefined
                  }}
                  onClose={close}
                />
              )
            if (state.kind === 'delete-closed-worktree')
              return (
                <DevConfirmDialog
                  title={`Delete ${state.label}?`}
                  description={
                    state.changes
                      ? 'It has uncommitted changes. ADEA saves them to its handoff folder first. The branch and its commits stay.'
                      : "Its changes can't be read. ADEA saves what it finds to its handoff folder first. The branch and its commits stay."
                  }
                  confirmLabel="Delete worktree"
                  destructive
                  onConfirm={() => removeClosedWorktree(state.leafId, state.label, state.sessions)}
                  onClose={close}
                />
              )
            if (state.kind === 'delete-worktree')
              return (
                <DevConfirmDialog
                  title={`Delete ${state.label}?`}
                  description="Runs the cleanup below. Can't be undone."
                  steps={state.plan.steps}
                  blockers={state.plan.blockers}
                  consequences={state.plan.consequences
                    .filter((consequence) => !consequence.blocking)
                    .map((consequence) => consequence.detail)}
                  confirmLabel="Delete worktree"
                  destructive
                  onConfirm={async () => {
                    const scope = props.scope
                    if (!scope) return 'Dev Runtime is unavailable.'
                    const actions = await loadActions()
                    const result = await actions.commitWorktreeCleanup(
                      props.runtime,
                      scope,
                      state.record,
                      state.plan
                    )
                    if (!result.ok) return result.message
                    props.announce(`${state.label} deleted.`)
                    await afterWorktreeChange()
                    return undefined
                  }}
                  onClose={close}
                />
              )
            if (state.kind === 'archive-project' || state.kind === 'delete-project') {
              const archive = state.kind === 'archive-project'
              const running = () => {
                const shown = projectTerminals()
                return shown?.projectId === state.projectId ? shown : undefined
              }
              return (
                <DevConfirmDialog
                  title={`${archive ? 'Archive' : 'Remove'} ${state.name}?`}
                  description={
                    archive
                      ? 'Hidden for everyone. Its sessions are archived and this device stops using its folder. Restore it in Settings. Files aren’t touched.'
                      : 'Removed for everyone in this workspace. Its sessions are archived and this device stops using its folder. Can’t be undone. Files aren’t touched.'
                  }
                  {...(running()
                    ? {
                        consequences: [`${running()!.text} still running`],
                        option: {
                          label: 'End them',
                          checked: endMachineTerminals(),
                          onChange: setEndMachineTerminals,
                        },
                      }
                    : {})}
                  confirmLabel={archive ? 'Archive project' : 'Remove project'}
                  destructive={!archive}
                  onConfirm={() => confirmProject(state)}
                  onClose={close}
                />
              )
            }
            if (state.kind === 'project-settings') {
              const entry = source().projects.get(state.projectId)
              const checkout = [...source().targets.values()].find(
                (target) =>
                  target.projectId === state.projectId && target.worktree?.kind === 'primary'
              )?.worktree
              const cloud = entry?.cloud
              const update = props.host?.onUpdateProject
              const navProject = source()
                .tree.workspaces.flatMap((workspace) => workspace.projects ?? [])
                .find((candidate) => candidate.id === state.projectId)
              return (
                <DevProjectSettingsDialog
                  {...(production() ? repositoryFlow() : {})}
                  projectId={state.projectId}
                  identity={{
                    name: cloud?.name ?? state.name,
                    iconKey: cloud?.iconKey ?? DEFAULT_PROJECT_ICON_KEY,
                    accent: cloud?.accent ?? null,
                  }}
                  directory={checkout?.canonicalRoot ?? entry?.binding?.repository}
                  remote={entry?.binding?.source === 'remote_only'}
                  bound={Boolean(entry?.binding)}
                  {...(production() && navProject && entry?.binding?.version !== undefined
                    ? {
                        execution: projectExecution(
                          navProject,
                          entry.binding,
                          entry.binding.version
                        ),
                      }
                    : {})}
                  projectNames={props.projectNames}
                  actions={navProject ? projectMenu(navProject) : []}
                  onAction={(id) => navProject && projectAction(id, navProject)}
                  onSaveIdentity={
                    update && cloud
                      ? async (identity) => {
                          try {
                            await update(state.projectId, identity)
                            return undefined
                          } catch (error) {
                            return message(error, 'The project could not be saved.')
                          }
                        }
                      : undefined
                  }
                  onChangeDirectory={(typedPath) =>
                    setDialog({
                      kind: 'add-repository',
                      projectId: state.projectId,
                      name: state.name,
                      ...(typedPath ? { path: typedPath } : {}),
                    })
                  }
                  onClose={close}
                />
              )
            }
            // One picker adds a project and binds code to a project that has none (T3 Code's
            // add-project palette); the pick names a new project.
            const flow = repositoryFlow()
            return (
              <ProjectPicker
                scope={flow.scope}
                execute={flow.execute}
                announce={flow.announce}
                {...(flow.pickFolder ? { pickFolder: flow.pickFolder } : {})}
                {...(state.kind === 'add-repository'
                  ? { project: { id: state.projectId, name: state.name } }
                  : props.host?.onCreateProject
                    ? { onCreateProject: props.host.onCreateProject }
                    : {})}
                {...(state.kind === 'add-repository' && state.path
                  ? { initialQuery: state.path }
                  : {})}
                onAddStarted={projectAddStarted}
                releaseBoundRoot={releaseBoundRoot}
                {...(state.kind !== 'add-repository' && production() && props.host?.onCreateProject
                  ? {
                      machines: [
                        ...addFolderMachines().map(({ machine, title, connected }) => ({
                          machine,
                          title,
                          connected,
                        })),
                        ...peerProjectSources(),
                      ],
                      onPickMachine: (machine: string) =>
                        machine.startsWith(PEER_SOURCE_PREFIX)
                          ? setDialog({
                              kind: 'add-project-peer',
                              machineId: machine.slice(PEER_SOURCE_PREFIX.length),
                            })
                          : setDialog({ kind: 'add-project-machine', machine }),
                    }
                  : {})}
                onImported={(projectId) => void onRepositoryImported(projectId)}
                onCreated={() => void props.onBindingsChanged()}
                onClose={close}
              />
            )
          }}
        </Show>
      </Loading>
    </>
  )
}
