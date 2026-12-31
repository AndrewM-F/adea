// The single workspace UI. Both lanes render this exact component: the web
// entry feeds it the cookie bootstrap, the desktop entry feeds it the shell
// session bootstrap. Anything desktop-only is a flag-guarded surface
// (`updates`, account handlers, `platform`), never a forked render tree.
import { AppAgentPane, AppAgentPaneForSession } from './app-agent-pane'
import { sidebarToggleChord } from './app-chord'
import { OCTY_FACE_SRC } from '@adea-ai/app-ui/lib/octy'
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Loading,
  onCleanup,
  onSettled,
  Show,
  untrack,
  type Accessor,
} from 'solid-js'
import { type JSX } from '@solidjs/web'
import { Portal } from '@solidjs/web'
import { LOCAL_FOLDER_HOST_ID } from '@adea-ai/types/machine-host'
import type { PromptLinkResult } from '@adea-ai/types/prompt-link'
import { useQueryClient } from '@tanstack/solid-query'
import type { RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamInboxOps } from '@adea-ai/types/roam/inbox'
import type { RoamSessionOps } from '@adea-ai/types/roam/sessions'
import type { RoamSetupOps } from '@adea-ai/types/roam/setup'
import type { RoamSpendOps } from '@adea-ai/types/roam/spend'
import { useNavigate, useSearch } from '@tanstack/solid-router'
import type {
  AgentHqApiClient,
  ApiWorkspaceBootstrapResponse,
  ApiWorkspaceDeleteResponse,
} from '@adea-ai/api-client'
import {
  addBootstrapWorkspace,
  settledData,
  workspaceQueryKeys,
  useAgentListQuery,
  useTaskListQuery,
  useChannelListQuery,
  useCreateWorkspaceMutation,
  useReorderWorkspacesMutation,
  useUpdateWorkspaceMutation,
  useWorkspaceListQuery,
} from '@adea-ai/data'
import {
  useLocalConversationChanges,
  useWorkspaceEventStream,
  WorkspacePrincipalQueryProvider,
} from '@adea-ai/data/provider'
import { createOnce } from '@adea-ai/workspace-ui/kept-request-keys'
import { useAgentTasksSource } from '@adea-ai/workspace-ui/agent-tasks-source'
import { useWorkspaceState, workspaceStore } from '@adea-ai/state'
import { followDeviceTimeZone } from '@adea-ai/state/device-time-zone'
import { browserStorage } from '@adea-ai/state/persisted-storage'
import { visibleInterval } from '@adea-ai/state/visible-interval'
import { parseSimCharacterValue } from '@adea-ai/spatial/sim-bridge/character'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import {
  SettingsRow,
  SettingsSection as SettingsGroup,
} from '@adea-ai/ui/components/composites/settings'
import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import { createNoticeToast, dismissNotice, notify } from '@adea-ai/app-ui/lib/notify'
import { Toaster } from '@adea-ai/ui/components/ui/toast'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { CornerBadge, cornerBadgeLabel } from '@adea-ai/ui/components/ui/badge'
import { closeSideSheet } from '@adea-ai/app-ui/lib/side-sheet'
import { cn } from '@adea-ai/app-ui/lib/utils'
import { PanelRightClose, PanelRightOpen } from '@lucide/solid'
import { DEVICE_LEAD_PROFILE_PIN, type WorkspaceSummary } from '@adea-ai/types'
import {
  AGENT_TASKS_OVERLAY_QUERY,
  tasksConversationId,
} from '@adea-ai/workspace-ui/agent-tasks-layout'
import type { DevHarnessTerminalLaunch } from '../lib/dev-harness-terminal'
import { answerWorkspaceMembershipLocally } from '../lib/device-local-bootstrap'
import { sessionNameFor } from '../lib/session-name'
import { clearSimCharacter, savedSimCharacter } from '../lib/sim-route'
import type { DevSessionChatTarget } from './dev-session-chat'
import type {
  WorkspacePlatformServices,
  WorkspacePluginsProvider,
  OctyRuleDraft,
} from '@adea-ai/workspace-ui/platform'
import type { RegistryPluginsProviderOptions } from '@adea-ai/workspace-ui/plugins'
import { installComposerSendKey } from '@adea-ai/workspace-ui/composer-send-key'
import {
  captureDialogBackgroundState,
  releaseFrameBackgroundAfterModal,
} from '@adea-ai/workspace-ui/dialog-background-state'
import type { RailPreferencesV1 } from '@adea-ai/workspace-ui/rail-preferences'
import {
  defaultRailPreferences,
  followRailPreferences,
  markNewRailApp,
  railMoveAnnouncement,
  onRailChangedElsewhere,
  readNewRailApps,
  readRailPreferences,
  reorderRailItems,
  reorderRailItemsRelativeTo,
  writeNewRailApps,
} from '@adea-ai/workspace-ui/rail-preferences'
import type { WorkspaceView } from '@adea-ai/workspace-ui/workspace-view-toggle'
import {
  appearanceSettingsPlacement,
  awaitedSettingsSection,
  currentSettingsHash,
  provideSettingsDeviceWorkspace,
  settingsSectionHash,
  workspaceSettingsSections,
  type SettingsSection,
} from '@adea-ai/workspace-ui/workspace-settings-sections'
import { deviceLocalIdentity } from '@adea-ai/workspace-ui/device-local-workspace'
import {
  accountPhoto,
  accountProfileName,
  bindAccountProfile,
} from '@adea-ai/workspace-ui/account-profile'
import {
  pruneForeignDevScopes,
  reconcileAccountStorage,
} from '@adea-ai/workspace-ui/account-storage'
import {
  provideAppearanceRuntime,
  prefetchAppearancePanel,
  requestAppearancePanel,
  type AppearancePanelTab,
} from './workspace-appearance-control'
import { morphSettingsIntoAppearancePanel } from '../lib/appearance-panel-morph'
import {
  appearancePanelTabForHash,
  appearancePanelTabForSection,
  appearancePanelTabForEvent,
  appearancePanelTabForMenuChoice,
} from '../lib/appearance-panel-sections'
import type { WorkspaceSettingsPanelProps } from '@adea-ai/workspace-ui/workspace-settings'
import { createProjectShare, ProjectShareHost } from '@adea-ai/workspace-ui/project-share'
import { updatePending } from '@adea-ai/workspace-ui/update-pending'
import {
  ApprovalRequests,
  MachineApprovalPrompt,
  relayApprovalRequest,
} from '@adea-ai/workspace-ui/approval-requests'
import { useCortanaMemoryProposals } from '@adea-ai/workspace-ui/cortana-add-on'
import { useRelayApprovals, useSpendAlert } from '@adea-ai/workspace-ui/relay-approvals'
import { relaySessionAccess, useRelayAccess } from '@adea-ai/workspace-ui/relay-access'
import {
  ApplicationUtilities,
  type ApplicationCommands,
  createMediaQuery,
  detectShortcutPlatform,
  settingsShortcutLabel,
  type ApplicationSettingsConfig,
} from '@adea-ai/app-framework/app-utilities'
import {
  createSharedDevUtilityOwner,
  createUnavailableDevUtilityRuntime,
  type SharedDevUtilityOwner,
} from '@adea-ai/dev-view/utility-owner'
import { globalWorkspaceRailSlots, RailHomeMark } from '@adea-ai/workspace-ui/global-workspace-rail'
import { ApplicationShell } from '@adea-ai/app-framework/app-shell'
import { ReadAloudButton } from '@adea-ai/app-framework/voice'
import { createVoiceDictation } from '@adea-ai/workspace-ui/voice-dictation'
import { ChatReadAloudContext, type ChatReadAloud } from '@adea-ai/app-ui/lib/read-aloud'
import { WorkspaceLogo } from '@adea-ai/app-ui/components/workspace-logo'
import { platformModifierKey } from '@adea-ai/ui/components/ui/kbd'
import type {
  WorkspaceDeepLink,
  WorkspaceNavHost,
} from '@adea-ai/workspace-ui/conventional-workspace-shell'
import { createInstalledAppSettings } from '../lib/installed-app-settings'
import {
  appLibraryNavigationForPreferenceChange,
  appLibraryNavigationForRecovery,
  appLibraryNavigationForRequestedView,
  awaitsInstalledApp,
  devSessionNavigation,
  taskLinkApp,
} from '../lib/app-library-navigation'
import { useOptionalTheme } from '@adea-ai/ui/components/theme/lazy'
import {
  paintWorkspaceAccent,
  workspaceAccentRoles,
} from '@adea-ai/app-ui/components/workspace-accent'
import { paintAccentRoles } from '@adea-ai/ui/lib/accent-roles'
import { provideAppCommands, runAppCommand } from '@adea-ai/workspace-ui/app-commands'
import {
  appsTurnedOffByReset,
  enabledWorkspaceApps,
  enableInstalledApp,
  orderedWorkspaceApps,
  railWorkspaceApps,
  reorderWorkspaceAppsRelativeTo,
  replacesOpenApp,
  resolveWorkspaceApp,
  setWorkspaceAppEnabled,
  allWorkspaceApps,
  findWorkspaceApp,
  workspaceFrameLayout,
  type WorkspaceApp,
  type WorkspaceAppId,
} from '@adea-ai/workspace-ui/workspace-apps'
import {
  AppHostProvider,
  createAppHost,
  type AppHost,
  type AppNotice,
  type AppServices,
} from '@adea-ai/app-sdk/host'
import { AppTopbarButtons, syncFileIconSlot } from './app-slot-contributions'
import { provideFrameCommandHosts } from '@adea-ai/app-sdk/frame-commands'
import type { AppSettingValue } from '@adea-ai/app-sdk/settings'
import type { AppAgentPaneProps, AppDefinition } from '@adea-ai/app-sdk/define'
import {
  findApp,
  appSettingsPageKey,
  settingsPageContributions,
  type SettingsPageContribution,
} from '@adea-ai/app-sdk/registry'
import {
  AppRegion,
  AppView,
  createAppModes,
  KeptAppRegions,
  preloadAppRegion,
} from '@adea-ai/app-sdk/shell'
import '@adea-ai/apps/services'
import { homeApp, libraryApp, registerBuiltInApps } from '@adea-ai/apps'
import {
  resolveWorkspacePersistenceOwner,
  useWorkspacePersistence,
  useWorkspacePersistenceStatus,
  useContinueWorkspaceSessionOnly,
  WorkspacePersistenceGate,
  WorkspacePersistenceProvider,
} from '@adea-ai/workspace-ui/use-workspace-persistence'
import type { WorkspacePersistenceProblem } from '@adea-ai/workspace-ui/use-workspace-persistence'
import { type WorkspaceBreadcrumb } from '@adea-ai/workspace-ui/workspace-breadcrumbs'
import { workspaceTopBarSlots } from './workspace-top-bar'
import { installWindowDragRegions } from '../lib/window-drag-regions'
import { createRestoredWorkspaceOpener } from '../lib/open-restored-workspace'
import { createWorkspaceSelectionAuthorityGuard } from '../lib/workspace-selection-authority'
import { StartingAppView } from './starting-app-view'
import { commandForKeys } from '../lib/app-command-keys'
import { createInstalledAppProject } from '../lib/installed-app-project'
import { createInstalledAppSidecars } from '../lib/installed-app-sidecars'
import { createDeepLinkAttempts } from '../lib/workspace-deep-link'
import { closePromptLinkReview, watchPromptLinks } from '../lib/prompt-link-host'
import { openAgentSessionWithFallback } from '../lib/workspace-agent-session'
import {
  legacyDirectoryIntentRouteKey,
  normalizeLegacyDirectorySearch,
  resolveLegacyDirectoryIntent,
  stripWorkspaceDeepLinkSearch,
  WORKSPACE_DEEP_LINK_KEYS,
  workspaceSearchKey,
  type LegacyDirectoryIntent,
} from '../lib/workspace-search'
import { createDevWorkspaceNavHost } from '../lib/dev-workspace-nav-host'
import { createWorkspaceNavigationIndex } from '../lib/workspace-navigation-index'
import { RuntimeResourcesControl } from './runtime-resources-control'
import { NotificationsControl } from './notifications-control'
import type { WorkspaceSearch } from '../start/routes/__root'
import { desktopMacPermissionsService } from '../lib/desktop-permissions'
import {
  bindDesktopChatPresentation,
  reportConversationShown,
} from '../lib/desktop-chat-presentation'
import {
  isDesktopRuntime,
  type DesktopWindowTarget,
  openDesktopWindowOrToast,
  openExternalUrl,
  pickDesktopFiles,
  pickDesktopFolder,
} from '../lib/desktop-bridge'
import type { DesktopAccountDeletion } from '../lib/desktop-account-deletion'
import { DesktopAccountDeletionSettings } from './desktop-account-deletion-settings'
import {
  defaultEditorChoice,
  desktopDefaultEditorService,
  openerForPath,
} from '../lib/desktop-default-editor'
import {
  defaultTerminalChoice,
  desktopDefaultTerminalService,
} from '../lib/desktop-default-terminal'
import { ADEA_SOURCE_URL, adeaFeedbackUrl } from '../lib/feedback'
import { notifyLoadFailed } from '@adea-ai/app-ui/lib/lazy-surface'
import lazyComponent from './lazy-component'
import { homeOpensOnLaunch } from '@adea-ai/workspace-ui/home-open-on-launch'
import {
  createRoamRequests,
  createRoamRuns,
  requestNeed,
  sessionRun,
} from '@adea-ai/workspace-ui/roam/waiting'
import { createFrameFocusRescue, workspaceDocumentTitle } from '../lib/workspace-frame-focus'
import { topBarNamesView, workspaceSurface } from '../lib/workspace-surface'
import { createHomeDev } from '../lib/home-dev'
import { createHomeLimits } from '../lib/home-limits'
import {
  homeAnswer,
  homeApprovalOpen,
  homeData,
  homeRowOpen,
  readAgentProposals,
  readHomeDev,
  answerHomeDevApproval,
  type HomeAgentMemoryProposal,
  type HomeOpen,
  newestFirst,
  stampNeedsYou,
} from '../lib/home-data'
import { leadUnread, leadWaitsIn, type HomeLeadHeld, type HomeLeadRead } from '../lib/home-lead'
import { createHomeAnswers, createOpenedAt, harnessAnswerFailed } from '../lib/home-answers'
import { leadApprovalChannelSignature } from '../lib/home-lead-channels'
import {
  agentMemoryDecided,
  agentMemoryDecisions,
} from '@adea-ai/workspace-ui/agent-memory-service'
import { leadDecisions } from '@adea-ai/workspace-ui/lead-decisions'
import { useViewerOwnsWorkspace } from '../lib/workspace-owner'
import {
  frameworkListsSearch,
  movedSettingsKeys,
  workspaceHelpLinks,
  workspaceHelpShortcuts,
} from './workspace-help'
import type { WorkspaceShellProps } from '@adea-ai/apps/services'
import { LoadingIndicator } from '@adea-ai/app-ui/components/loading-indicator'
import { LoadingBar } from '@adea-ai/ui/components/ui/progress'
import { WorkspaceEntryLoading } from './workspace-entry-loading'

/**
 * How often an attended window re-reads lead approvals across its active conversations: one
 * workspace-scoped request (plus the events of any turn that waits), once a minute and never while
 * the window is hidden or unused.
 */
const HOME_LEAD_APPROVALS_POLL_MS = 60_000
/** Reading what lead turns wait on starts after the workspace shows, so its code loads then. */
const loadHomeLeadRead = () => import('../lib/home-lead-read')
/**
 * How often the memories Agents proposed are read again: one request for each Agent that keeps
 * memory. They also read whenever a conversation or an Agent is added, and when Home or
 * the notifications open, and none holds up a turn.
 */
const HOME_MEMORY_POLL_MS = 5 * 60_000

/**
 * A greeting name: the label's first word, unless the label is an email address. Only a signed-in
 * account has a name; a guest's label ("Not signed in") is a status, not a name.
 */
function homeFirstName(label: string | undefined): string | undefined {
  const first = label?.trim().split(/\s+/)[0]
  return first && !first.includes('@') ? first : undefined
}

// The native updater is available in local development and packaged desktop,
// and excluded by the existing lane flag in the production web build.
declare const __ADEA_DESKTOP_COMPONENTS__: boolean
// An app's `settings` fields as its Settings page; loads when such a page first opens.
const AppSettingsSection = lazyComponent(() =>
  import('@adea-ai/app-sdk/settings-page').then((module) => module.AppSettingsSection)
)

const VersionDialog = __ADEA_DESKTOP_COMPONENTS__
  ? lazyComponent(() => import('./version-dialog').then((module) => module.VersionDialog))
  : () => null

/** The frame's view region: where the skip link lands for a view without a landmark of its own. */
const VIEW_FRAME_ID = 'workspace-view'

// The shell's sidebar toggle, where a closing contextual sidebar returns focus.
const sidebarOpener = () =>
  document.querySelector<HTMLButtonElement>(
    '.workspace-frame [data-slot="shell-top-bar-toggle"] button'
  ) ?? undefined

// Publishes one view's sidebar path to the top bar; a later registration wins,
// and an unregister clears only its own crumbs.
const breadcrumbHost = (
  current: Accessor<Accessor<readonly WorkspaceBreadcrumb[]> | undefined>,
  set: (crumbs: Accessor<readonly WorkspaceBreadcrumb[]> | undefined) => void
): WorkspaceNavHost => ({
  registerBreadcrumbs: (crumbs) => {
    set(crumbs)
    return () => {
      if (current() === crumbs) set(undefined)
    }
  },
})

// Every list of apps (rail, App Library, frame) reads the SDK registry: the built-in apps join it
// here, before the shell first reads it.
registerBuiltInApps()

// Development-only ChatView visual fixture (#536 evidence lane). The import is
// lazy and the mount is `import.meta.env.DEV`-gated, so production bundles
// never contain the fixture route.
const ChatVisualFixture = lazyComponent(
  () => {
    if (import.meta.env.DEV) {
      return import('@adea-ai/dev-view/chat/visual-fixture').then(
        ({ ChatVisualFixture: Fixture }) => Fixture
      )
    }
    return Promise.resolve(() => <WorkspaceEntryLoading />)
  },
  { loading: () => <WorkspaceEntryLoading /> }
)

// The hosted Agent Sim the Virtual app's scene viewport shows (its `virtualWorkspace` service),
// shared with the designers below.
const HostedSim = lazyComponent(
  () => import('./hosted-sim-entry').then(({ HostedSimEntry }) => HostedSimEntry),
  { loading: () => null }
)

const CharacterDesignerWorkspace = lazyComponent(
  () =>
    import('./character-designer-entry').then(
      ({ CharacterDesignerEntry }) => CharacterDesignerEntry
    ),
  { dismiss: (props) => props.onClose() }
)

const RoomDesignerWorkspace = lazyComponent(
  () => import('./room-designer-entry').then(({ RoomDesignerEntry }) => RoomDesignerEntry),
  { loading: () => <WorkspaceEntryLoading />, dismiss: (props) => props.onClose() }
)

// Setting Roam up, above Home's widgets; draws nothing while Roam is off.
const RoamHomeSetup = lazyComponent(
  () => import('@adea-ai/workspace-ui/roam/home-setup').then((module) => module.RoamHomeSetup),
  { ssr: false }
)

// A prompt link's review (adea#398); its chunk loads only when a link opens.
const PromptLinkReview = lazyComponent(
  () =>
    import('@adea-ai/workspace-ui/prompt-link-review').then(
      ({ PromptLinkReview: Review }) => Review
    ),
  { ssr: false, dismiss: (props) => props.onClose() }
)

const PluginsDialog = lazyComponent(
  () => import('@adea-ai/workspace-ui/plugins-dialog').then((module) => module.PluginsDialog),
  { ssr: false, dismiss: (props) => props.onClose() }
)

// Each Settings panel is Adea-owned content inside the framework's settings
// dialog; its chunk loads when Settings first shows a section.
const WorkspaceSettingsPanel = lazyComponent(
  () =>
    import('@adea-ai/workspace-ui/workspace-settings').then(
      ({ WorkspaceSettingsPanel: Panel }) => Panel
    ),
  { ssr: false, loading: () => <LoadingIndicator label="Loading settings" /> }
)

// The search field at the top of the Settings sidebar; its chunk loads when Settings opens.
const SettingsNavigationSearch = lazyComponent(
  () =>
    import('@adea-ai/workspace-ui/settings-search-field').then(
      ({ SettingsNavigationSearch: Search }) => Search
    ),
  { ssr: false }
)

// The name-only create dialog the top bar's workspace switcher and Settings
// open. Lazy like the other dialogs: its chunk loads when it opens.
const CreateWorkspaceDialog = lazyComponent(
  () =>
    import('@adea-ai/workspace-ui/create-workspace-dialogs').then(
      ({ CreateWorkspaceDialog: Dialog }) => Dialog
    ),
  { ssr: false, dismiss: (props) => props.onClose() }
)

function WorkspaceBootstrapFailure(props: { retry?: () => void }) {
  return (
    <main class="conventional-workspace conventional-workspace--loading">
      <EmptyState
        announceAs="alert"
        title="Could not open the workspace."
        detail="Check your connection, then try again."
        {...(props.retry ? { action: () => props.retry?.(), actionLabel: 'Try again' } : {})}
      />
    </main>
  )
}

function workspacePersistenceProblemMessage(problem: WorkspacePersistenceProblem): string {
  switch (problem) {
    case 'storage-unavailable':
      return 'Storage blocked. Changes won’t survive a reload.'
    case 'storage-read-failed':
      return 'Couldn’t read saved drafts.'
    case 'session-only':
      return 'Session-only mode. Changes won’t survive a reload.'
    case 'storage-write-failed':
      return 'A save is pending. ADEA will retry.'
    case 'storage-cleanup-failed':
      return 'Draft saved. Older copies weren’t merged.'
    case 'record-limit':
      return 'Saving paused. Copy your draft before leaving.'
  }
}

function WorkspacePersistenceLoading() {
  const status = useWorkspacePersistenceStatus()
  const continueSessionOnly = useContinueWorkspaceSessionOnly()
  return (
    <main class="conventional-workspace conventional-workspace--loading" aria-busy="true">
      <Show when={status().problem}>
        {(problem) => (
          // The workspace has nothing else to show yet: the notice takes the page's room.
          <EmptyState
            announceAs="status"
            title={workspacePersistenceProblemMessage(problem())}
            detail={
              problem() === 'storage-unavailable' ||
              problem() === 'storage-read-failed' ||
              problem() === 'storage-write-failed'
                ? 'Continue without saved drafts?'
                : ''
            }
            {...(problem() === 'storage-unavailable' ||
            problem() === 'storage-read-failed' ||
            problem() === 'storage-write-failed'
              ? {
                  action: () => continueSessionOnly()(),
                  actionLabel: 'Continue in session-only mode',
                }
              : {})}
          />
        )}
      </Show>
      <LoadingBar label="Opening workspace" />
    </main>
  )
}

/** The app whose main region draws an app: its own, or the one it is a mode of (`modeOf`). */
function regionOwner(app: WorkspaceApp | undefined): WorkspaceApp | undefined {
  const owner = app?.definition.modeOf?.app
  return owner ? findWorkspaceApp(owner) : app
}

/**
 * Starts loading an app's main region (the owner's, for a mode of another app), on hover or focus
 * so the switch feels instant. The mount shares the region's loader, so the module map
 * deduplicates a preload that races the mount itself.
 */
function preloadApp(id: string) {
  const definition = regionOwner(findWorkspaceApp(id))?.definition
  if (definition) void preloadAppRegion(definition)
}

// Same trick for the overlay panels: hovering the rail button or the account
// menu trigger downloads the dialog chunk before the click lands.
/** Stands in for the active workspace while none is reachable; it names no hosted record. */
const unreachableWorkspace: WorkspaceSummary = {
  accent: null,
  canArchive: false,
  canDelete: false,
  id: 'device-local',
  isPersonal: true,
  logo: { kind: 'home' },
  name: 'Home',
  scene: 'home',
  sortOrder: 0,
  updatedAt: new Date(0).toISOString(),
  version: 0,
}

function preloadPanel(panel: 'plugins' | 'settings') {
  if (panel === 'plugins') {
    void import('@adea-ai/workspace-ui/plugins-dialog')
    // The dialog's catalog provider resolves through the same deferred import.
    void import('@adea-ai/workspace-ui/plugins')
  } else {
    void import('@adea-ai/workspace-ui/workspace-settings')
  }
}

/**
 * One Settings section's panel, with the workspace data it needs. It mounts only
 * while the framework's settings dialog shows that section.
 */
function WorkspaceSettingsSection(
  props: Omit<WorkspaceSettingsPanelProps, 'agents' | 'client' | 'onUpdateWorkspace'> & {
    client: AgentHqApiClient
  }
) {
  const agentsQuery = useAgentListQuery(props.client, () => props.workspace.id)
  const updateWorkspace = useUpdateWorkspaceMutation(props.client)
  return (
    <WorkspaceSettingsPanel
      {...props}
      agents={settledData(agentsQuery) ?? []}
      onUpdateWorkspace={async (update, workspaceId) => {
        // A workspace that lives only on this device keeps its look on the device.
        if (props.hosted === false) {
          await deviceLocalIdentity.update(workspaceId, update)
          return
        }
        await updateWorkspace.mutateAsync({ update, workspaceId })
      }}
    />
  )
}

export function createDeferredPluginsProvider(
  options: RegistryPluginsProviderOptions
): WorkspacePluginsProvider {
  let provider: Promise<WorkspacePluginsProvider> | undefined
  let loaded: WorkspacePluginsProvider | undefined
  const load = () => {
    provider ??= import('@adea-ai/workspace-ui/plugins')
      .then(({ createRegistryPluginsProvider }) => createRegistryPluginsProvider(options))
      .then((value) => {
        loaded = value
        return value
      })
      .catch((error: unknown) => {
        // Not kept: the next call loads the provider again.
        provider = undefined
        throw error
      })
    return provider
  }
  return {
    cacheIdentity: () => {
      const workspaceId = options.getWorkspaceId()
      const userId = options.getUserId()
      const principal =
        userId === undefined
          ? { kind: 'unknown' }
          : userId === null
            ? { kind: 'anonymous' }
            : { kind: 'principal', userId }
      return JSON.stringify([workspaceId ?? null, principal])
    },
    getState: () => loaded?.getState?.() ?? 'idle',
    list: () => load().then((value) => value.list()),
    requestInstall: (pluginId) => load().then((value) => value.requestInstall(pluginId)),
    requestUninstall: (pluginId) =>
      load().then((value) => {
        if (!value.requestUninstall) throw new Error('Uninstall is unavailable')
        return value.requestUninstall(pluginId)
      }),
  }
}

/**
 * How a host with a Dev Runtime shows a Dev session as a chat, and what Dev
 * shows before the runtime has any session. Without it, Dev sessions show as
 * terminals only.
 */
type DevSessionChatSlots = Readonly<{
  renderSessionChat: (session: DevSessionChatTarget) => JSX.Element
  /** Opens a new session's first terminal running the person's default CLI harness. */
  launchHarnessTerminal?: (
    session: DevSessionChatTarget,
    options?: Readonly<{ signal?: AbortSignal; harness?: string; alongside?: true }>
  ) => Promise<DevHarnessTerminalLaunch>
  /** Reads what that launch needs ahead of it, so a new session's harness starts at once. */
  prepareHarnessTerminal?: (scope: DevSessionChatTarget['scope']) => void
  renderFirstRun: (context: {
    fallback: JSX.Element
    onAddProject: () => void
    onNewSession: (projectId: string) => void
    projectCount: number
    refresh: () => Promise<unknown>
  }) => JSX.Element
  /** The Dev view setup (adea#333-#335), shown while the workspace has no project. */
  renderOnboarding?: (context: {
    fallback: JSX.Element
    onAddProject: (machine?: string) => void
    refresh: () => Promise<unknown>
  }) => JSX.Element
  /** Told how many projects Dev lists, so a project added during setup finishes it. */
  onProjectsListed?: (count: number) => void
}>

type WorkspaceNavigationAccount = Readonly<{
  authenticated: boolean
  /** The sign-in ended while its workspace is open: the account controls offer to sign in again. */
  ended?: boolean
  busy: boolean
  /** The hosted page that deletes the signed-in account; omitted where no account cookie exists. */
  deleteAccountHref?: string
  /** The desktop's route to the same page: it opens in the system browser, then checks the outcome. */
  deleteAccount?: DesktopAccountDeletion
  label: string
  /** Why the last sign-in did not finish; Settings › Account says it while signed out. */
  issue?: string
  onOpenUpdates?(opener: HTMLButtonElement | undefined): void
  onSignIn(): void
  onSignOut(): void | Promise<void>
}>

export type WorkspaceNavigationProps = Readonly<{
  remoteDevActive?: () => boolean
  remoteDevEntry?: () => JSX.Element | undefined
  /**
   * Opens a session Octy runs for the workspace in Dev's read-only view; resolves false for a
   * project's own session, which then opens through the Dev deep link. Desktop only.
   */
  openAgentSession?: (runtimeSessionId: string) => Promise<boolean>
  account: WorkspaceNavigationAccount
  activeWorkspace?: WorkspaceSummary
  /**
   * True while the open workspace lives only on this device (no account, or the workspace
   * service is out of reach). Its name, mark and accent are then saved on the device, and the
   * hosted-only settings rows are replaced by plain notes.
   */
  deviceLocal?: boolean
  /**
   * The signed-in principal's stable id, from the lane's own principal source.
   * A change clears the account-scoped caches (`watchAccountIdentity`); absent,
   * the guard stays inert.
   */
  accountPrincipalId?: () => string | null | undefined
  /** Already-authorized bootstrap data, seeded before principal-scoped queries mount. */
  initialBootstrap?: () => ApiWorkspaceBootstrapResponse | undefined
  /** The outer bootstrap owns loading and retry while identity is still unknown. */
  bootstrapFailed?: () => boolean
  retryBootstrap?: () => void
  client: AgentHqApiClient
  /** Desktop authorizes local content per workspace before switching. */
  onAuthorizeWorkspace?(workspaceId: string): Promise<void>
  onWorkspaceDeleted?(result: ApiWorkspaceDeleteResponse): void
  /**
   * The workspace about to open. Desktop keeps the list it started with, so it must hear of one
   * created or shared since, or the switch falls back to the workspace already open.
   */
  onOpenWorkspace?(workspace: WorkspaceSummary): void
  /** The workspace list as last read from the service, for a host that keeps its own copy. */
  onWorkspacesListed?(workspaces: readonly WorkspaceSummary[]): void
  platform: 'desktop' | 'web'
  characterDesigner?: boolean
  roomDesigner?: boolean
  devSessionChat?: DevSessionChatSlots
  services: WorkspacePlatformServices
  updates?: Readonly<{ open: boolean; onOpenChange(open: boolean): void }>
  virtual: boolean
  virtualProps: WorkspaceShellProps
  utilityOwner?: SharedDevUtilityOwner
  workspaces: readonly WorkspaceSummary[]
}>

// The toggle's corner dot draws no number, so the toggle's name carries the count.
const relayApprovalLabel = (count: number) =>
  `${cornerBadgeLabel(count)} ${count === 1 ? 'request' : 'requests'} waiting`

const TASKS_OPEN_STORAGE_KEY = 'adea:agent-tasks-open:v1'
/** The open state kept while the sidebar was called Threads; read until it is toggled again.
 * Remove with the other `threads` keys in v0.180 (docs/specs/tasks.md). */
const LEGACY_TASKS_OPEN_STORAGE_KEY = 'adea:agent-threads-open:v1'
/**
 * The toast stack's focus shortcut until the shortcut registry loads, Alt+Shift+T: plain Alt+T
 * fires Dev view's New agent terminal chord. Repeated here because this file may load the Dev
 * package only through its dynamic import; after that the person's own keys apply.
 */
const TOAST_REGION_SHORTCUT = 'alt+shift+t'

/**
 * Agent view's Tasks sidebar starts open; a device remembers closing it. A
 * narrow viewport overlays the sidebar on the conversation, so it starts closed.
 */
function readTasksOpen(): boolean {
  try {
    if (window.matchMedia(AGENT_TASKS_OVERLAY_QUERY).matches) return false
    return (
      (window.localStorage.getItem(TASKS_OPEN_STORAGE_KEY) ??
        window.localStorage.getItem(LEGACY_TASKS_OPEN_STORAGE_KEY)) !== '0'
    )
  } catch {
    return true
  }
}

function writeTasksOpen(open: boolean): void {
  try {
    window.localStorage.setItem(TASKS_OPEN_STORAGE_KEY, open ? '1' : '0')
  } catch {
    // Storage refused: the choice lasts for this session only.
  }
}

// A legacy `?directory=` link opens its Agent view surface.
function applyLegacyDirectorySection(section: 'agents' | 'inbox') {
  workspaceStore.getState().setActiveSurface(section === 'agents' ? 'agents' : 'conversation')
}

/** Whether a location hash addresses Settings. */
function isSettingsLink(hash: string): boolean {
  return hash === '#settings' || hash.startsWith('#settings/')
}

/** The rail's live-region announcement for one applied move of `id`. */
function railMoveAnnouncementFor(
  id: WorkspaceAppId,
  previous: RailPreferencesV1,
  next: RailPreferencesV1
): string {
  const position = railWorkspaceApps(next).findIndex((app) => app.id === id) + 1
  const moved = position !== railWorkspaceApps(previous).findIndex((app) => app.id === id) + 1
  return railMoveAnnouncement(
    findWorkspaceApp(id)?.name ?? id,
    position,
    railWorkspaceApps(next).length,
    moved
  )
}

/** The Library announcement follows every built-in tile, including hidden apps. */
function appLibraryMoveAnnouncementFor(
  id: WorkspaceAppId,
  previous: RailPreferencesV1,
  next: RailPreferencesV1
): string {
  const previousPosition = orderedWorkspaceApps(previous).findIndex((app) => app.id === id) + 1
  const ordered = orderedWorkspaceApps(next)
  const position = ordered.findIndex((app) => app.id === id) + 1
  return railMoveAnnouncement(
    findWorkspaceApp(id)?.name ?? id,
    position,
    ordered.length,
    position !== previousPosition
  )
}

// Rail customization applies the versioned order/hidden preference, keeping
// the active view visible even when it is hidden. Unknown ids preserved by
// the preference (contributions from other builds) never reach the rail.

const ANONYMOUS_BROWSER_OWNER_ID = 'anonymous-browser'

const LEGACY_PROFILE_NOTICE = 'account-profile-move'

/**
 * After sign-in, when an earlier version kept a photo or name on this device and the account
 * has neither: offers once to move it to the account. The device's copy is already deleted.
 */
function offerLegacyProfile(
  legacy: Readonly<{ name: string; photo: string }>,
  move: () => Promise<boolean>
) {
  notify(
    'info',
    legacy.photo ? 'Move your profile photo to your account?' : 'Move your name to your account?',
    {
      key: LEGACY_PROFILE_NOTICE,
      description: 'It was saved on this device only.',
      persistent: true,
      action: () => (
        <Button
          size="xs"
          variant="outline"
          onClick={() => {
            dismissNotice(LEGACY_PROFILE_NOTICE)
            void move().then((moved) =>
              moved
                ? notify('success', 'Moved to your account', { key: LEGACY_PROFILE_NOTICE })
                : notify('error', 'Couldn’t move it. Add it again in Settings › Account.', {
                    key: LEGACY_PROFILE_NOTICE,
                  })
            )
          }}
        >
          Move
        </Button>
      ),
    }
  )
}

export function WorkspaceNavigation(props: WorkspaceNavigationProps) {
  const identity = () => (props.accountPrincipalId ? props.accountPrincipalId() : null)
  const identityKnown = () => identity() !== undefined
  // Local app state belongs to the signed-in account: another account's is deleted as this one
  // signs in, and signing out deletes it. A memo computes when it is created, so views below read
  // their stored state only after this.
  createMemo(() =>
    reconcileAccountStorage({
      authenticated: props.account.authenticated,
      principalId: identity(),
      signedOutIsFinal: props.platform === 'web',
    })
  )
  const persistenceOwner = () =>
    resolveWorkspacePersistenceOwner({
      principalId: identity() ?? null,
      // Desktop local Home is minted once per shell data directory. Its
      // workspace id comes from that durable local Scope and is the owner even
      // when no cloud principal is available.
      deviceLocal: props.deviceLocal === true || identity() === null,
      // No account is required, so a signed-out web visitor has neither a
      // principal id nor a device-local Home. Its browser profile is then the
      // owner; without one, persistence would never become ready and the
      // workspace would stay on its loading screen.
      deviceLocalWorkspaceId:
        props.deviceLocal === true ? props.activeWorkspace?.id : ANONYMOUS_BROWSER_OWNER_ID,
    })
  // A device-local Home has no hosted workspace: its bootstrap and workspace list are the host's
  // already-authorized answer, so a stale-cache re-read (Agent view mounting after Dev view) never
  // reaches Adea. Registered before the principal-scoped queries below mount.
  // A memo computes when it is created, so the answer is in place before those queries subscribe.
  createMemo(() => {
    const client = props.client
    if (props.deviceLocal !== true || !props.initialBootstrap) return
    onCleanup(answerWorkspaceMembershipLocally(client, () => props.initialBootstrap?.()))
  })
  // The profile photo and name belong to the signed-in account: read while signed in, forgotten
  // on sign-out, so a signed-out window shows the default icon and no name.
  createEffect(
    () => {
      const principalId = identity()
      return props.account.authenticated && principalId
        ? { principalId, client: props.client }
        : null
    },
    (binding) => void bindAccountProfile(binding, offerLegacyProfile)
  )
  // Dev View's chat transcripts offer read aloud on agent replies through this.
  const readAloud: ChatReadAloud = (text) => (
    <Show when={props.services.voice}>
      {(client) => <ReadAloudButton client={client()} text={text} />}
    </Show>
  )
  return (
    <WorkspacePrincipalQueryProvider
      enabled={identityKnown}
      fallback={
        <Show when={props.bootstrapFailed?.()} fallback={<WorkspaceEntryLoading />}>
          <WorkspaceBootstrapFailure retry={props.retryBootstrap} />
        </Show>
      }
      identity={identity}
      worksOffline={isDesktopRuntime()}
      onIdentityChange={() => {
        // Fence late selection callbacks from the retired principal before the
        // new client and its observers mount. Bumping both ids covers bootstrap
        // moments where the active workspace prop and store selection differ.
        const workspaceIds = new Set([
          props.activeWorkspace?.id,
          workspaceStore.getState().selectedWorkspaceId ?? undefined,
        ])
        for (const workspaceId of workspaceIds) {
          if (workspaceId) workspaceStore.getState().invalidateConversationAudience(workspaceId)
        }
      }}
      initialize={(queryClient) => {
        const bootstrap = props.initialBootstrap?.()
        const principalId = identity()
        if (
          bootstrap &&
          (principalId === undefined || (bootstrap.principal.userId ?? null) === principalId)
        ) {
          // The bootstrap query establishes/rotates the desktop guest session.
          // Copy the already-authorized response into the isolated cache so a
          // principal switch never sends a second bootstrap POST.
          queryClient.setQueryData(workspaceQueryKeys.bootstrap, bootstrap)
        }
        queryClient.setQueryData(workspaceQueryKeys.list, props.workspaces)
      }}
    >
      <WorkspacePersistenceProvider owner={persistenceOwner}>
        <WorkspacePersistenceGate fallback={<WorkspacePersistenceLoading />}>
          <ChatReadAloudContext value={readAloud}>
            <WorkspaceNavigationContent {...props} />
          </ChatReadAloudContext>
        </WorkspacePersistenceGate>
      </WorkspacePersistenceProvider>
    </WorkspacePrincipalQueryProvider>
  )
}

// Every search key the address carries, including ones the router does not validate.
const urlSearch = () =>
  Object.fromEntries(new URLSearchParams(window.location.search)) as WorkspaceSearch

function WorkspaceNavigationContent(props: WorkspaceNavigationProps) {
  const queryClient = useQueryClient()
  const workspaceList = useWorkspaceListQuery(props.client)
  // The Home that lives only on this device keeps its look on the device: the listed copy
  // carries the saved name, mark and accent, so the top bar's switcher follows a change made in
  // Settings at once instead of after a restart.
  const orderedWorkspaces = createMemo(() => {
    const listed = settledData(workspaceList) ?? props.workspaces
    return props.deviceLocal === true
      ? listed.map((workspace) => deviceLocalIdentity.apply(workspace))
      : listed
  })
  // Only a list read since this view opened: an older one can miss a workspace made after it.
  const freshlyListed = () => workspaceList.isFetchedAfterMount && !workspaceList.isError
  createEffect(
    () => (props.deviceLocal === true || !freshlyListed() ? undefined : settledData(workspaceList)),
    (listed) => {
      if (listed) props.onWorkspacesListed?.(listed)
    }
  )
  // The workspace on show as last saved. The desktop host's `activeWorkspace` is the copy it started
  // with, so a new name, accent or Virtual world is read from the list, which every save refreshes.
  const currentWorkspace = createMemo(() => {
    const active = props.activeWorkspace
    const listed = orderedWorkspaces().find(({ id }) => id === active?.id)
    return active && listed && listed.version >= active.version ? listed : active
  })
  const unavailableRuntime = createUnavailableDevUtilityRuntime('channel_unauthenticated')
  const utilityRuntime = props.services.devRuntime ?? {
    ...unavailableRuntime,
    preferenceScope: () =>
      import.meta.env.DEV &&
      typeof window !== 'undefined' &&
      new URL(window.location.href).searchParams.get('devE2e') === 'preserved'
        ? {
            accountId: '00000000-0000-4000-8000-000000000001',
            workspaceId: '00000000-0000-4000-8000-000000000002',
            runtimeNodeId: '00000000-0000-4000-8000-000000000003',
          }
        : undefined,
  }
  // Dev state kept for another Dev runtime account (a pairing, an earlier install) is deleted
  // once this window knows its own.
  createMemo(() => {
    const devAccountId = utilityRuntime.preferenceScope?.()?.accountId
    if (props.account.authenticated && props.accountPrincipalId?.() && devAccountId)
      untrack(() => pruneForeignDevScopes(devAccountId))
  })
  const utilityOwner =
    props.utilityOwner ?? createSharedDevUtilityOwner(utilityRuntime, browserStorage())
  if (!props.utilityOwner) onCleanup(() => utilityOwner.dispose())
  const [updatesOpener, setUpdatesOpener] = createSignal<HTMLButtonElement>()
  const [feedbackError, setFeedbackError] = createSignal('')
  createNoticeToast(feedbackError, { key: 'workspace-feedback' })
  // Send Feedback opens GitLab's prefilled issue form. The browser gives no
  // success signal (noopener returns null even on success), so only a thrown
  // error surfaces a toast. On the desktop shell window.open cannot
  // leave the app's webview, so the link hands off to the system browser
  // through the shell's external-link command.
  const openFeedback = (opener: HTMLButtonElement | undefined) => {
    void opener
    const url = adeaFeedbackUrl(props.services.app?.version, props.platform)
    const opening = isDesktopRuntime()
      ? openExternalUrl(url)
      : Promise.try(() => window.open(url, '_blank', 'noopener,noreferrer'))
    void opening.then(
      () => setFeedbackError(''),
      (caught: unknown) => {
        setFeedbackError(
          caught instanceof Error
            ? `Could not open the ADEA feedback form: ${caught.message}. Please try again.`
            : 'Couldn’t open feedback. Try again.'
        )
      }
    )
  }
  // Project links (feedback, About's source, Help Center resources) share the
  // same handoff: undefined on web lets the shared composites use anchors.
  const openExternal = isDesktopRuntime() ? openExternalUrl : undefined
  // The Dev sidebar's authorize step offers the shell's native folder picker
  // only on the desktop runtime; on web the typed path input stays the sole
  // way in.
  const pickFolder = isDesktopRuntime() ? () => pickDesktopFolder() : undefined
  // The terminal agent toolbar's Voice and Attach chips: dictation over the desktop's voice client
  // and the native file picker. Terminals are desktop-only, so the chips are too.
  const terminalAgentTools = () => {
    if (!isDesktopRuntime()) return undefined
    const voice = props.services.voice
    return {
      pickFiles: pickDesktopFiles,
      ...(voice ? { dictation: () => createVoiceDictation(voice) } : {}),
    }
  }
  // The worktree menu's "Open in <editor>" exists only on the desktop, where the shell can open a
  // folder; the choice itself is made in Settings.
  const openInEditor = isDesktopRuntime() ? defaultEditorChoice : undefined
  const openInTerminal = isDesktopRuntime() ? defaultTerminalChoice : undefined
  const externalOpen = isDesktopRuntime() ? { openerFor: openerForPath } : undefined
  // Projects and sessions open in native windows of their own only on the desktop (adea#404).
  const openInNewWindow = isDesktopRuntime()
    ? (target: DesktopWindowTarget) =>
        openDesktopWindowOrToast(target, (message) =>
          notify('error', message, { key: 'desktop-window-open' })
        )
    : undefined
  // The composers send on Enter; a person who chose ⌘/Ctrl+Enter in Settings has that applied here.
  onSettled(() => installComposerSendKey())
  onSettled(followDeviceTimeZone)
  onSettled(() => {
    if (isDesktopRuntime()) {
      void desktopDefaultEditorService.get().catch(() => undefined)
      void desktopDefaultTerminalService.get().catch(() => undefined)
    }
  })
  const [sidebarActionMount, setSidebarActionMount] = createSignal<HTMLDivElement>()
  const [toolbarMount, setToolbarMount] = createSignal<HTMLDivElement>()
  // The Agent shell reports its bootstrap fallback: while it renders the
  // skeleton or the error state, no contextual sidebar is mounted, so the top
  // bar's contextual toggle has nothing to control and hides (mirroring the
  // trailing slot, which hides when no view supplies it).
  const [agentShellBootstrapFallback, setAgentShellBootstrapFallback] = createSignal(false)
  const [utilityOpener, setUtilityOpener] = createSignal<HTMLButtonElement>()
  const [characterDesignerEnabled, setCharacterDesignerEnabled] = createSignal<boolean>(
    () => props.characterDesigner ?? false
  )
  const [roomDesignerEnabled, setRoomDesignerEnabled] = createSignal<boolean>(
    () => props.roomDesigner ?? false
  )
  const globalPanel = useWorkspaceState((state) => state.globalPanel)
  const selectedWorkspaceId = useWorkspaceState((state) => state.selectedWorkspaceId)
  // Dev View records its resolved selection in the shared store (it is the
  // field family's single writer); the URL request flows in through the
  // `devDeepLinkSelection` prop and the resolution back through
  // `applyDevSelection`, so nothing here mirrors the store into the URL. The
  // session accessor feeds the desktop presentation hint only.
  const devSelectedSessionId = useWorkspaceState((state) => state.selectedRuntimeSessionId)
  const selectedDevProjectId = useWorkspaceState((state) => state.selectedDevProjectId)
  const devFocusMode = useWorkspaceState((state) => state.devFocusMode)
  // Rail customization is a device-local versioned preference with unknown-
  // contribution preservation; a corrupt record falls back without deleting
  // the unread value.
  const [librarySearchRequest, setLibrarySearchRequest] = createSignal(0)
  const [librarySearchRequestHandled, setLibrarySearchRequestHandled] = createSignal(0)
  // The App Library's search text and enabled-only filter live with the shell, not the page, so they
  // survive leaving and returning within this session. They are not in the URL (no history entries)
  // and reset on reload.
  const [librarySearch, setLibrarySearch] = createSignal('')
  const [libraryEnabledOnly, setLibraryEnabledOnly] = createSignal(false)
  // Read while the shell is built (it renders only on the client): the app recovery below
  // runs on the first flush, and Solid 2's onSettled comes after it, so a deep link to an
  // enabled optional app (`app=kanban`) was "recovered" against the defaults and dropped.
  const [railPreferences, setRailPreferences] = createSignal<RailPreferencesV1>(
    readRailPreferences(() => (typeof window === 'undefined' ? undefined : window.localStorage)),
    { equals: false }
  )
  const rail = followRailPreferences({
    shown: railPreferences,
    show: (next) => setRailPreferences(next),
    turnsOffOpenApp: (next) =>
      !libraryOpen() && replacesOpenApp(railPreferences(), next, requestedAppId()),
  })
  onCleanup(rail.stop)
  const persistRailPreferences = (next: RailPreferencesV1) => {
    const requested = requestedAppId()
    const wasLibrary = libraryOpen()
    rail.save(next)
    const navigation = appLibraryNavigationForPreferenceChange({
      preferences: next,
      requestedAppId: requested,
      libraryOpen: wasLibrary,
    })
    if (navigation.kind === 'open-library') openAppLibrary(navigation.replace)
    else if (navigation.kind === 'open-app') changeApp(navigation.appId, navigation.replace)
  }
  // Apps added from the App Library carry a dot on their rail icon until they are first opened.
  const [newRailApps, setNewRailApps] = createSignal<readonly string[]>(
    readNewRailApps(() => (typeof window === 'undefined' ? undefined : window.localStorage))
  )
  const markRailApp = (id: string, isNew: boolean) => {
    const next = markNewRailApp(newRailApps(), id, isNew)
    if (next === newRailApps()) return
    setNewRailApps(next)
    writeNewRailApps(() => window.localStorage, next)
  }
  onSettled(() =>
    onRailChangedElsewhere(window, () => {
      setRailPreferences(readRailPreferences(() => window.localStorage))
      setNewRailApps(readNewRailApps(() => window.localStorage))
    })
  )
  // The stream lives above view switching: agent/virtual/dev share the query
  // cache, so one subscription keeps every lane's lists fresh instead of
  // reconnecting and replaying on each surface change.
  useWorkspaceEventStream({
    enabled: () => !props.deviceLocal,
    headers: () => props.client.eventStreamHeaders(),
    fetchImpl: (input, init) => props.client.syncTransport().fetch(input, init),
    identity: () => props.accountPrincipalId?.(),
    url: () => {
      const id = props.activeWorkspace?.id
      return id ? props.client.workspaceEventStreamUrl(id) : undefined
    },
    workspaceId: () => props.activeWorkspace?.id,
  })
  useLocalConversationChanges(props.client, () => props.activeWorkspace?.id)
  const search = useSearch({ strict: false })
  const currentSearch = () => search() as WorkspaceSearch
  const navigate = useNavigate()

  const audienceEpoch = useWorkspaceState(
    (state) => state.conversationAudienceEpochs[props.activeWorkspace?.id ?? ''] ?? 0
  )
  const selectionAuthorityGuard = createWorkspaceSelectionAuthorityGuard({
    audienceEpoch,
    principalId: () => props.accountPrincipalId?.(),
    workspaceId: () => props.activeWorkspace?.id,
  })
  onCleanup(() => selectionAuthorityGuard.dispose())
  const selectionAuthority = () => selectionAuthorityGuard.capture()
  const isCurrentSelectionAuthority = selectionAuthorityGuard.isCurrent

  // Home is not an app: `app=home` lays Home over the view the route already names. Reading it
  // as an app id made recovery "repair" the link back to that view the moment Home opened.
  const requestedAppId = () =>
    (currentSearch().app === 'home' ? undefined : currentSearch().app) ??
    (roomDesignerEnabled() || characterDesignerEnabled() ? 'virtual' : currentSearch().view) ??
    (props.virtual ? 'virtual' : 'agent')
  // An installed app the window opened on, until it registers: nothing stands in for it meanwhile.
  const appStarting = (id: string) => {
    const app = props.services.appPackages?.startingApp?.(id)
    return app !== undefined && !app.failed
  }
  const awaitedAppId = createMemo(() => {
    const requested = requestedAppId()
    return awaitsInstalledApp({
      preferences: railPreferences(),
      requestedAppId: requested,
      starting: appStarting(requested),
    })
      ? requested
      : undefined
  })
  // Read by every rail button, the top bar and each view branch: resolve it once per change.
  const activeApp = createMemo(() =>
    awaitedAppId() ? undefined : resolveWorkspaceApp(railPreferences(), requestedAppId())
  )
  const activeAppId = (): WorkspaceAppId =>
    activeApp()?.id ?? ((awaitedAppId() ?? 'agent') as WorkspaceAppId)
  const libraryOpen = () => currentSearch().app === 'library' || (!activeApp() && !awaitedAppId())
  // Every app draws through the App SDK (`packages/apps`): the shell gives each one a host and
  // mounts its regions. Kanban opens the Agent app's region in its board mode (`modeOf`), so the
  // region on screen is the open app's owner's. A `keepMounted` app (Agent, Virtual) stays mounted,
  // hidden, once it has shown; any other app's region mounts while it is open.
  const regionApp = createMemo(() => regionOwner(activeApp()))
  const sdkApp = createMemo(() => {
    const app = regionApp()
    return app && !app.definition.keepMounted && app.definition.main ? app : undefined
  })
  // The kept apps that may show: the owners of the apps in the rail (Agent while Kanban is on).
  const keptApps = createMemo<readonly AppDefinition[]>((previous) => {
    const next = [
      ...new Set(
        enabledWorkspaceApps(railPreferences()).flatMap((app) => {
          const owner = regionOwner(app)
          return owner?.definition.keepMounted ? [owner.definition] : []
        })
      ),
    ]
    return previous?.length === next.length && next.every((app, i) => app === previous[i])
      ? previous
      : next
  })
  // The app that offers the search palette over every view (Agent), while it is in the rail.
  const searchApp = () =>
    enabledWorkspaceApps(railPreferences()).find((app) => app.definition.panels?.includes('search'))
  provideAppCommands(() =>
    enabledWorkspaceApps(railPreferences()).map((app) => ({
      ...app.definition,
      origin: app.origin,
    }))
  )
  // Search asked for from another view: the search app's region mounts, hidden, to open its palette.
  const [searchOverView, setSearchOverView] = createSignal(false)
  const setAppEnabled = (id: WorkspaceAppId, enabled: boolean) => {
    persistRailPreferences(setWorkspaceAppEnabled(rail.latest(), id, enabled))
    markRailApp(id, enabled)
    // An installed app turned off stops offering its MCP server to agents (the shell stops its
    // sidecars); turned on, the next harness launch starts it again.
    if (findWorkspaceApp(id)?.origin === 'installed')
      void props.services.appPackages?.setEnabled(id, enabled).catch(() => undefined)
    // With the services its host gives it: an installed app gets none of the built-in ones here
    // either.
    const app = enabled ? undefined : findWorkspaceApp(id)
    if (app) void app.definition.onDisabled?.(appHostFor(app).services)
    // The shell stopped its sidecars: turned on again, the app starts fresh ones.
    if (app?.origin === 'installed') appHosts.delete(id)
  }
  const showInstalledApp = (id: string) => {
    appHosts.delete(id)
    persistRailPreferences(enableInstalledApp(railPreferences(), id))
    markRailApp(id, true)
    void props.services.appPackages?.setEnabled(id, true).catch(() => undefined)
  }
  // The App Library that asked for an install may be gone when it ends.
  createEffect(
    () => props.services.appPackages?.justInstalled?.() ?? [],
    (ids) => ids.forEach(showInstalledApp)
  )

  const appPackages = props.services.appPackages
  const hasInstalledApps = createMemo(
    () => Boolean(appPackages) && allWorkspaceApps().some((app) => app.origin === 'installed')
  )
  // Asks the shell again for each installed app's sidecar (installed-app-sidecars.ts).
  const installedSidecarRefresh = new Map<string, () => void>()
  const installedAppHostInput = (app: WorkspaceApp) => {
    const granted = (permission: string) =>
      appPackages?.grants(app.id)?.includes(permission) ?? false
    const { refresh, ...sidecars } = createInstalledAppSidecars({
      ...(appPackages
        ? {
            start: (project) => appPackages.startSidecar(app.id, project),
            restart: (project) => appPackages.restartSidecar(app.id, project),
          }
        : {}),
      project: () => installedAppProject()?.id,
    })
    installedSidecarRefresh.set(app.id, refresh)
    // Settings as data, like a built-in app's: the stored values are re-read through the app's
    // fields, so an update that drops or changes a field never sees a stale value.
    const { settings, setSetting } = createInstalledAppSettings({
      fields: app.definition.settings ?? [],
      ...(appPackages ? { store: appPackages.settings(app.id) } : {}),
      onFailure: () =>
        void notify('error', `${app.name}'s setting wasn't saved.`, {
          key: `app-setting-${app.id}`,
        }),
    })
    return {
      // Installed apps reach ADEA only through what they were granted: no Dev Runtime.
      services: {},
      settings,
      setSetting: (key: string, value: AppSettingValue) => void setSetting(key, value),
      ...(appPackages ? { storage: appPackages.storage(app.id) } : {}),
      granted,
      project: () => (granted('project-files') ? installedAppProject() : undefined),
      ...sidecars,
      ...(appPackages ? { secrets: appPackages.secrets(app.id) } : {}),
      assetUrl: (path: string) => appPackages?.assetUrl(app.id, path),
    }
  }
  const appHosts = new Map<string, AppHost>()
  // One host per app for the frame's life. Built-in apps get the shell's services; installed apps
  // only what they were granted. Home and the App Library are part of the frame: on screen while
  // their surface shows, and never turned off.
  const hostOf = (id: string, built: () => AppHost) => {
    const existing = appHosts.get(id)
    if (existing) return existing
    const host = built()
    appHosts.set(id, host)
    return host
  }
  const shellHostInput = {
    openExternal,
    openApp: (id: string) => changeApp(id as WorkspaceAppId),
    canOpenApp: (id: string) => resolveWorkspaceApp(railPreferences(), id)?.id === id,
    openSettings: (section?: string) =>
      openSettings((section ?? 'workspace-general') as SettingsSection),
    notify: (notice: AppNotice) =>
      void notify(
        notice.tone === 'default' || notice.tone === undefined ? 'info' : notice.tone,
        notice.title,
        notice.description ? { description: notice.description } : {}
      ),
    toolbarMount,
  }
  // An installed app's stylesheet is scoped to `[data-adea-app="<id>"]` (app-sdk
  // app-stylesheet.ts), so what it portals into the top bar goes into an element of its own there.
  const installedToolbarMounts = new Map<string, { mount: HTMLElement; scoped: HTMLElement }>()
  const installedToolbarMount = (id: string) => () => {
    const mount = toolbarMount()
    if (!mount) return undefined
    let entry = installedToolbarMounts.get(id)
    if (!entry || entry.mount !== mount || !entry.scoped.isConnected) {
      const scoped = document.createElement('div')
      scoped.className = 'contents'
      scoped.setAttribute('data-adea-app', id)
      mount.appendChild(scoped)
      entry = { mount, scoped }
      installedToolbarMounts.set(id, entry)
    }
    return entry.scoped
  }
  // The build each installed app's host was made for: a personal app that changed on disk loads
  // again, and the shell stopped the sidecars its old host knows.
  const installedHostBuilds = new Map<string, AppDefinition>()
  const appHostFor = (app: WorkspaceApp): AppHost => {
    if (app.origin === 'installed' && installedHostBuilds.get(app.id) !== app.definition) {
      installedHostBuilds.set(app.id, app.definition)
      appHosts.delete(app.id)
    }
    return hostOf(app.id, () =>
      createAppHost({
        app: { id: app.id, name: app.name },
        ...(app.origin === 'installed'
          ? installedAppHostInput(app)
          : { services: builtInServices }),
        ...shellHostInput,
        ...(app.origin === 'installed' ? { toolbarMount: installedToolbarMount(app.id) } : {}),
        openSettings: (section?: string) =>
          openSettings(
            (section ?? appSettingsPageKey(app.id) ?? 'workspace-general') as SettingsSection
          ),
        active: () => shownAppId() === app.id,
        mode: () => appMode(app.id),
        turnOff: () => {
          setAppEnabled(app.id, false)
          openAppLibrary(true)
        },
      })
    )
  }
  const systemAppHost = (app: AppDefinition): AppHost =>
    hostOf(app.id, () =>
      createAppHost({
        app: { id: app.id, name: app.name },
        services: builtInServices,
        ...shellHostInput,
        active: () => surface() === app.id,
      })
    )
  /** The host an app's contribution (a widget, a Settings page) runs under. */
  const hostForApp = (app: AppDefinition): AppHost | undefined => {
    if (app.system) return systemAppHost(app)
    const listed = findWorkspaceApp(app.id)
    return listed ? appHostFor(listed) : undefined
  }
  // A framed app's commands run in a hidden frame under the host its views get.
  onCleanup(
    provideFrameCommandHosts((id) => {
      const listed = findWorkspaceApp(id)
      return listed ? appHostFor(listed) : undefined
    })
  )
  const agentPaneApps = createMemo(() =>
    enabledWorkspaceApps(railPreferences()).filter(
      (app) => app.origin === 'installed' && app.definition.agentPane
    )
  )
  const renderInstalledAgentPanes = (target: AppAgentPaneProps) => (
    <For each={agentPaneApps()}>
      {(app) => (
        <Show when={app.definition.agentPane} keyed>
          {(load) => <AppAgentPane load={load} host={appHostFor(app)} target={target} />}
        </Show>
      )}
    </For>
  )
  // Home is a fixed rail destination, not a rail app: it lays over the Agent view's route.
  const homeOpen = () => currentSearch().app === 'home' && !libraryOpen()
  const surface = () => workspaceSurface({ home: homeOpen(), library: libraryOpen() })
  const view = (): WorkspaceView => activeApp()?.view ?? 'agent'
  const designerActive = () =>
    view() === 'virtual' && (roomDesignerEnabled() || characterDesignerEnabled())
  // The DEV-only ChatView visual fixture (#536 evidence lane), drawn over Agent view.
  const chatFixtureActive = () =>
    import.meta.env.DEV && view() === 'agent' && currentSearch().chatE2e === 'visual'
  // What the shell draws over the open app's region instead of it: the Virtual designers, or the
  // chat fixture.
  const regionCovered = () => designerActive() || chatFixtureActive()
  /** The app whose region is on screen; undefined while Home, the Library or a cover shows. */
  const shownAppId = () =>
    surface() === 'workspace' && !regionCovered() ? regionApp()?.id : undefined
  // The mode each app's region is in (Agent's `board`, for Kanban), kept while it is hidden.
  const appMode = createAppModes({
    showing: shownAppId,
    requested: () => activeApp()?.definition.modeOf,
  })
  // The open view's composed frame: which sidebars it has. The top bar draws a
  // toggle only for a region the layout includes, so a full-width page (the App
  // Library, Home, Kanban, Usage, the designers) shows neither toggle. A plain accessor,
  // not a memo: it reads the URL search, which is declared further down.
  // At a narrow width the toggle opens the navigation sheet: keep it while the
  // Agent shell reports its bootstrap fallback so it does not vanish between the
  // frame's own fallback and the mounted shell that arms the sheet.
  const narrowSidebar = createMediaQuery('(max-width: 48rem)')
  const frameLayout = () =>
    workspaceFrameLayout({
      app: activeApp(),
      libraryOpen: libraryOpen(),
      homeOpen: homeOpen(),
      designerActive: designerActive(),
      // The Agent shell's skeleton or error state mounts no sidebar yet. Only the
      // Agent view has that shell; another view keeps its own toggle while this
      // signal still holds the value from the last time Agent was mounted.
      sidebarUnavailable: view() === 'agent' && agentShellBootstrapFallback() && !narrowSidebar(),
      // Remote Dev brings its own utilities.
      utilitiesUnavailable: view() === 'dev' && Boolean(props.remoteDevActive?.()),
    })
  const contextualUtilitiesAvailable = () => frameLayout().utilities
  // Dev's utilities (history, files, …) sit beside Dev only; Agent and Virtual
  // view put the open conversation's Tasks there instead.
  const devUtilitiesVisible = () =>
    contextualUtilitiesAvailable() &&
    view() === 'dev' &&
    !devFocusMode() &&
    !utilityOwner
      .utilityPreferences()
      .some((item) => item.side === 'left' && item.visible && item.fullWidth)
  const sidebarApp = () => (sidebarOpen() ? regionApp() : undefined)
  // The open app's right utilities while they are open: Dev's shared utility host (unless a left
  // pane fills the frame), or Tasks beside Agent and Virtual.
  const utilitiesApp = () =>
    (
      view() === 'dev'
        ? devUtilitiesVisible() && utilityOwner.rightUtilityOpen()
        : contextualUtilitiesAvailable() && tasksOpen()
    )
      ? regionApp()
      : undefined
  createEffect(
    () => (contextualUtilitiesAvailable() && view() === 'dev' ? 'dev' : 'workspace'),
    (next) => {
      utilityOwner.setView(next)
    }
  )
  // Installed apps' file icon mappings (`files.icon`) go before ADEA's own in every file list.
  syncFileIconSlot()
  // An installed app that comes on screen asks for its sidecar again: one that failed or exited
  // starts again, so opening the app again is how a person retries it. Home shows their widgets.
  createEffect(
    () => (surface() === 'home' ? 'home' : shownAppId()),
    (shown) => {
      if (shown === 'home') for (const refresh of installedSidecarRefresh.values()) refresh()
      else if (shown) installedSidecarRefresh.get(shown)?.()
    }
  )
  // An app on screen is no longer new.
  createEffect(
    () => (surface() === 'workspace' ? activeAppId() : undefined),
    (shown) => {
      if (shown) markRailApp(shown, false)
    }
  )
  const [tasksOpen, setTasksOpen] = createSignal(readTasksOpen())
  // A window narrowed past the overlay width closes Tasks rather than covering
  // the conversation; widening it again restores the device's remembered choice.
  const overlayViewport = createMediaQuery(AGENT_TASKS_OVERLAY_QUERY)
  createEffect(
    overlayViewport,
    () => {
      setTasksOpen(readTasksOpen())
    },
    { defer: true }
  )
  const toggleTasks = () => {
    const next = !tasksOpen()
    setTasksOpen(next)
    writeTasksOpen(next)
  }
  // A message's Thread opens in the Tasks sidebar (its slot, `message-thread-host`), so opening
  // one opens Tasks when it is closed instead of adding a second column beside the chat.
  const messageThreadRoot = useWorkspaceState((state) => state.threadRootMessageId)
  createEffect(messageThreadRoot, (rootId) => {
    if (!rootId || tasksOpen()) return
    // Over the conversation (narrow windows) the thread keeps its own column instead.
    if (view() === 'dev' || !contextualUtilitiesAvailable() || overlayViewport()) return
    setTasksOpen(true)
  })
  const rightSidebarOpen = () => (view() === 'dev' ? utilityOwner.rightUtilityOpen() : tasksOpen())
  const toggleRightSidebar = () =>
    view() === 'dev' ? utilityOwner.toggleRightUtility() : toggleTasks()
  // The main machine's waiting session requests sit at the top of Tasks; a
  // closed Tasks counts them on its toggle so none waits unseen.
  const relayApprovals = useRelayApprovals(props.services.relayApprovals)
  const approvalRequests = createMemo(() => relayApprovals.approvals().map(relayApprovalRequest))
  // Requests about this machine itself (joining its keyring, or controlling it: Octy's access
  // among them) also open a dialog wherever the person is, since an Octy turn waits on them and
  // Tasks may be closed or on another tab.
  const machineRequests = createMemo(() =>
    approvalRequests().filter((request) => request.kind === 'machine' || request.kind === 'control')
  )
  const workspaceMachineRequests = (workspaceId: string | undefined) =>
    workspaceId
      ? relayApprovals
          .approvals()
          .filter((request) => request.kind === 'device' && request.workspaceId === workspaceId)
      : []
  const machineApprovalCount = (workspaceId: string) => workspaceMachineRequests(workspaceId).length
  const taskRequests = createMemo(() =>
    approvalRequests().filter((request) => request.kind !== 'machine')
  )
  const spendAlert = useSpendAlert(props.services.spendAlert)
  const memoryProposals = useCortanaMemoryProposals(() => props.services.cortanaMemoryProposals)
  // A browser reads the workspace's history only once the main machine approves it; while Tasks
  // is open it says so above every thread. The desktop holds its own keys and never asks.
  const relayAccessRead = createMemo(() => {
    const workspaceId = props.activeWorkspace?.id
    return props.platform === 'web' && tasksOpen() && workspaceId
      ? relaySessionAccess(props.client, workspaceId)
      : undefined
  })
  const relayAccess = useRelayAccess(relayAccessRead)
  // The workspace owner decides a lead's governed effects, wherever they show; the machine checks again.
  // A workspace this machine serves itself (no account) has one person, its owner: there is no
  // member list to ask Adea for, and the machine's own host checks every decision again.
  const servedByThisMachine = () => {
    const workspaceId = props.activeWorkspace?.id
    return !!workspaceId && props.client.hasLocalAgent(workspaceId)
  }
  const viewerOwnsWorkspace = useViewerOwnsWorkspace({
    client: props.client,
    workspaceId: () => props.activeWorkspace?.id,
    userId: () => props.accountPrincipalId?.(),
    servedHere: servedByThisMachine,
  })
  const waitingApprovals = () => (view() !== 'dev' && !tasksOpen() ? taskRequests().length : 0)
  const rightSidebarLabel = () =>
    view() === 'dev'
      ? rightSidebarOpen()
        ? 'Collapse utility sidebar'
        : 'Expand utility sidebar'
      : rightSidebarOpen()
        ? 'Collapse tasks'
        : waitingApprovals() > 0
          ? `Expand tasks, ${relayApprovalLabel(waitingApprovals())}`
          : 'Expand tasks'
  const orderedViews = createMemo(() => railWorkspaceApps(railPreferences()).map((app) => app.id))
  // Once the first view has drawn and the window is idle, fetch the code of the other enabled
  // views, so the first switch to each one draws without waiting on its chunk.
  const preloadEnabledViews = () => {
    for (const id of new Set(enabledWorkspaceApps(railPreferences()).map((app) => app.view)))
      preloadApp(id)
  }
  onSettled(() => {
    const idle = globalThis.requestIdleCallback
    if (idle) {
      const handle = idle(preloadEnabledViews, { timeout: 5_000 })
      return () => globalThis.cancelIdleCallback?.(handle)
    }
    const handle = setTimeout(preloadEnabledViews, 2_000)
    return () => clearTimeout(handle)
  })
  const scene = () => {
    const value = currentSearch().scene
    return currentWorkspace()?.scene ?? (value === 'work' ? 'work' : 'home')
  }
  const currentCharacter = () =>
    parseSimCharacterValue(currentSearch().character) ??
    savedSimCharacter(globalThis.window?.localStorage, props.activeWorkspace?.id) ??
    props.virtualProps.initialCharacter
  createEffect(
    () => {
      const query = currentSearch()
      return {
        room: query.roomDesigner !== undefined && query.roomDesigner !== '0',
        character: query.characterDesigner !== undefined && query.characterDesigner !== '0',
      }
    },
    ({ room, character }) => {
      setRoomDesignerEnabled(room)
      setCharacterDesignerEnabled(character)
    }
  )
  // Dev selection is presentation-only, whether the session shows as a
  // terminal or a chat; leaving Dev clears it.
  bindDesktopChatPresentation(() =>
    view() === 'dev' ? (devSelectedSessionId() ?? undefined) : undefined
  )
  // The ChatView visual fixture selector (#536 evidence lane). Only a DEV
  // build mounts the fixture; the param is inert in production.
  const chatVisualState = ():
    | 'approval-long'
    | 'calls'
    | 'results'
    | 'results-edge'
    | 'ansi'
    | 'history'
    | 'history-retry'
    | 'history-offline'
    | 'history-split'
    | 'stream-close'
    | 'retention-turn'
    | 'retention-stream'
    | 'attention'
    | 'cancelled'
    | 'code-stream'
    | 'conversation'
    | 'copy'
    | 'empty'
    | 'failed'
    | 'grounded'
    | 'grounded-hostile'
    | 'grounded-stopped'
    | 'grounded-stream'
    | 'hostile'
    | 'large'
    | 'reconnect'
    | 'rich'
    | 'streaming' => {
    // The selector names fixture states that only a DEV build can mount; production
    // keeps none of them.
    if (!import.meta.env.DEV) return 'conversation'
    const value = currentSearch().chatState
    return value === 'approval-long' ||
      value === 'calls' ||
      value === 'results' ||
      value === 'results-edge' ||
      value === 'ansi' ||
      value === 'history' ||
      value === 'history-retry' ||
      value === 'history-offline' ||
      value === 'history-split' ||
      value === 'stream-close' ||
      value === 'retention-turn' ||
      value === 'retention-stream' ||
      value === 'attention' ||
      value === 'cancelled' ||
      value === 'code-stream' ||
      value === 'copy' ||
      value === 'empty' ||
      value === 'failed' ||
      value === 'grounded' ||
      value === 'grounded-hostile' ||
      value === 'grounded-stopped' ||
      value === 'grounded-stream' ||
      value === 'hostile' ||
      value === 'large' ||
      value === 'reconnect' ||
      value === 'rich' ||
      value === 'streaming'
      ? value
      : 'conversation'
  }
  // The workspace search contract lives on the root route and the router's
  // custom codec preserves it verbatim, so a patch is written through one
  // typed seam instead of restating the generated search schema.
  // An updater, so a patch lands on the latest search: two writes in one tick (the scene and a
  // deep link's strip) would otherwise each restore the other's old value, without end.
  // The router keeps only the search keys its destination route validates; an
  // unserialised key such as `app` can therefore be missing from the updater's
  // previous value even while the address still carries it. Merge the address
  // too, and run the writes in order so two patches in one tick both land.
  let searchNavigation: Promise<unknown> = Promise.resolve()
  const applySearch = (patch: Partial<WorkspaceSearch>, replace = true) => {
    searchNavigation = searchNavigation
      .catch(() => undefined)
      .then(() =>
        navigate({
          search: {
            ...urlSearch(),
            ...(search() as WorkspaceSearch),
            // Agent Sim writes this one straight to the address, ahead of the router's value.
            character: urlSearch().character,
            ...patch,
          } as never,
          // Carry the hash through: a search update must not drop a deep link such
          // as `#settings/privacy-data` while the dialog it opened is mounting.
          hash: window.location.hash.replace(/^#/, ''),
          replace,
        })
      )
    return searchNavigation
  }
  const setViewParam = (nextView: WorkspaceView) => applySearch({ view: nextView })
  const setScene = (nextScene: 'home' | 'work') => applySearch({ scene: nextScene })

  // Dev deep links: the URL request flows into Dev View through one prop and
  // the resolved selection flows back through one callback, so a stale,
  // archived, or cross-project link converges on the recovered selection (Dev
  // View corrects it; the guarded patch below rewrites the URL) instead of
  // pinning an invalid selection. No effect mirrors the store into the URL or
  // the URL into the store: the router owns the deep-linkable fact, Dev View
  // owns the store's presentation record. Unknown query keys survive every
  // patch because `applySearch` spreads the current search.
  const devDeepLinkSelection = () => {
    const query = currentSearch()
    if (query.devProject === undefined && query.devSession === undefined) return undefined
    return { projectId: query.devProject, sessionId: query.devSession }
  }
  const applyDevSelection = (selection: { projectId: string; sessionId: string | null }) => {
    const patch: Partial<WorkspaceSearch> = {}
    // None (a first project that could not be added) always clears: the URL may still be on its way
    // to the project that is gone.
    if (!selection.projectId) patch.devProject = undefined
    else if (currentSearch().devProject !== selection.projectId)
      patch.devProject = selection.projectId
    if ((currentSearch().devSession ?? undefined) !== (selection.sessionId ?? undefined))
      patch.devSession = selection.sessionId ?? undefined
    if ('devProject' in patch || 'devSession' in patch) applySearch(patch)
  }

  // Deep-link params are router state the Agent surface consumes through
  // accessors — reactive, so notification links apply on SPA navigation too.
  // `onConsumeDeepLink` strips the params once the surface applies them so a
  // stale link can't re-select the destination on later channel changes.
  const deepLink = (): WorkspaceDeepLink => {
    const query = currentSearch()
    return {
      channel: query.channel,
      message: query.message,
      task: query.task,
      thread: query.thread,
      workspace: query.workspace,
    }
  }
  const consumeDeepLink = () => {
    // Functional updater: a completion that commits after a newer navigation
    // strips only the deep-link keys from that newer search. A value snapshot
    // would replace the search with the pre-switch state and drop
    // `app=kanban`, unmounting the board.
    void navigate({
      search: ((previous: WorkspaceSearch) => stripWorkspaceDeepLinkSearch(previous)) as never,
      hash: window.location.hash.replace(/^#/, ''),
      replace: true,
    })
  }
  // `?workspace=` switches the active workspace when the link scopes another
  // one — the surface's deep-link guard keeps channel/task params pending
  // until the switch lands and its lists reload.
  // Both switch paths (rail menu and `?workspace=` links) funnel through one
  // helper so the surface can show the in-flight affordance and an effect
  // re-run can't fire a second authorize for a switch already in progress.
  const [switchingWorkspaceId, setSwitchingWorkspaceId] = createSignal<string>()
  // The newest choice wins: a workspace picked while another is still opening replaces it.
  let switchRequest = 0
  const [legacyDirectoryIntent, setLegacyDirectoryIntent] = createSignal<LegacyDirectoryIntent>()
  const switchToWorkspace = (
    workspace: WorkspaceSummary,
    options: Readonly<{ fromDeepLink?: boolean; isCurrent?: () => boolean }> = {}
  ) => {
    if (!options.fromDeepLink) setLegacyDirectoryIntent(undefined)
    if (workspace.id === props.activeWorkspace?.id) return Promise.resolve(false)
    if (switchingWorkspaceId() === workspace.id) return Promise.resolve(false)
    const request = ++switchRequest
    // A choice made by hand ends a link that is still waiting for its conversation.
    if (!options.fromDeepLink && currentSearch().workspace)
      void applySearch(Object.fromEntries(WORKSPACE_DEEP_LINK_KEYS.map((key) => [key, undefined])))
    const authority = selectionAuthority()
    setSwitchingWorkspaceId(workspace.id)
    return Promise.resolve(props.onAuthorizeWorkspace?.(workspace.id))
      .then(() => {
        // The person may have walked away while the switch was authorised.
        if (
          request !== switchRequest ||
          !isCurrentSelectionAuthority(authority) ||
          (options.isCurrent && !options.isCurrent())
        )
          return false
        addBootstrapWorkspace(queryClient, workspace)
        props.onOpenWorkspace?.(workspace)
        clearSimCharacter(window)
        workspaceStore.getState().switchWorkspace(workspace.id)
        // The scene is a router fact: this navigation is the single write.
        void setScene(workspace.scene)
        return true
      })
      .catch(() => false)
      .finally(() =>
        setSwitchingWorkspaceId((current) => (current === workspace.id ? undefined : current))
      )
  }

  // The open workspace can leave the list while it is on screen: archived on another device, or
  // the person was removed from it. Nothing in it can be read or sent to any more, so the shell
  // moves to a workspace that is left. Only one that was listed counts: one just created or
  // restored opens before the list that names it arrives.
  let listedWorkspaceId: string | undefined
  createEffect(
    () => ({ id: props.activeWorkspace?.id, listed: settledData(workspaceList) }),
    ({ id, listed }) => {
      if (!id || !listed) return
      if (listed.some((workspace) => workspace.id === id)) {
        listedWorkspaceId = id
        return
      }
      const next = listed.find((workspace) => workspace.isPersonal) ?? listed[0]
      if (listedWorkspaceId === id && next) void switchToWorkspace(next)
    }
  )

  // One switch per `?workspace=` link (lib/workspace-deep-link): a failed link waits
  // for an explicit re-issue, and only the current link's own completion strips the
  // param. The active workspace only catches up when the summary lands, so without
  // this every settle would re-run the switch and its scene write.
  const deepLinks = createDeepLinkAttempts({
    consume: (workspaceId) => {
      if (currentSearch().workspace !== workspaceId) return
      // An updater for the same reason as `applySearch`: the switch's scene write shares the tick.
      void navigate({
        search: ((previous: WorkspaceSearch) => {
          if (previous.workspace !== workspaceId) return previous
          const rest = { ...previous }
          delete rest.workspace
          return rest
        }) as never,
        hash: window.location.hash.replace(/^#/, ''),
        replace: true,
      })
    },
    requested: () => currentSearch().workspace,
    // The already-active branch below keeps the param for the same reason: a scoped
    // destination is applied against the target workspace, so the param stays until
    // the surface consumes the whole link.
    retain: () => {
      const query = currentSearch()
      return Boolean(query.channel || query.task || query.thread || query.message)
    },
    switchTo: (workspaceId) => {
      const workspace = orderedWorkspaces().find(({ id }) => id === workspaceId)
      return workspace
        ? switchToWorkspace(workspace, { fromDeepLink: true })
        : Promise.resolve(false)
    },
  })
  // The persisted workspace selection restores on mount. Judging a link before
  // that would call it "already there" against the bootstrap fallback, drop the
  // param, and then lose to the restored selection of another workspace.
  const persistenceReady = useWorkspacePersistence()
  const persistenceStatus = useWorkspacePersistenceStatus()
  // A storage problem stays on screen until it clears: the toast is kept, not timed.
  createNoticeToast(
    () => {
      const problem = persistenceStatus().problem
      return problem ? workspacePersistenceProblemMessage(problem) : undefined
    },
    { key: 'workspace-persistence', tone: 'warning', persistent: true }
  )
  // A draft edited in two tabs keeps both copies. The note floats as a toast: a bar here sat
  // above the whole shell and pushed the app down and out of the window.
  const [draftCopiesOpen, setDraftCopiesOpen] = createSignal(false)
  createNoticeToast(
    () =>
      Object.keys(persistenceStatus().conflicts).length > 0
        ? 'Draft edited in several tabs. Newest is shown.'
        : undefined,
    {
      key: 'workspace-draft-conflicts',
      tone: 'info',
      persistent: true,
      action: () => (
        <Button type="button" variant="outline" size="sm" onClick={() => setDraftCopiesOpen(true)}>
          Older copies
        </Button>
      ),
    }
  )
  // A link to a workspace that is not in the list: the list is read once more before it is refused.
  let checkedLink: string | undefined
  const refuseUnknownLink = (requested: string) => {
    // This computer's Home may be standing in while a saved sign-in is restored behind it.
    if (props.deviceLocal === true || checkedLink === requested) return
    checkedLink = requested
    void workspaceList.refetch().then(({ data, isError }) => {
      if (isError || currentSearch().workspace !== requested) return
      if (data?.some(({ id }) => id === requested)) return
      notify('error', 'You can’t open that workspace', { key: 'workspace-link' })
      consumeDeepLink()
    })
  }
  createEffect(
    () => ({
      ready: persistenceReady(),
      query: currentSearch(),
      activeWorkspaceId: props.activeWorkspace?.id,
      workspaces: orderedWorkspaces(),
      switching: switchingWorkspaceId(),
    }),
    ({ ready, query, activeWorkspaceId, workspaces, switching }) => {
      if (!ready) return
      const requestedWorkspace = query.workspace
      if (!requestedWorkspace) {
        checkedLink = undefined
        deepLinks.release()
        return
      }
      if (requestedWorkspace === activeWorkspaceId) {
        deepLinks.arrive(requestedWorkspace)
        // Already there: drop the param unless channel/task deep links still
        // need it as a scoping guard for the surface.
        if (!query.channel && !query.task && !query.thread && !query.message) {
          // An updater, not a captured copy: the scene write lands in the same tick, and a copy of
          // the search taken before it would put the old scene back (and that write this param).
          void navigate({
            search: ((previous: WorkspaceSearch) => {
              const rest = { ...previous }
              delete rest.workspace
              return rest
            }) as never,
            hash: window.location.hash.replace(/^#/, ''),
            replace: true,
          })
        }
        return
      }
      const workspace = workspaces.find(({ id }) => id === requestedWorkspace)
      if (switching) return
      if (!workspace) {
        refuseUnknownLink(requestedWorkspace)
        return
      }
      deepLinks.start(workspace.id)
    }
  )

  // The top bar's title slot shows Workspace › Project › Leaf (ADR 0011) in
  // Dev, from its selected project and branch, and Workspace › Conversation in
  // Agent and Virtual, from the mounted sidebar. Every other surface keeps the
  // plain title.
  // Agent view stays mounted behind Virtual, so each app keeps its own crumbs: a shared slot
  // would be cleared by one view while the other shows. Dev names nothing here: its session tabs
  // take the slot (the switcher names the workspace).
  const [appBreadcrumbs, setAppBreadcrumbs] = createSignal<
    Readonly<Record<string, Accessor<readonly WorkspaceBreadcrumb[]> | undefined>>
  >({})
  const topBarBreadcrumbs = (): readonly WorkspaceBreadcrumb[] | undefined => {
    const workspace = props.activeWorkspace
    if (!workspace || !topBarNamesView({ surface: surface(), designer: designerActive() }))
      return undefined
    return appBreadcrumbs()[activeAppId()]?.()
  }

  // The workspace switcher in the top bar switches through the same helper the
  // `?workspace=` links use, so a click and a link authorize and reset context
  // identically. The sidebar only reports its breadcrumb path.
  const breadcrumbHostFor = (id: WorkspaceAppId): WorkspaceNavHost => {
    const { promptLinks } = props.services
    return {
      ...breadcrumbHost(
        () => appBreadcrumbs()[id],
        (crumbs) => setAppBreadcrumbs((previous) => ({ ...previous, [id]: crumbs }))
      ),
      // Links go where prompt links do: the cloud origin, never the desktop window's loopback one.
      ...(promptLinks ? { linkOrigin: () => new URL(promptLinks.webUrl('')).origin } : {}),
    }
  }

  const selectedChannelId = useWorkspaceState((state) => state.selectedChannelId)
  const newConversationOpen = useWorkspaceState((state) => state.newConversationOpen)
  const activeSurface = useWorkspaceState((state) => state.activeSurface)
  // Tasks follows the conversation Agent view shows: none while a new one is open.
  const tasksChannelId = () =>
    tasksConversationId({
      surface: activeSurface(),
      newConversation: newConversationOpen(),
      selectedChannelId: selectedChannelId(),
    })

  // The Dev sidebar renders the same projects from the same cloud queries,
  // joined with the desktop runtime's local bindings (ADR 0011).
  // The profile's name follows a rename in Settings at once; the label is from the last start.
  const accountName = () =>
    (props.account.authenticated && accountProfileName()) || props.account.label
  // The signed-in label is the owner of a new workspace. Guests and unknown identities
  // get no owner, so the creation draft keeps its generic wording.
  const creationOwner = () =>
    props.account.authenticated ? { ownerLabel: accountName() } : undefined
  const projectShare = createProjectShare()
  const devNavHost = createDevWorkspaceNavHost({
    client: props.client,
    activeWorkspace: () => props.activeWorkspace,
    workspaces: () => orderedWorkspaces(),
    active: () => view() === 'dev' || hasInstalledApps(),
    onShareProject: projectShare.open,
  })
  // Installed apps get Dev's project (its first repository's root bookmark and folder) when they
  // hold project-files; read only while an installed app is registered.
  const installedAppProject = createInstalledAppProject({
    ready: () => hasInstalledApps() && Boolean(utilityRuntime.preferenceScope?.()),
    open: () => currentSearch().devProject ?? selectedDevProjectId(),
    listed: () => devNavHost.projects,
    read: async (id) => appPackages?.project(id),
  })
  // Settings › Archived sessions names each project group from the same list.
  const devProjectNames = createMemo(
    () => new Map((devNavHost.projects ?? []).map((project) => [project.id, project.name]))
  )

  // The active workspace's accent themes the whole app while it is active
  // (ADR 0011): it overrides the appearance accent, and a workspace without
  // one (null) keeps the appearance accent. It is painted on <body>, below
  // the document element the appearance provider writes, so portalled menus
  // and dialogs follow it and clearing it hands the roles straight back.
  const theme = useOptionalTheme()
  createEffect(
    // The roles are read here so a theme change repaints them.
    () => workspaceAccentRoles(currentWorkspace()?.accent ?? null, theme),
    (roles) => {
      if (typeof document === 'undefined') return
      paintAccentRoles(document.body, roles)
    }
  )
  onCleanup(() => {
    if (typeof document !== 'undefined') paintWorkspaceAccent(document.body, null, undefined)
  })

  // Settings is the framework's shared dialog, controlled from here: the account
  // menu, the settings chord and `#settings/<section>` links ask it to open, and
  // the top bar and Agent view's search open it through the same state.
  let stopFrameRelease: (() => void) | undefined
  let pendingFrameRelease: (() => () => void) | undefined
  const [hashSettingsOpen, setHashSettingsOpen] = createSignal(false)
  const [settingsSection, setSettingsSection] = createSignal<string>('account')
  let awaitedSection: string | undefined
  // A link from before Providers and Connections moved to Machines opens the page that replaced it.
  // The first link is rewritten before the dialog reads it; a later one is re-assigned, so the
  // dialog reads the new link on the hashchange that follows.
  if (typeof window !== 'undefined') {
    const current = currentSettingsHash(window.location.hash)
    if (current !== window.location.hash) window.history.replaceState(null, '', current)
  }
  onSettled(() => {
    // oxlint-disable-next-line unicorn/consistent-function-scoping
    const rewriteRetired = () => {
      const current = currentSettingsHash(window.location.hash)
      if (current !== window.location.hash) window.location.hash = current
    }
    window.addEventListener('hashchange', rewriteRetired)
    return () => window.removeEventListener('hashchange', rewriteRetired)
  })
  const settingsOpen = () => globalPanel() === 'settings' || hashSettingsOpen()
  const closeSettings = () => {
    awaitedSection = undefined
    setHashSettingsOpen(false)
    workspaceStore.getState().setGlobalPanel(null)
    if (isSettingsLink(window.location.hash))
      window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`)
  }
  // The frame leaves the accessibility tree while Settings is open. Kobalte's
  // deferred aria-hidden write can land after the dialog closes (notably when
  // the workspace behind it changes, as after an archive) and stick, so the
  // frame's state from before the open is restored after the close.
  createEffect(settingsOpen, (isOpen, wasOpen) => {
    if (typeof document === 'undefined') return
    if (isOpen && !wasOpen) {
      const frame = document.querySelector<HTMLElement>('.workspace-frame')
      const captured = captureDialogBackgroundState(frame, document.body)
      const release = () =>
        releaseFrameBackgroundAfterModal({
          frame,
          captured,
          root: document,
          observe: (target, onMutation) => {
            const observer = new MutationObserver(onMutation)
            observer.observe(target as HTMLElement, {
              attributes: true,
              attributeFilter: ['aria-hidden', 'inert'],
            })
            return () => observer.disconnect()
          },
        })
      stopFrameRelease = undefined
      pendingFrameRelease = release
    } else if (!isOpen && wasOpen) {
      stopFrameRelease?.()
      stopFrameRelease = pendingFrameRelease?.()
      pendingFrameRelease = undefined
    }
  })
  onCleanup(() => stopFrameRelease?.())
  const [creatingWorkspace, setCreatingWorkspace] = createSignal(false)
  const createWorkspace = useCreateWorkspaceMutation(props.client)
  const reorderWorkspaces = useReorderWorkspacesMutation(props.client)
  // Opens the workspace a restore created; retired whenever Settings closes.
  const restoredWorkspaceOpener = createRestoredWorkspaceOpener<WorkspaceSummary>({
    loaded: () => orderedWorkspaces(),
    refetch: async () => (await workspaceList.refetch()).data,
    switchTo: (workspace, isCurrent) => switchToWorkspace(workspace, { isCurrent }),
    // Authorising the switch selected the restored workspace's device scope; a dropped switch
    // leaves the person where they are, so select the workspace they are on again.
    onRetired: () => {
      const current = props.activeWorkspace?.id
      return current ? props.onAuthorizeWorkspace?.(current) : undefined
    },
    onOpened: closeSettings,
  })
  createEffect(settingsOpen, (isOpen, wasOpen) => {
    if (isOpen) return
    restoredWorkspaceOpener.cancel()
    // The next ordinary open starts on This computer; a shortcut picks its machine as it opens.
    if (wasOpen)
      void import('@adea-ai/dev-view/machine-settings-target').then(
        ({ selectMachineSettingsTarget }) => selectMachineSettingsTarget(LOCAL_FOLDER_HOST_ID),
        () => undefined
      )
  })

  createEffect(
    () => ({
      activeWorkspace: props.activeWorkspace,
      activeScene: scene(),
      selected: selectedWorkspaceId(),
      currentScene: (search() as WorkspaceSearch).scene,
    }),
    ({ activeWorkspace, activeScene, selected, currentScene }) => {
      if (!activeWorkspace) return
      // Reconcile the store with the server-authoritative active workspace. The
      // summary lands asynchronously, so this is a fill-in, not a user switch:
      // `switchWorkspace` resets per-workspace context (the selection, panels, the Dev
      // selection) and would wipe a deep-linked Dev selection seeded and
      // recovered before the summary arrived. User-initiated switches (rail
      // menu, `?workspace=`) go through `switchToWorkspace`, which performs the
      // full reset deliberately.
      if (selected !== activeWorkspace.id)
        workspaceStore.getState().switchWorkspace(activeWorkspace.id, {
          // A summary arrival that lands after a Dev deep link seeded (and
          // Dev View recovered) the selection must reconcile the workspace
          // without wiping that freshly recovered selection.
          preserveDevSelection: true,
        })
      // The scene is a router fact. The workspace summary is the fact's
      // authority; the URL below is its single mirror, and this one navigation
      // (not a store write plus a param write) is what keeps it there.
      if (currentScene !== activeScene) void setScene(activeScene)
    }
  )

  // While Settings is open the address names its section on the canonical
  // `#settings/<section>` link (a retired link is rewritten). Re-writing an
  // already-current hash makes the router re-resolve the route, so only a
  // changed link is written, and the same link never twice in a row: a write that does not take
  // (a host that drops history calls) must not re-run the router into the same write forever.
  let writtenSettingsHash: string | undefined
  createEffect(
    () => (settingsOpen() ? settingsSectionHash(settingsSection()) : undefined),
    (canonical) => {
      if (canonical === undefined) {
        writtenSettingsHash = undefined
        return
      }
      const current = window.location.hash === canonical
      if (writtenSettingsHash === canonical && !current) return
      writtenSettingsHash = canonical
      if (!current) window.history.replaceState(null, '', canonical)
    }
  )
  // Leaving the settings link (history back) closes the dialog.
  onSettled(() => {
    // oxlint-disable-next-line unicorn/consistent-function-scoping
    const closeOnLinkExit = () => {
      if (!isSettingsLink(window.location.hash) && settingsOpen()) closeSettings()
    }
    window.addEventListener('hashchange', closeOnLinkExit)
    return () => window.removeEventListener('hashchange', closeOnLinkExit)
  })

  const changeApp = (id: WorkspaceAppId, replace = false) => {
    const destination = resolveWorkspaceApp(railPreferences(), id)
    if (!destination || destination.id !== id) return
    setLibrarySearchRequestHandled(librarySearchRequest())
    workspaceStore.getState().setGlobalPanel(null)
    if (
      requestedAppId() === id &&
      currentSearch().app !== 'library' &&
      currentSearch().app !== 'home' &&
      !designerActive()
    )
      return
    setRoomDesignerEnabled(false)
    setCharacterDesignerEnabled(false)
    void navigate({
      search: {
        // A pending deep link must not ride into another app's search and be
        // re-applied by the shell (which would switch the surface back and
        // drop `app=kanban`). Deep links are consumed once by their surface.
        ...stripWorkspaceDeepLinkSearch(currentSearch()),
        view: destination.view,
        roomDesigner: undefined,
        characterDesigner: undefined,
        // An app that is not one of the surfaces (Kanban, Usage...) rides in `app`.
        app: id === destination.view ? undefined : id,
      } as never,
      hash: '',
      replace,
    })
  }
  // Focus a runtime session in Dev (the resources sheet's "Go to session").
  // One navigation carries the app switch and the Dev deep-link params, so
  // the request wins over whatever selection the URL held; Dev View resolves
  // it and reports back through `applyDevSelection` like any deep link.
  const openDevSession = (target: {
    runtimeSessionId: string
    projectId?: string
    terminalId?: string
    agent?: true
    chat?: true
  }) => {
    const navigation = devSessionNavigation({
      preferences: railPreferences(),
      requestedAppId: requestedAppId(),
      covered: surface() !== 'workspace' || designerActive(),
    })
    if (navigation === 'open-library') {
      openAppLibrary()
      return
    }
    workspaceStore.getState().setGlobalPanel(null)
    // The Dev view shows the session as a tab click does and focuses the pane that waits.
    void import('@adea-ai/dev-view/home-sources').then(
      ({ requestDevSessionOpen }) =>
        requestDevSessionOpen({
          runtimeSessionId: target.runtimeSessionId,
          ...(target.projectId !== undefined ? { projectId: target.projectId } : {}),
          ...(target.terminalId !== undefined ? { terminalId: target.terminalId } : {}),
          ...(target.agent ? { agent: true as const } : {}),
          ...(target.chat ? { chat: true as const } : {}),
        }),
      notifyLoadFailed
    )
    // Already in the Dev view: no navigation, so nothing but the session on show changes.
    if (navigation === 'stay') return
    setRoomDesignerEnabled(false)
    setCharacterDesignerEnabled(false)
    void navigate({
      search: {
        ...currentSearch(),
        view: 'dev',
        roomDesigner: undefined,
        characterDesigner: undefined,
        app: undefined,
        ...(target.projectId !== undefined ? { devProject: target.projectId } : {}),
        devSession: target.runtimeSessionId,
      } as never,
      hash: '',
    })
  }
  // A prompt link (adea#398) opened in this window: the review shows it as a draft, never sends it.
  const [promptLink, setPromptLink] = createSignal<PromptLinkResult>()
  onSettled(() => watchPromptLinks(window, (result) => setPromptLink(() => result)))
  const usePromptLinkDraft = (text: string) => {
    void import('@adea-ai/workspace-ui/prompt-link-review').then(({ openNewConversationDraft }) => {
      changeApp('agent')
      openNewConversationDraft(text)
    }, notifyLoadFailed)
  }
  // What built-in apps get from their host (`@adea-ai/apps/services`): the Dev Runtime, and the
  // shell wiring the Dev app's workspace and utilities share with the frame. Getters for what the
  // shell changes, so the app's view tracks it.
  const builtInServices: Partial<AppServices> = {
    devRuntime: utilityRuntime,
    devWorkspace: {
      get fixture() {
        return import.meta.env.DEV && Reflect.get(currentSearch(), 'devE2e') === 'preserved'
      },
      entry: {
        get sidebarActionMount() {
          return sidebarActionMount()
        },
        sidebarOpener,
        utilityOwner,
        utilityHostOwnedByShell: true,
        deepLinkSelection: devDeepLinkSelection,
        onSelectionChange: applyDevSelection,
        workspaceNav: devNavHost,
        pickFolder,
        get terminalAgentTools() {
          return terminalAgentTools()
        },
        openInEditor,
        openInTerminal,
        openInNewWindow,
        externalOpen,
        openExternalUrl: openExternal,
        get renderSessionChat() {
          return props.devSessionChat?.renderSessionChat
        },
        renderAgentPane: (target) => (
          <div class="dev-agent-pane__contributions">{renderInstalledAgentPanes(target)}</div>
        ),
        get launchHarnessTerminal() {
          return props.devSessionChat?.launchHarnessTerminal
        },
        get prepareHarnessTerminal() {
          return props.devSessionChat?.prepareHarnessTerminal
        },
        get renderFirstRun() {
          return props.devSessionChat?.renderFirstRun
        },
        get renderOnboarding() {
          return props.devSessionChat?.renderOnboarding
        },
        get onProjectsListed() {
          return props.devSessionChat?.onProjectsListed
        },
      },
      utilities: {
        owner: utilityOwner,
        restoreFocusRef: utilityOpener,
        onOpenSession: openDevSession,
      },
    },
    // Declared below, beside the handlers they use.
    get agentWorkspace() {
      return agentWorkspace
    },
    get agentTasks() {
      return agentTasks
    },
    get virtualWorkspace() {
      return virtualWorkspace
    },
    home: {
      get data() {
        return homeLiveData()
      },
      get pending() {
        return homePending()
      },
      get userName() {
        return props.account.authenticated ? homeFirstName(accountName()) : undefined
      },
      get storageScope() {
        return props.activeWorkspace?.id
      },
      answer: (approvalId, choiceId) => answerHome(approvalId, choiceId),
      openApproval: (id) => {
        const request = homeRequests().find((each) => requestNeed(each).id === id)
        if (request?.from) void openRoamChat(request.from)
        else if (request) changeView('agent')
        else openHomeTarget(homeApprovalOpen(id, homeDev(), homeLead(), homeMemory()))
      },
      openRow: (widget, id) => {
        const run = homeRuns().find((each) => sessionRun(each).id === id)
        if (run) void openRoamChat({ session: run.id })
        else openHomeTarget(homeRowOpen(widget, id, homeDev()))
      },
      open: (destination) => {
        if (destination === 'providers') {
          openSettings('machine-providers')
          return
        }
        const id =
          destination === 'inbox' ? 'agent' : destination === 'sessions' ? 'dev' : destination
        // An app that is not in the rail cannot open: offer it in the App Library.
        if (resolveWorkspaceApp(railPreferences(), id)?.id === id) changeApp(id)
        else openAppLibrary()
      },
      get setup() {
        const workspaceId = props.activeWorkspace?.id
        if (!workspaceId || !props.services.roam) return undefined
        return () => (
          <RoamHomeSetup
            roam={
              props.services.roam as unknown as
                | RoamConnection<RoamSetupOps & RoamSpendOps>
                | undefined
            }
            workspaceId={workspaceId}
            host={props.services.roamHost}
            onConnectProvider={() => openSettings('machine-providers')}
            onShowAgent={() => changeApp('agent')}
          />
        )
      },
      hostFor: (appId) => {
        const app = findApp(appId)
        return app ? hostForApp(app) : undefined
      },
    },
    settings: {
      renderPage: (page) => settingsSectionPanel(page as SettingsSection),
    },
    appLibrary: {
      get focusSearchRequest() {
        return librarySearchRequest()
      },
      get focusSearchRequestHandled() {
        return librarySearchRequestHandled()
      },
      onFocusSearchRequestHandled: (request) =>
        setLibrarySearchRequestHandled((handled) => Math.max(handled, request)),
      get preferences() {
        return railPreferences()
      },
      get search() {
        return librarySearch()
      },
      onSearchChange: (value) => setLibrarySearch(value),
      get enabledOnly() {
        return libraryEnabledOnly()
      },
      onEnabledOnlyChange: (value) => setLibraryEnabledOnly(value),
      onReorder: (id, targetId, position) => {
        const previous = rail.latest()
        const next = reorderWorkspaceAppsRelativeTo(previous, id, targetId, position)
        if (next !== previous) persistRailPreferences(next)
        return appLibraryMoveAnnouncementFor(id, previous, next)
      },
      onSetEnabled: (id, enabled) => setAppEnabled(id, enabled),
      onReset: () => {
        // Turned off like any other, so an installed app's background process and tools stop too.
        for (const id of appsTurnedOffByReset(railPreferences())) setAppEnabled(id, false)
        persistRailPreferences(defaultRailPreferences)
      },
      get cortanaAddOn() {
        return props.services.cortanaAddOn
      },
      get appPackages() {
        return props.services.appPackages
      },
      onAppInstalled: showInstalledApp,
      onAppUpdated: (id) => void appHosts.delete(id),
      onAppUninstalled: (id) => {
        appHosts.delete(id)
        persistRailPreferences(setWorkspaceAppEnabled(rail.latest(), id, false))
      },
    },
  }
  // A Project picked in search opens in Dev: the Project's own deep link, with no session named so
  // Dev View picks the Project's session. False when Dev is not in the rail.
  const openDevProject = (projectId: string): boolean => {
    const destination = resolveWorkspaceApp(railPreferences(), 'dev')
    if (destination?.id !== 'dev') return false
    workspaceStore.getState().setGlobalPanel(null)
    setRoomDesignerEnabled(false)
    setCharacterDesignerEnabled(false)
    void navigate({
      search: {
        ...currentSearch(),
        view: destination.view,
        roomDesigner: undefined,
        characterDesigner: undefined,
        app: undefined,
        devProject: projectId,
        devSession: undefined,
      } as never,
      hash: '',
    })
    return true
  }
  // Tasks opens a lead's or child's session: the host's Octy session view when it has one,
  // otherwise (or if that read fails) the usual Dev deep link.
  const openTaskSession = (runtimeSessionId: string) => {
    void openAgentSessionWithFallback({
      authority: selectionAuthority(),
      isCurrentAuthority: isCurrentSelectionAuthority,
      runtimeSessionId,
      openAgentSession: props.openAgentSession,
      openDevSession,
    })
  }
  // Always allow on the lead's approvals (#448): a rule for the Octy lead, kept by this
  // machine's Pi host. Absent where no host keeps rules; approvals then offer Allow once.
  const leadAlwaysAllow = () => {
    const rules = props.services.standingRules
    const workspaceId = props.activeWorkspace?.id
    if (!rules || !workspaceId) return undefined
    return (proposal: OctyRuleDraft, approvalId: string) =>
      rules.grant(
        { workspaceId, profileId: DEVICE_LEAD_PROFILE_PIN.profileId },
        {
          tool: proposal.tool,
          action: proposal.action,
          scope: proposal.scope,
          label: proposal.label,
        },
        approvalId
      )
  }
  // The Agent app's frame wiring (`@adea-ai/apps/services`), for Agent and Kanban, its board mode.
  const agentWorkspace: AppServices['agentWorkspace'] = {
    entry: {
      restoreFocusRef: sidebarOpener,
      reviewMachineApprovals: (workspaceId) => {
        if (workspaceId !== props.activeWorkspace?.id) return undefined
        const count = machineApprovalCount(workspaceId)
        return count > 0 ? { count, open: () => openSettings('machines') } : undefined
      },
      deepLink,
      onConsumeDeepLink: consumeDeepLink,
      onConversationShown: reportConversationShown,
      onOpenProject: (projectId) => openDevProject(projectId),
      onOpenSettingsSection: (section) => {
        // Terminal, Code and Appearance live in the Appearance panel: search opens it on that tab.
        const tab = appearancePanelTabForSection(section)
        if (tab) openAppearancePanel(tab)
        return tab !== undefined
      },
      onBootstrapFallbackChange: setAgentShellBootstrapFallback,
      onViewChange: (nextView) => changeView(nextView),
      roamRoute: {
        view: () => currentSearch().roam,
        setView: (roam, { replace }) => void applySearch({ roam }, replace),
      },
      get leadApprovals() {
        return {
          canDecide: viewerOwnsWorkspace(),
          alwaysAllow: leadAlwaysAllow(),
          openSession: agentTasks.onOpenSession,
        }
      },
      get services() {
        return { ...props.services, client: props.client }
      },
      workspaceHost: breadcrumbHostFor('agent'),
    },
  }
  // The agent of the conversation Tasks follows; its Automations and Results show only its own.
  const tasksAgents = useAgentListQuery(props.client, () => props.activeWorkspace?.id)
  // Tasks, the right utilities of Agent and Virtual: the workspace's tasks, each one's steps, and
  // its lead and child jobs. Task records are read only while the sidebar is open.
  const tasksSource = useAgentTasksSource(
    props.client,
    () => props.activeWorkspace?.id,
    () => tasksOpen(),
    () => props.activeWorkspace?.tasksReadOnly
  )
  // Through the link, so Agent view leaves its Agents or Synced page and shows the conversation.
  const openConversation = (channelId: string) =>
    void navigate({
      search: {
        ...stripWorkspaceDeepLinkSearch(currentSearch()),
        view: 'agent',
        app: undefined,
        channel: channelId,
      } as never,
      hash: '',
      // Already there: the back button has no page to return to.
      replace: surface() === 'workspace' && activeAppId() === 'agent',
    })
  const [tasksFullSize, setTasksFullSize] = createSignal(false)
  const agentTasks: AppServices['agentTasks'] = {
    onFullSizeChange: setTasksFullSize,
    get client() {
      return props.client
    },
    get workspaceId() {
      return props.activeWorkspace?.id
    },
    get channelId() {
      return tasksChannelId()
    },
    tasks: tasksSource,
    get voice() {
      return props.services.voice
    },
    onOpenConversation: openConversation,
    get spendAlert() {
      return props.services.spendAlert
        ? { notice: spendAlert.notice(), onDismiss: spendAlert.dismiss }
        : undefined
    },
    get approvals() {
      return props.services.relayApprovals
        ? {
            requests: taskRequests(),
            onApprove: relayApprovals.approve,
            onDeny: relayApprovals.deny,
          }
        : undefined
    },
    get memoryProposals() {
      return props.services.cortanaMemoryProposals
        ? {
            proposals: memoryProposals.proposals(),
            onDecide: memoryProposals.decide,
            onReconcile: memoryProposals.reconcile,
          }
        : undefined
    },
    get isOwner() {
      return viewerOwnsWorkspace()
    },
    get alwaysAllow() {
      return leadAlwaysAllow()
    },
    get access() {
      return { state: relayAccess(), onReview: () => openSettings('machines') }
    },
    // Agent view's Automations tab: the shown agent's automations on this computer (desktop only).
    get automations() {
      return tasksAutomations()
    },
    // The tasks Octy suggested (adea#446), in its own conversation, above the task groups.
    // Accepting one adds a task outside any project, so only someone who may do that sees them.
    get suggestions() {
      return taskSuggestions()
    },
    // Agent view's Results tab: what the shown agent's Tasks and conversation produced.
    get results() {
      return tasksResults()
    },
    renderAgentPane: (runtimeSessionId) => (
      <Show when={agentPaneApps().length > 0 && props.services.devRuntime} keyed>
        {(runtime) => (
          <AppAgentPaneForSession
            runtime={runtime}
            runtimeSessionId={runtimeSessionId}
            render={renderInstalledAgentPanes}
          />
        )}
      </Show>
    ),
    get onOpenSession() {
      return resolveWorkspaceApp(railPreferences(), 'dev')?.id === 'dev'
        ? (runtimeSessionId: string) => openTaskSession(runtimeSessionId)
        : undefined
    },
    onClose: () => {
      toggleTasks()
      utilityOpener()?.focus()
    },
  }
  const changeView = (nextView: WorkspaceView) => {
    const navigation = appLibraryNavigationForRequestedView({
      preferences: railPreferences(),
      requestedAppId: nextView,
    })
    if (navigation.kind === 'open-library') openAppLibrary(navigation.replace)
    else changeApp(nextView)
  }
  const openHome = (replace = false) => {
    workspaceStore.getState().setGlobalPanel(null)
    if (currentSearch().app === 'home') return
    setRoomDesignerEnabled(false)
    setCharacterDesignerEnabled(false)
    void navigate({
      search: {
        ...stripWorkspaceDeepLinkSearch(currentSearch()),
        app: 'home',
        roomDesigner: undefined,
        characterDesigner: undefined,
      } as never,
      hash: '',
      replace,
    })
  }
  // "Open ADEA on Home": a launch without a requested surface lands on Home.
  onSettled(() => {
    const requested = currentSearch()
    if (requested.app || requested.view || typeof window === 'undefined') return
    // A link to a conversation or a task asks for it, though it names no view; Home would drop it.
    if (requested.channel || requested.task) return
    if (homeOpensOnLaunch(() => window.localStorage)) openHome(true)
  })

  // Home's live sources. The Dev snapshot (sessions, pull requests, ccusage) is
  // read while Home is open and every 30 s after; approvals, memories and tasks
  // come from the stores the Agent view already keeps current. The task and
  // channel reads run only while Home is open and go through `settledData`, so
  // a pending, refetching or failed read never suspends the shell around Home.
  //
  // Needs you is also the top bar's notifications, so its sources (lead approvals and the
  // sessions waiting on the person) are read while Home is closed too: the shell's sessions every
  // 30 s while Home or the notifications sheet is open and every 60 s otherwise, or when Dev view's
  // own waits change (without the pull requests), the hosted lead approvals every 60 s, and neither
  // while the window is unattended.
  const homeWorkspaceId = () => (homeOpen() ? props.activeWorkspace?.id : undefined)
  const homeTasks = useTaskListQuery(props.client, homeWorkspaceId)
  const homeChannels = useChannelListQuery(props.client, () => props.activeWorkspace?.id)
  // Selection and list reads for the Tasks tabs and draft-conflict names: one index per list
  // identity, then a stable memo per derived value instead of a scan on every getter read.
  const workspaceNavigationIndex = createMemo(() =>
    createWorkspaceNavigationIndex(settledData(homeChannels) ?? [], settledData(tasksAgents) ?? [])
  )
  const tasksAgent = createMemo(
    () => workspaceNavigationIndex().agentForChannel(props.activeWorkspace?.id, tasksChannelId()),
    {
      equals: (left, right) =>
        left?.id === right?.id &&
        left?.name === right?.name &&
        left?.ownsHostAutomations === right?.ownsHostAutomations,
    }
  )
  const taskSuggestions = createMemo(
    () => {
      const found = workspaceNavigationIndex().taskSuggestions(
        props.activeWorkspace?.id,
        props.activeWorkspace?.tasksReadOnly
      )
      return found
        ? { client: props.client, agent: found.agent, channelId: found.channelId }
        : undefined
    },
    {
      equals: (left, right) =>
        left?.client === right?.client &&
        left?.channelId === right?.channelId &&
        left?.agent.id === right?.agent.id &&
        left?.agent.name === right?.agent.name,
    }
  )
  const tasksAutomations = createMemo(() => {
    const service = props.services.automations
    return service ? { service, agent: tasksAgent() } : undefined
  })
  const tasksResults = createMemo(() => {
    const agent = tasksAgent()
    return {
      port: props.client,
      agent: agent && { id: agent.id, name: agent.name },
      onOpenTask: (task: string) => void applySearch({ task }),
      onOpenConversation: openConversation,
    }
  })
  /** The conversation an older draft belongs to, by the name Agent view gives it. */
  const draftConversationName = (channelId: string) =>
    workspaceNavigationIndex().conversationName(channelId)
  const [homeLeadRead, setHomeLeadRead] = createSignal<HomeLeadRead>()
  const homeLeadHeld: HomeLeadHeld = new Map()
  const homeLead = () => leadWaitsIn(homeLeadRead(), props.activeWorkspace?.id)
  /** The workspace whose lead approvals the last read could not get. */
  const [homeLeadFailedIn, setHomeLeadFailedIn] = createSignal<string>()
  const homeLeadFailed = () =>
    (viewerOwnsWorkspace() || viewerOwnsWorkspace.unread()) &&
    leadUnread(
      homeLeadRead(),
      // Without its conversations or its members a workspace's approvals are never asked for.
      homeChannels.isError || viewerOwnsWorkspace.unread()
        ? props.activeWorkspace?.id
        : homeLeadFailedIn(),
      props.activeWorkspace?.id
    )
  const [notificationsOpen, setNotificationsOpen] = createSignal(false)
  const openRoamChat = async (target: { session: string; conversation?: string }) => {
    const workspaceId = props.activeWorkspace?.id
    if (!workspaceId) return
    const host = await import('@adea-ai/workspace-ui/roam/session-host').catch(notifyLoadFailed)
    if (!host) return
    host.openRoamSession(workspaceId, {
      session: target.session,
      conversation: target.conversation,
    })
    changeView('agent')
  }
  const homeRequests = createRoamRequests(() =>
    homeOpen()
      ? (props.services.roam as unknown as RoamConnection<RoamInboxOps> | undefined)
      : undefined
  )
  const homeRuns = createRoamRuns(() =>
    homeOpen()
      ? (props.services.roam as unknown as RoamConnection<RoamSessionOps> | undefined)
      : undefined
  )
  const needsYouOpenedAt = createOpenedAt(homeOpen, notificationsOpen)
  // A memo, so an equal signature stops here: an effect over the reads themselves runs again each
  // time either list is refetched.
  const homeLeadWatch = createMemo(() => {
    if (!props.activeWorkspace?.id) return undefined
    const channels = settledData(homeChannels)
    // A signature, not the list's identity: every message event refetches the list, and an
    // unchanged list must not read the waiting turns again.
    return [
      props.activeWorkspace.id,
      viewerOwnsWorkspace(),
      needsYouOpenedAt(),
      leadDecisions(),
      channels ? channels.map(leadApprovalChannelSignature).join('\n') : 'unread',
    ].join('\u0001')
  })
  // What the person's Agents proposed to remember about them (adea#440), from the Agents that keep
  // memory: read with the conversations, and every five minutes.
  const [homeMemory, setHomeMemory] = createSignal<readonly HomeAgentMemoryProposal[]>([])
  const homeMemoryWatch = createMemo(() => {
    const workspaceId = props.activeWorkspace?.id
    if (!workspaceId) return undefined
    const agents = (settledData(tasksAgents) ?? []).filter(
      (agent) => agent.keepsMemory && agent.workspaceId === workspaceId
    )
    const channels = settledData(homeChannels)
    return agents.length
      ? [
          workspaceId,
          needsYouOpenedAt(),
          agentMemoryDecisions(),
          agents.map((agent) => `${agent.id}:${agent.name}`).join(','),
          channels ? channels.length : 'unread',
        ].join('\u0001')
      : undefined
  })
  createEffect(homeMemoryWatch, (watched) => {
    if (!watched) {
      setHomeMemory([])
      return
    }
    let cancelled = false
    const read = async () => {
      const workspaceId = props.activeWorkspace?.id
      if (!workspaceId) return
      const agents = (settledData(tasksAgents) ?? []).filter(
        (agent) => agent.keepsMemory && agent.workspaceId === workspaceId
      )
      const found = await readAgentProposals(props.client, workspaceId, agents, homeMemory)
      if (!cancelled) setHomeMemory(found)
    }
    void read()
    const stop = visibleInterval(() => void read(), HOME_MEMORY_POLL_MS)
    return () => {
      cancelled = true
      stop()
    }
  })
  createEffect(homeLeadWatch, (watched) => {
    if (!watched) return
    let cancelled = false
    // One workspace-scoped read of the turns that wait on the owner, then each waiting turn's
    // events: a sweep where nothing waits is one request, whatever the number of conversations.
    const read = async () => {
      const workspaceId = props.activeWorkspace?.id
      const channels = settledData(homeChannels)
      // Only the owner decides lead approvals; others see them in the conversation.
      if (!workspaceId || !channels || !viewerOwnsWorkspace()) return
      let found: HomeLeadRead['waits']
      try {
        const { readHomeLeadApprovals } = await loadHomeLeadRead()
        found = await readHomeLeadApprovals(
          props.client,
          workspaceId,
          channels,
          homeLeadHeld,
          settledData(homeTasks)
        )
      } catch {
        if (!cancelled) setHomeLeadFailedIn(workspaceId)
        return
      }
      if (cancelled) return
      setHomeLeadFailedIn(undefined)
      setHomeLeadRead({ workspaceId, waits: found })
    }
    // A changed list reads again at once; the minute-long poll catches a turn that started
    // waiting with no message.
    void read()
    const stop = visibleInterval(() => void read(), HOME_LEAD_APPROVALS_POLL_MS)
    return () => {
      cancelled = true
      stop()
    }
  })
  // Dev view's record of the sessions that wait and the waits the person already looked at (its
  // agent pane focused), once the Dev sources are loaded: a wait that ended or was seen leaves
  // Needs you and the notifications as it leaves the session's dots.
  const [devWaits, setDevWaits] =
    createSignal<
      Pick<typeof import('@adea-ai/dev-view/home-sources'), 'needsYouSeen' | 'needsYouWaiting'>
    >()
  const devWaiting = createMemo(() => [...(devWaits()?.needsYouWaiting() ?? [])].toSorted().join())
  const {
    snapshot: homeDev,
    sessionsRead: homeDevFull,
    pullsRead: homePullsRead,
  } = createHomeDev({
    workspaceId: () => props.activeWorkspace?.id,
    homeOpen,
    notificationsOpen,
    waiting: devWaiting,
    runtimeStatus: () => utilityRuntime.state().status,
    read: (options) =>
      readHomeDev(utilityRuntime, {
        ...options,
        projectName: (id) => devProjectNames().get(id),
      }),
  })
  const homeLimits = createHomeLimits(
    () => (homeOpen() ? props.services.usageLimits : undefined),
    settingsOpen
  )
  createEffect(
    () => homeDev() !== undefined,
    (loaded) => {
      if (!loaded || devWaits()) return
      void import('@adea-ai/dev-view/home-sources').then(({ needsYouSeen, needsYouWaiting }) =>
        setDevWaits({ needsYouSeen, needsYouWaiting })
      )
    }
  )
  // When each Needs you item was first seen here, for the notifications' "how long ago".
  const needsYouFirstSeen = new Map<string, string>()
  // Session requests answered here: off the list while the answer is on its way, back if it fails.
  const [homeRelayAnswering, setHomeRelayAnswering] = createSignal<readonly string[]>([])
  const homeAnswers = createHomeAnswers()
  const homeShellData = createMemo(() => {
    const seen = devWaits()?.needsYouSeen
    const data = homeData({
      ...(seen ? { seen } : {}),
      answered: homeAnswers.answered(),
      limits: homeLimits(),
      dev: homeDev(),
      relay: relayApprovals
        .approvals()
        .filter((request) => !homeRelayAnswering().includes(request.requestId)),
      memories: memoryProposals.proposals(),
      agentMemories: homeMemory(),
      tasks: settledData(homeTasks),
      tasksFailed: homeTasks.isError,
      taskNote: tasksSource.note,
      lead: homeLead(),
      leadFailed: homeLeadFailed(),
      spend: spendAlert.notice(),
    })
    return {
      ...data,
      approvals: stampNeedsYou(
        data.approvals ?? [],
        needsYouFirstSeen,
        undefined,
        homeAnswers.answered()
      ),
    }
  })
  // The notifications read Pi Roam's requests themselves, so only Home gets them here.
  const homeLiveData = createMemo(() => {
    const data = homeShellData()
    return {
      ...data,
      approvals: newestFirst([...homeRequests().map(requestNeed), ...data.approvals]),
      running: [...homeRuns().map(sessionRun), ...(data.running ?? [])],
      ...(homeRequests.failed() ? { needsYouUnavailable: true } : {}),
      ...(homeRuns.failed() ? { sessionsUnavailable: true } : {}),
    }
  })
  /** Which Home widgets still wait on their own first read; the rest draw at once. */
  const homePending = createMemo((): string[] => {
    const waiting: string[] = []
    if (!homeDev()) waiting.push('needs-you')
    if (!homeDevFull()) waiting.push('running', 'recent')
    if (!homePullsRead()) waiting.push('pull-requests')
    if (props.services.usageLimits && homeLimits() === undefined) waiting.push('usage')
    if (props.activeWorkspace?.id && homeTasks.isPending) waiting.push('tasks')
    return waiting
  })
  /** Home's Needs you and the top bar's notifications: one list. */
  const needsYou = () => homeShellData().approvals
  const openHomeTarget = (target: HomeOpen | undefined) => {
    if (!target) return
    if (target.kind === 'machines') openSettings('machines')
    else if (target.kind === 'session') openDevSession(target)
    else if (target.kind === 'pull-request') {
      // Source control opens the pull request; off the rail, its forge page opens instead.
      if (resolveWorkspaceApp(railPreferences(), 'source-control')?.id === 'source-control') {
        void import('@adea-ai/dev-view/source-control-app').then(
          ({ requestSourceControlPullRequest }) =>
            requestSourceControlPullRequest(target.pullRequestId)
        )
        changeApp('source-control')
      } else if (target.url) {
        if (openExternal) void openExternal(target.url)
        else window.open(target.url, '_blank', 'noopener')
      }
    } else if (target.kind === 'url') {
      if (openExternal) void openExternal(target.url)
      else window.open(target.url, '_blank', 'noopener')
    } else if (target.kind === 'task') {
      const app = taskLinkApp(railPreferences())
      if (app)
        void navigate({
          search: {
            ...stripWorkspaceDeepLinkSearch(currentSearch()),
            view: 'agent',
            app: app === 'kanban' ? app : undefined,
            task: target.taskId,
          } as never,
          hash: '',
        })
      else openAppLibrary()
    } else if (resolveWorkspaceApp(railPreferences(), 'agent')?.id !== 'agent') openAppLibrary()
    else if (target.kind === 'channel') openConversation(target.channelId)
    else {
      changeApp('agent')
      setTasksOpen(true)
    }
  }
  // A click on a system notice opens what it is about; a conversation of a workspace that is not
  // the open one switches to it first, as a link to it does.
  onSettled(() =>
    props.services.noticeOpens?.watch((target) => {
      // What it opens would lie under these.
      closeSideSheet()
      if (settingsOpen() && target.kind !== 'machines') closeSettings()
      if (target.kind !== 'conversation') openHomeTarget(target)
      else if (target.workspaceId === props.activeWorkspace?.id)
        openHomeTarget({ kind: 'channel', channelId: target.channelId })
      else if (orderedWorkspaces().some(({ id }) => id === target.workspaceId))
        void navigate({
          search: {
            ...stripWorkspaceDeepLinkSearch(currentSearch()),
            view: 'agent',
            app: undefined,
            workspace: target.workspaceId,
            channel: target.channelId,
          } as never,
          hash: '',
        })
    })
  )
  const answerHome = (approvalId: string, choiceId: string) => {
    const answer = homeAnswer(approvalId, choiceId, homeLead(), homeDev())
    if (answer?.kind === 'harness') {
      const { item, decision } = answer
      homeAnswers.send(item.id, answerHomeDevApproval(utilityRuntime, item, decision), (error) =>
        harnessAnswerFailed(error, (message) =>
          notify('error', message, { key: 'harness-approval-home' })
        )
      )
    } else if (answer?.kind === 'lead') {
      const workspaceId = props.activeWorkspace?.id
      if (!workspaceId) return
      const { approval, decision } = answer
      homeAnswers.send(
        approvalId,
        props.client.answerLeadApproval(workspaceId, {
          dispatchId: approval.dispatchId,
          approvalId: approval.approvalId,
          effectDigest: approval.effectDigest,
          decision,
        }),
        async (error) =>
          (await loadHomeLeadRead()).leadAnswerFailed(error, (message) =>
            notify('error', message, { key: 'lead-approval-home' })
          )
      )
    } else if (answer?.kind === 'relay') {
      const { requestId, approve } = answer
      setHomeRelayAnswering((ids) => [...ids, requestId])
      void (approve ? relayApprovals.approve : relayApprovals.deny)(requestId)
        .catch(() =>
          notify('error', 'The request could not be answered. Try again.', {
            key: 'relay-approval-home',
          })
        )
        .finally(() => setHomeRelayAnswering((ids) => ids.filter((id) => id !== requestId)))
    } else if (answer?.kind === 'agent-memory') {
      const workspaceId = props.activeWorkspace?.id
      if (!workspaceId) return
      const { agentId, entryId, expectedRevision, decision } = answer
      homeAnswers.send(
        approvalId,
        props.client
          .reviewAgentMemory(workspaceId, agentId, entryId, { decision, expectedRevision })
          .then(agentMemoryDecided),
        () =>
          notify('error', 'Memory could not be updated. Try again.', { key: 'agent-memory-home' })
      )
    } else if (answer?.kind === 'memory') {
      const proposal = memoryProposals
        .proposals()
        .find((candidate) => candidate.record.proposal.proposal_id === answer.proposalId)
      if (proposal)
        homeAnswers.send(approvalId, memoryProposals.decide(proposal, answer.decision), () =>
          notify('error', 'Memory could not be updated. Try again.', { key: 'cortana-memory-home' })
        )
    }
  }

  const openAppLibrary = (replace = false) => {
    workspaceStore.getState().setGlobalPanel(null)
    if (currentSearch().app === 'library') return
    setRoomDesignerEnabled(false)
    setCharacterDesignerEnabled(false)
    void navigate({
      search: {
        ...currentSearch(),
        app: 'library',
        roomDesigner: undefined,
        characterDesigner: undefined,
      } as never,
      hash: '',
      replace,
    })
  }

  // Old shared links used `?directory=agents|inbox` to replace the workspace
  // page. Consume them into the canonical Agent surfaces and remove the legacy
  // key so a reload can never recreate a duplicate page. Unknown values are
  // discarded without changing the user's current surface.
  createEffect(
    () => ({
      sourceSearch: currentSearch(),
      preferences: railPreferences(),
      activeWorkspaceId: props.activeWorkspace?.id,
      principalId: props.accountPrincipalId?.() ?? null,
    }),
    ({ sourceSearch, preferences, activeWorkspaceId, principalId }) => {
      const value = sourceSearch.directory
      if (value === undefined) return
      const { section, search: normalized } = normalizeLegacyDirectorySearch(sourceSearch)
      const sourceKey = workspaceSearchKey(sourceSearch)
      if (!section) {
        void navigate({
          search: ((previous: WorkspaceSearch) => {
            if (workspaceSearchKey(previous) !== sourceKey) return previous
            const next = { ...previous }
            delete next.directory
            return next
          }) as never,
          hash: window.location.hash.replace(/^#/, ''),
          replace: true,
        })
        return
      }
      const agent = resolveWorkspaceApp(preferences, 'agent')
      const nextSearch = {
        ...normalized,
        ...(agent?.id !== 'agent' ? { app: 'library' } : {}),
      }
      const targetWorkspaceId =
        typeof nextSearch.workspace === 'string' ? nextSearch.workspace : undefined
      if (targetWorkspaceId && targetWorkspaceId !== activeWorkspaceId) {
        setLegacyDirectoryIntent({
          accountPrincipalId: principalId,
          routeKey: legacyDirectoryIntentRouteKey(nextSearch),
          section,
          sourceSearchKey: sourceKey,
          workspaceId: targetWorkspaceId,
        })
      } else {
        setLegacyDirectoryIntent(undefined)
        applyLegacyDirectorySection(section)
      }
      void navigate({
        search: ((previous: WorkspaceSearch) => {
          if (workspaceSearchKey(previous) !== sourceKey) return previous
          const { search: normalizedPrevious } = normalizeLegacyDirectorySearch(previous)
          const next = { ...normalizedPrevious }
          if (agent?.id !== 'agent') next.app = 'library'
          return next
        }) as never,
        hash: '',
        replace: true,
      })
    }
  )
  createEffect(
    () => {
      const intent = legacyDirectoryIntent()
      if (!intent) return undefined
      return resolveLegacyDirectoryIntent(intent, {
        accountPrincipalId: props.accountPrincipalId?.() ?? null,
        activeWorkspaceId: props.activeWorkspace?.id,
        search: currentSearch(),
      })
    },
    (resolution) => {
      if (!resolution) return
      if (resolution.status === 'superseded') {
        setLegacyDirectoryIntent(undefined)
        return
      }
      if (resolution.status === 'settled') {
        setLegacyDirectoryIntent(undefined)
        applyLegacyDirectorySection(resolution.section)
      }
    }
  )

  const setRoomDesignerRoute = (enabled: boolean) => {
    setRoomDesignerEnabled(enabled)
    const nextUrl = new URL(window.location.href)
    nextUrl.searchParams.set('roomDesigner', enabled ? '1' : '0')
    if (enabled) nextUrl.searchParams.set('view', 'virtual')
    window.history.replaceState(null, '', nextUrl)
    // `replaceState` emits no event, so the router never re-read the search
    // params. The reconcile effect then writes the scene through `applySearch`
    // onto the router's STALE search — which has no `roomDesigner` key — so it
    // re-serialised the query string and deleted `roomDesigner=1` from the
    // address bar while `roomDesignerEnabled()` stayed true. The designer stayed
    // mounted at a URL that no longer opened it, and a reload or a shared link
    // lost it. The sibling `replaceState` in `desktop-workspace-entry.tsx`
    // dispatches the same synthetic event; this now does too.
    window.dispatchEvent(new PopStateEvent('popstate'))
    if (enabled && view() !== 'virtual') void setViewParam('virtual')
  }
  // The Virtual app's frame wiring: the route's scene and character, and the hosted Agent Sim.
  const virtualWorkspace: AppServices['virtualWorkspace'] = {
    shell: {
      get initialScene() {
        return scene()
      },
      get initialCharacter() {
        return currentCharacter()
      },
      get startPosition() {
        return props.virtualProps.startPosition
      },
      get cameraViewMode() {
        return props.virtualProps.cameraViewMode
      },
      restoreFocusRef: sidebarOpener,
      get apiClient() {
        return props.client
      },
      onOpenRoomDesigner: () => setRoomDesignerRoute(true),
      onWorkspaceViewChange: (nextView) => changeView(nextView),
      get services() {
        return props.services
      },
      workspaceHost: breadcrumbHostFor('virtual'),
      get workspaceView() {
        return view()
      },
      get onSignIn() {
        return props.account.onSignIn
      },
    },
    Sim: HostedSim,
  }
  const openSettings = (section: SettingsSection) => {
    // Terminal and Code live in the Appearance panel; asking for them opens it on that tab.
    const panelTab = appearancePanelTabForSection(section)
    if (panelTab) {
      openAppearancePanel(panelTab)
      return
    }
    setSettingsSection(section)
    setHashSettingsOpen(true)
    // Settings is a global overlay. Keep the current surface mounted so the
    // virtual scene does not disappear before its dialog can open.
    workspaceStore.getState().setGlobalPanel('settings')
  }
  // What only an account can do offers the sign-in on a signed-out desktop, which has its own Home.
  const signInWhileSignedOut = () =>
    props.deviceLocal && !props.account.authenticated && props.account.onSignIn
      ? { onSignIn: props.account.onSignIn }
      : {}
  // A new workspace needs a name; the switcher and Settings share one dialog,
  // and the new workspace becomes the active one.
  const createNamedWorkspace = async (name: string) => {
    const authority = selectionAuthority()
    // A failure may only have lost the answer: trying the same name again keeps
    // its key, so it cannot make the workspace twice.
    const result = await createOnce('workspace', name, (idempotencyKey) =>
      createWorkspace.mutateAsync({ idempotencyKey, name, scene: 'home' })
    )
    if (!isCurrentSelectionAuthority(authority)) return
    await switchToWorkspace(result.workspace)
  }
  const openSearch = () => {
    // Source control keeps its pull-request search in the leading toolbar
    // group — right of the divider, like the Dev view's pane actions — and
    // advertises ⌘K on it, so the search command focuses that field while it
    // shows.
    const scmSearch =
      activeAppId() === 'source-control' && !libraryOpen()
        ? toolbarMount()?.querySelector<HTMLInputElement>('[data-scm-search] input')
        : undefined
    if (scmSearch) {
      scmSearch.focus()
      scmSearch.select()
      return
    }
    const owner = searchApp()
    if (!owner) {
      setLibrarySearchRequest((request) => request + 1)
      openAppLibrary()
      return
    }
    // The palette belongs to the search app (Agent) but opens over the view on show (Dev, Home,
    // Usage): a region not mounted yet mounts hidden to take the request, and only a result that
    // lives in Agent view switches to it.
    if (shownAppId() !== owner.id) setSearchOverView(true)
    workspaceStore.getState().setGlobalPanel('search')
  }
  createEffect(
    // Recovery is a real destination. Enabling the first app must not dismiss
    // Library before the user chooses Open, including stale disabled links.
    () =>
      appLibraryNavigationForRecovery({
        preferences: railPreferences(),
        requestedAppId: requestedAppId(),
        libraryOpen: currentSearch().app === 'library',
        starting: appStarting(requestedAppId()),
      }),
    (navigation) => {
      if (navigation.kind === 'stay') return
      // The app the window waited for isn't coming: say so, as another view takes its place.
      const { id, app } = untrack(() => {
        const requested = requestedAppId()
        return { id: requested, app: props.services.appPackages?.startingApp?.(requested) }
      })
      if (app?.failed && app.name)
        void notify('error', `${app.name} didn't load.`, { key: `app-load-${id}` })
      if (navigation.kind === 'open-library') openAppLibrary(navigation.replace)
      else changeApp(navigation.appId, navigation.replace)
    }
  )
  // Settings never waits on a workspace: with none reachable it opens on a local placeholder, so
  // Appearance, Account and the rest of the device-local sections work with no account or cloud.
  const settingsOnDevice = () => props.deviceLocal === true || !props.activeWorkspace
  createEffect(settingsOnDevice, provideSettingsDeviceWorkspace)
  const settingsWorkspace = () =>
    settingsOnDevice()
      ? deviceLocalIdentity.apply(props.activeWorkspace ?? unreachableWorkspace)
      : currentWorkspace()!
  // Terminal and Code only forward to the Appearance panel (see `openAppearancePanel`). A
  // keyboard pass over the Settings list lands here, on one row with the button.
  const panelSectionRow = (tab: Exclude<AppearancePanelTab, 'global'>) => (
    <SettingsRow label={tab === 'terminal' ? 'Terminal' : 'Code'}>
      <Button type="button" onClick={() => openAppearancePanel(tab)}>
        {tab === 'terminal' ? 'Open terminal appearance' : 'Open code appearance'}
      </Button>
    </SettingsRow>
  )
  const settingsSectionPanel = (section: SettingsSection) => (
    <Show
      when={section !== 'terminal' && section !== 'code'}
      fallback={panelSectionRow(section === 'code' ? 'code' : 'terminal')}
    >
      <Show when={settingsWorkspace()}>
        {(workspace) => (
          <Loading fallback={<LoadingIndicator label="Loading settings" />}>
            <Show when={section === 'machines' && machineApprovalCount(workspace().id) > 0}>
              <ApprovalRequests
                requests={workspaceMachineRequests(workspace().id).map(relayApprovalRequest)}
                onApprove={relayApprovals.approve}
                onDeny={relayApprovals.deny}
              />
            </Show>
            <WorkspaceSettingsSection
              section={section}
              accountAuthenticated={props.account.authenticated && !props.account.ended}
              accountLabel={accountName()}
              {...(props.account.issue ? { accountIssue: props.account.issue } : {})}
              busy={props.account.busy}
              client={props.client}
              hosted={!settingsOnDevice()}
              onClose={closeSettings}
              onSelectSection={openSettings}
              onCreateWorkspace={() => setCreatingWorkspace(true)}
              onOpenAgents={() => {
                workspaceStore.getState().setActiveSurface('agents')
                closeSettings()
                changeView('agent')
              }}
              onOpenWorkspace={(workspaceId) => {
                const owner = props.activeWorkspace?.id
                return restoredWorkspaceOpener.open(
                  workspaceId,
                  () => settingsOpen() && props.activeWorkspace?.id === owner
                )
              }}
              onSignIn={props.account.onSignIn}
              onSignOut={() => void props.account.onSignOut()}
              onSwitchWorkspace={(next) => switchToWorkspace(next)}
              permissionsService={isDesktopRuntime() ? desktopMacPermissionsService : undefined}
              projectNames={devProjectNames()}
              sessionTitle={sessionNameFor}
              services={props.services}
              workspace={workspace()}
              workspaces={orderedWorkspaces()}
            />
            <Show
              when={
                section === 'account' &&
                props.account.authenticated &&
                props.account.deleteAccountHref
              }
            >
              {(href) => (
                <SettingsGroup title="Delete account">
                  <SettingsRow
                    label="Delete this account"
                    description="Signs out everywhere. Your computers keep their data."
                  >
                    <Button
                      type="button"
                      variant="destructive"
                      disabled={props.account.busy}
                      onClick={() => window.location.assign(href())}
                    >
                      Delete account…
                    </Button>
                  </SettingsRow>
                </SettingsGroup>
              )}
            </Show>
            <Show
              when={
                section === 'account' && props.account.authenticated && props.account.deleteAccount
              }
            >
              {(deletion) => (
                <DesktopAccountDeletionSettings busy={props.account.busy} deletion={deletion()} />
              )}
            </Show>
          </Loading>
        )}
      </Show>
    </Show>
  )
  // Appearance has one home, the right-pane panel from the top bar, with three tabs. Settings
  // lists Appearance, Terminal and Code, and each only forwards there: a click closes the dialog
  // and opens the panel on that tab, the dialog's box sliding and resizing into the panel's.
  // Arrow keys select tabs as they move, so a keyboard pass over the list lands on a one-line
  // row with a button instead of leaving Settings.
  let lastRealSettingsSection = 'account'
  const openAppearancePanel = (tab: AppearancePanelTab = 'global') =>
    morphSettingsIntoAppearancePanel(() => {
      setSettingsSection(lastRealSettingsSection)
      closeSettings()
      // After the dialog has released focus, so the panel keeps it.
      setTimeout(() => requestAppearancePanel(tab), 0)
    })
  createEffect(
    () => props.services.devRuntime,
    (runtime) => {
      provideAppearanceRuntime(runtime)
    }
  )
  createEffect(settingsOpen, (isOpen) => {
    if (!isOpen) return
    // Settings can hand over to the panel at any moment: have its code ready by then.
    prefetchAppearancePanel()
    // The tab list selects on pointer down, before any click: taking the press itself keeps the
    // section's stand-in row from flashing ahead of the hand-over. A click with no press before
    // it is the keyboard (Enter or Space on the focused tab).
    let pressedAt = 0
    const onTabPress = (event: PointerEvent) => {
      if (event.button !== 0) return
      const tab = appearancePanelTabForEvent(event)
      if (!tab) return
      event.preventDefault()
      event.stopPropagation()
      pressedAt = event.timeStamp
      openAppearancePanel(tab)
    }
    const onTabClick = (event: MouseEvent) => {
      const tab = appearancePanelTabForEvent(event)
      if (!tab) return
      event.preventDefault()
      event.stopPropagation()
      if (event.timeStamp - pressedAt > 1_000) openAppearancePanel(tab)
    }
    document.addEventListener('pointerdown', onTabPress, { capture: true })
    document.addEventListener('click', onTabClick, { capture: true })
    return () => {
      document.removeEventListener('pointerdown', onTabPress, { capture: true })
      document.removeEventListener('click', onTabClick, { capture: true })
    }
  })
  // One settings config for the frame's lifetime. The framework rebuilds its
  // section list whenever this prop is read again with new values, which remounts
  // the open panel, so the config is a stable object: the section list is built
  // once and reads the active workspace through accessors, and the controlled
  // state is read through getters.
  // A page's panel under its app's host: an app's own page body, or the page Settings draws from
  // an app's `settings` fields.
  const settingsPagePanel = (page: SettingsPageContribution) => (
    <Show when={hostForApp(page.app)} keyed>
      {(host) => (
        <Show
          when={page.fields}
          keyed
          fallback={
            <AppView
              app={page.app}
              host={host}
              view={`settings:${page.id}`}
              load={page.body}
              loading={() => <LoadingIndicator label="Loading settings" />}
            />
          }
        >
          {(fields) => (
            <AppHostProvider host={host}>
              <AppSettingsSection
                title={page.label}
                fields={fields}
                values={host.settings}
                onChange={host.setSetting}
                onSecretChange={() => void host.restartSidecar()}
              />
            </AppHostProvider>
          )}
        </Show>
      )}
    </Show>
  )
  // Rebuilt when an app with Settings pages is installed or removed; the open panel stays mounted.
  const settingsSections = createMemo(() =>
    workspaceSettingsSections({
      workspaceName: () => (props.activeWorkspace ? settingsWorkspace().name : ''),
      machineApprovalCount: () => workspaceMachineRequests(settingsWorkspace()?.id).length,
      render: settingsPagePanel,
      voice: () => props.services.voice,
      pages: settingsPageContributions(),
    })
  )
  // A reload on an installed app's page opens it once the app has added it, unless the person has
  // gone to another page meanwhile.
  if (typeof window !== 'undefined')
    awaitedSection = untrack(() => awaitedSettingsSection(window.location.hash, settingsSections()))
  createEffect(settingsSections, (sections) => {
    const awaited = awaitedSection
    if (!awaited || !sections.some((section) => section.id === awaited)) return
    awaitedSection = undefined
    if (settingsOpen()) setSettingsSection(awaited)
  })
  const settingsConfig: ApplicationSettingsConfig = {
    get sections() {
      return settingsSections()
    },
    appearance: appearanceSettingsPlacement,
    defaultSection: 'account',
    get open() {
      return settingsOpen()
    },
    get section() {
      return settingsSection()
    },
    onOpenChange: (open) => {
      if (!open) {
        closeSettings()
        return
      }
      // A link to one of the panel's sections (the terminal toolbar's settings chip uses
      // `#settings/terminal`) opens the panel on that tab, not the dialog.
      const linked = appearancePanelTabForHash(window.location.hash)
      if (linked) {
        openAppearancePanel(linked)
        return
      }
      setHashSettingsOpen(true)
      workspaceStore.getState().setGlobalPanel('settings')
    },
    onSectionChange: (id) => {
      if (id !== 'account') awaitedSection = undefined
      const chosen = appearancePanelTabForMenuChoice(id)
      if (chosen) {
        openAppearancePanel(chosen)
        return
      }
      if (!appearancePanelTabForSection(id)) lastRealSettingsSection = id
      setSettingsSection(id)
    },
  }
  // Search and the sidebar chords are the framework's. A person's own keys for one (Settings ›
  // Keyboard shortcuts) are passed on to it, and the labels that name them follow.
  // The shortcut registry is Dev's module, loaded past the Dev boundary; until it arrives (and
  // while no chord moved) the labels are the framework's defaults.
  const [shortcuts, setShortcuts] = createSignal<typeof import('@adea-ai/dev-view/shortcuts')>()
  // The framework's commands for its dialogs (Help for the Help chord).
  let appCommands: ApplicationCommands | undefined
  const [appChordRevision, setAppChordRevision] = createSignal(0)
  onSettled(() => {
    let stop: (() => void) | undefined
    let disposed = false
    void import('@adea-ai/dev-view/shortcuts').then((module) => {
      if (disposed) return
      setShortcuts(() => module)
      const stopForwarding = module.forwardMovedAppChords()
      const stopListening = module.subscribeShortcuts(() =>
        setAppChordRevision((count) => count + 1)
      )
      // Adea's own app-wide chords: the Help Center, and Go to rail view 1–9 (Home, then the
      // rail's views in their order), as a tiling desktop goes to workspace N.
      const onAppChord = (event: KeyboardEvent) => {
        if (module.shortcutTaken(event) || event.repeat) return
        if (module.matchShortcut(event, 'app.help')) {
          event.preventDefault()
          appCommands?.openHelp()
          return
        }
        // The framework binds these too, but reads a digit or bracket with Shift as its symbol.
        if (
          module.isShortcutChanged('app.settings') &&
          module.matchShortcut(event, 'app.settings')
        ) {
          event.preventDefault()
          appCommands?.openSettings()
          return
        }
        for (let position = 1; position <= 9; position++) {
          if (!module.matchShortcut(event, `app.rail-${position}`)) continue
          event.preventDefault()
          if (position === 1) openHome()
          else {
            const railView = orderedViews()[position - 2]
            if (railView) changeApp(railView)
          }
          return
        }
        // Last, the open app's own keys: they never take a key ADEA uses.
        const command = commandForKeys(activeApp()?.definition, event, module)
        if (!command) return
        event.preventDefault()
        runAppCommand(command)
      }
      window.addEventListener('keydown', onAppChord)
      stop = () => {
        stopForwarding()
        stopListening()
        window.removeEventListener('keydown', onAppChord)
      }
    })
    return () => {
      disposed = true
      stop?.()
    }
  })
  const toastRegionShortcut = () => {
    appChordRevision()
    return shortcuts()?.toastRegionHotkey() ?? TOAST_REGION_SHORTCUT
  }
  const appChordCaps = (id: string, fallback: readonly string[]) => {
    appChordRevision()
    return shortcuts()?.chordCaps(id, platformModifierKey()) ?? fallback
  }
  const settingsKeys = () => {
    appChordRevision()
    // The framework's own default opens Settings until the person moves the shortcut.
    const moved = shortcuts() ? movedSettingsKeys() : undefined
    return moved === undefined ? {} : { settingsKeyshortcuts: moved }
  }
  // The sidebar toggle's tip draws the person's chord for it, and none while it is off.
  const sidebarChord = () => {
    appChordRevision()
    return sidebarToggleChord(shortcuts(), platformModifierKey())
  }
  // The framework's account menu and the application dialogs it opens: About,
  // the Help Center, Settings (with Adea's sections) and Updates.
  const applicationUtilities = (
    <ApplicationUtilities
      identity={{
        name: props.services.app?.name ?? 'ADEA',
        icon: OCTY_FACE_SRC,
        version: props.services.app?.version,
        platform: props.platform,
        copyright: 'Copyright © 2026 Andrew Mahoney-Fernandes',
        sourceUrl: ADEA_SOURCE_URL,
      }}
      runtime={props.platform}
      authenticated={props.account.authenticated && !props.account.ended}
      showSession
      onSignIn={props.account.onSignIn}
      onSignOut={() => void props.account.onSignOut()}
      updateAvailable={updatePending()}
      openExternal={openExternal}
      primaryItem={{ id: 'mobile', label: 'Get ADEA mobile', disabled: true }}
      onFeedback={openFeedback}
      commands={(commands) => {
        appCommands = commands
      }}
      {...(props.account.onOpenUpdates
        ? {
            onUpdates: (opener: HTMLButtonElement | undefined) => {
              setUpdatesOpener(opener)
              props.account.onOpenUpdates?.(opener)
            },
          }
        : {})}
      accountMenu={{
        label: 'User settings',
        // The signed-in account's photo (Settings › Account); signed out, the default icon.
        avatarSrc: accountPhoto(),
        busy: props.account.busy,
        // The menu is the path to Settings: warm its panels when the user reaches for it.
        onIntent: () => preloadPanel('settings'),
        settingsShortcut: shortcuts()
          ? appChordCaps('app.settings', []).join(detectShortcutPlatform() === 'mac' ? '' : '+')
          : settingsShortcutLabel(detectShortcutPlatform()),
        ...settingsKeys(),
        appearance: false,
        // Updates are desktop-only; the web menu leaves the item out.
        updates: props.platform === 'desktop' ? 'always' : 'updater',
      }}
      appearance={
        <SettingsRow label="Appearance">
          <Button type="button" onClick={() => openAppearancePanel('global')}>
            Open appearance
          </Button>
        </SettingsRow>
      }
      settings={settingsConfig}
      help={{
        links: workspaceHelpLinks,
        get shortcuts() {
          // Read from the live registry each time the Help Center is built, so it shows a chord
          // the person moved in Settings. Not tracked: a re-run here would rebuild the workspace.
          return workspaceHelpShortcuts(view())
        },
        get search() {
          return frameworkListsSearch()
        },
        // The Help Center's "Edit shortcuts" opens Settings at the keyboard section.
        shortcutsSection: 'keyboard',
      }}
    />
  )
  const topBar = workspaceTopBarSlots({
    get workspaces() {
      return orderedWorkspaces()
    },
    get activeWorkspaceId() {
      return props.activeWorkspace?.id
    },
    onSwitchWorkspace: (workspace) => void switchToWorkspace(workspace),
    onCreateWorkspace: () => setCreatingWorkspace(true),
    onReorderWorkspaces: async (ids) => {
      await reorderWorkspaces.mutateAsync(ids)
    },
    onManageWorkspace: () => openSettings('workspace-general'),
    get title() {
      // The workspace switcher already names the workspace, so a view with no
      // breadcrumbs shows no second copy of it beside the divider.
      return libraryOpen() ? 'App Library' : undefined
    },
    get breadcrumbs() {
      return topBarBreadcrumbs()
    },
    actionsMount: setToolbarMount,
    get showDevActions() {
      return activeAppId() === 'dev'
    },
    get notifications() {
      return (
        <NotificationsControl
          items={needsYou()}
          unavailable={homeShellData().needsYouUnavailable}
          onAnswer={answerHome}
          onOpenItem={(id) =>
            openHomeTarget(homeApprovalOpen(id, homeDev(), homeLead(), homeMemory()))
          }
          onOpenChange={setNotificationsOpen}
          roam={props.services.roam as unknown as RoamConnection<RoamInboxOps> | undefined}
          onOpenRequest={(from) => void openRoamChat(from)}
        />
      )
    },
    get appButtons() {
      return <AppTopbarButtons activeAppId={activeAppId()} />
    },
    get resources() {
      return (
        <>
          <Show when={!(view() === 'dev' && props.remoteDevActive?.())}>
            <RuntimeResourcesControl
              runtime={props.services.devRuntime}
              openExternal={openExternal}
              pickFolder={pickFolder}
              onOpenSession={openDevSession}
            />
          </Show>
        </>
      )
    },
    get showTitleControls() {
      return activeAppId() === 'source-control'
    },
    onSearch: openSearch,
    onOpenSettings: () => openSettings('workspace-general'),
    onOpenHelp: () => appCommands?.openHelp(),
    sidebarMount: setSidebarActionMount,
    get showSidebarDivider() {
      return contextualUtilitiesAvailable()
    },
  })
  const railSlots = globalWorkspaceRailSlots({
    get accountMenu() {
      return applicationUtilities
    },
    onOpenPlugins: () => workspaceStore.getState().setGlobalPanel('plugins'),
    onOpenAppLibrary: () => openAppLibrary(),
    get libraryActive() {
      return libraryOpen()
    },
    onOpenHome: () => openHome(),
    get homeActive() {
      return homeOpen()
    },
    get activeWorkspace() {
      return props.activeWorkspace
    },
    onViewChange: (id) => changeApp(id),
    onViewIntent: (nextView) => {
      if (resolveWorkspaceApp(railPreferences(), nextView)?.id === nextView) preloadApp(nextView)
    },
    onPanelIntent: preloadPanel,
    reorder: {
      onDrop: (id, targetId, position) => {
        const previous = rail.latest()
        const next = reorderRailItemsRelativeTo(previous, id, targetId, position)
        persistRailPreferences(next)
        return railMoveAnnouncementFor(id, previous, next)
      },
      onMove: (id, direction) => {
        const previous = rail.latest()
        const next = reorderRailItems(previous, id, direction, orderedViews())
        persistRailPreferences(next)
        return railMoveAnnouncementFor(id, previous, next)
      },
    },
    get view() {
      return activeAppId()
    },
    get views() {
      return orderedViews()
    },
    get newViews() {
      return newRailApps()
    },
  })
  // The desktop shell draws no title bar on macOS, so the bar reserves the traffic
  // lights. The workspace mount is browser-only, so navigator is readable at first render.
  const macosInset = () =>
    props.platform === 'desktop' &&
    typeof navigator !== 'undefined' &&
    /Mac/.test(navigator.platform)
  // The desktop window has no title bar: the top bar is where it is grabbed and moved. Its
  // drag regions are a stylesheet of their own (window-drag-regions.ts says why).
  onSettled(() => (props.platform === 'desktop' ? installWindowDragRegions() : undefined))
  const sidebarOpen = useWorkspaceState((state) => state.mobileSidebarOpen)
  const viewName = () => {
    if (surface() === 'home') return homeApp.name
    if (surface() === 'library') return libraryApp.name
    return findWorkspaceApp(activeAppId())?.railLabel
  }
  createEffect(
    () => workspaceDocumentTitle(viewName(), props.activeWorkspace?.name),
    (title) => {
      document.title = title
    }
  )
  // Agent and Dev have a landmark past their sidebar; every other view is the frame's own region.
  // The hidden Agent view stays mounted, so its landmark is named only while it is the one shown.
  const viewLandmark = () => {
    const shown = shownAppId()
    if (shown === 'dev') return 'dev-center'
    return shown === 'agent' ? 'workspace-main' : VIEW_FRAME_ID
  }
  const viewTarget = () =>
    document.getElementById(viewLandmark()) ?? document.getElementById(VIEW_FRAME_ID)
  let focusRescue: ReturnType<typeof createFrameFocusRescue> | undefined
  onSettled(() => {
    focusRescue = createFrameFocusRescue()
    return focusRescue.dispose
  })
  // A view change moves the sidebars too, so it is told apart from a sidebar closed on its own.
  createEffect(
    () => ({ name: viewName(), left: sidebarOpen(), right: rightSidebarOpen() }),
    (now, before) => {
      if (!before) return
      if (now.name !== before.name) focusRescue?.rescue(viewTarget)
      else if (before.left && !now.left) focusRescue?.rescue(() => sidebarOpener() ?? viewTarget())
      else if (before.right && !now.right)
        focusRescue?.rescue(() => utilityOpener() ?? viewTarget())
    }
  )
  // The leading toggle exists only while the open view's layout has a sidebar. A memo here, not a
  // conditional in the JSX prop: the frame reads its pane from event handlers too, and a prop
  // conditional compiles to a new memo on every read, which outside a root is never disposed.
  const framePane = createMemo(() =>
    frameLayout().sidebar
      ? {
          open: sidebarOpen(),
          onOpenChange: (open: boolean) => workspaceStore.getState().setMobileSidebarOpen(open),
          label: 'contextual sidebar',
        }
      : undefined
  )
  // The views size themselves below the bar: publish its height, which grows when text
  // sizing wraps its control groups.
  onSettled(() => {
    // The global rail's destinations list scrolls when installed apps outgrow
    // the rail. Keep that scroll region keyboard-focusable, as the
    // scrollable-region rule requires even while a modal inerts its rows.
    document
      .querySelector<HTMLElement>('[data-slot="global-rail-destinations"]')
      ?.setAttribute('tabindex', '0')
  })
  onSettled(() => {
    const bar = document.querySelector<HTMLElement>('.workspace-frame [data-slot="shell-top-bar"]')
    const frame = bar?.closest<HTMLElement>('.workspace-frame')
    if (!bar || !frame) return
    const measure = () => {
      const height = bar.getBoundingClientRect().height
      if (height > 0) frame.style.setProperty('--workspace-topbar-height', `${height}px`)
    }
    const observer = new ResizeObserver(measure)
    observer.observe(bar)
    measure()
    return () => observer.disconnect()
  })
  return (
    <ApplicationShell
      class={cn(`workspace-frame workspace-frame--${view()}`, {
        'workspace-frame--macos': macosInset(),
        'workspace-frame--right-open': contextualUtilitiesAvailable() && rightSidebarOpen(),
      })}
      name="ADEA"
      // The product mark opens Home; workspaces are switched from the top bar's switcher.
      mark={
        <RailHomeMark onOpenHome={() => openHome()}>
          <WorkspaceLogo aria-hidden="true" class="size-9" />
        </RailHomeMark>
      }
      destinations={[]}
      activeDestination={activeAppId()}
      onNavigate={(id) => changeApp(id as WorkspaceAppId)}
      rail={railSlots.rail}
      footer={railSlots.footer}
      onSearch={openSearch}
      searchLabel="Search workspace"
      searchKeys={appChordCaps('app.search', [platformModifierKey(), 'K'])}
      sidebarToggleKeys={sidebarChord().keys}
      sidebarToggleKeyshortcuts={sidebarChord().keyshortcuts}
      draggable={props.platform === 'desktop'}
      macosInset={macosInset()}
      pane={framePane()}
      // Each view renders its own main; the skip link lands on the active one.
      viewLandmark={viewLandmark()}
      navigation={topBar.navigation}
      workspace={topBar.workspace}
      title={topBar.title}
      actions={topBar.actions}
      content={
        <>
          <ModalDialog
            open={draftCopiesOpen()}
            onClose={() => setDraftCopiesOpen(false)}
            title="Older copies of your draft"
            description="The draft was edited in more than one tab. The newest copy is the one shown."
          >
            <div class="flex flex-col gap-3 text-sm">
              <For each={Object.entries(persistenceStatus().conflicts)}>
                {([channelId, candidates]) => (
                  <details>
                    <summary>Older drafts in {draftConversationName(channelId)}</summary>
                    <For each={candidates}>
                      {(candidate) => <pre class="whitespace-pre-wrap">{candidate.value}</pre>}
                    </For>
                  </details>
                )}
              </For>
            </div>
          </ModalDialog>
          <Portal>
            {/* Leave the bottom task and conversation controls clear of the notification stack. */}
            <Toaster position="bottom-right" class="bottom-14" shortcut={toastRegionShortcut()} />
          </Portal>
          <Show when={contextualUtilitiesAvailable() && sidebarActionMount()}>
            {(mount) => (
              <Portal mount={mount()}>
                <ActionButton
                  ref={setUtilityOpener}
                  type="button"
                  variant="toolbar"
                  size="icon-sm"
                  class="relative"
                  data-expanded={rightSidebarOpen() ? '' : undefined}
                  tooltip={rightSidebarLabel()}
                  tooltipIcon={
                    <Show
                      when={rightSidebarOpen()}
                      fallback={<PanelRightOpen aria-hidden="true" />}
                    >
                      <PanelRightClose aria-hidden="true" />
                    </Show>
                  }
                  aria-label={rightSidebarLabel()}
                  aria-expanded={rightSidebarOpen() ? 'true' : 'false'}
                  onClick={toggleRightSidebar}
                >
                  <Show when={rightSidebarOpen()} fallback={<PanelRightOpen aria-hidden="true" />}>
                    <PanelRightClose aria-hidden="true" />
                  </Show>
                  <CornerBadge count={waitingApprovals()} />
                </ActionButton>
              </Portal>
            )}
          </Show>
          <div
            class="workspace-frame__surface"
            aria-busy={switchingWorkspaceId() ? 'true' : undefined}
          >
            <Show when={switchingWorkspaceId()}>
              <div class="workspace-switching">
                <Spinner size="inline" label="Switching workspace" />
              </div>
            </Show>
            <div
              class={cn('workspace-contextual-utility-frame', {
                'workspace-contextual-utility-frame--utility-full':
                  devUtilitiesVisible() &&
                  Boolean(
                    utilityOwner
                      .utilityPreferences()
                      .some((item) => item.side === 'right' && item.visible && item.fullWidth)
                  ),
              })}
              data-tasks-full-size={tasksFullSize() ? '' : undefined}
              data-sidebar-open={sidebarOpen() ? '' : undefined}
            >
              {/* The open app's left sidebar region when the app declares one (e.g. installed apps
                  with `layout.sidebar`). Built-in apps that draw their own sidebar inside main
                  leave `definition.sidebar` unset. */}
              <Show when={sidebarApp()?.definition.sidebar} keyed>
                {(_loader) => {
                  const app = untrack(sidebarApp)!
                  return (
                    <div class="workspace-contextual-sidebar-pane">
                      <AppRegion
                        app={app.definition}
                        region="sidebar"
                        host={appHostFor(app)}
                        loading={() => null}
                      />
                    </div>
                  )
                }}
              </Show>
              <div
                id={VIEW_FRAME_ID}
                class="workspace-contextual-utility-frame__view"
                tabindex={-1}
                role={viewLandmark() === VIEW_FRAME_ID ? 'group' : undefined}
                aria-label={viewLandmark() === VIEW_FRAME_ID ? viewName() : undefined}
              >
                {/* Each view loads behind its own boundary: a view that suspends (its code
                    loading the first time it opens) shows its own fallback, and never takes a
                    kept-alive view out of the document, which would reset its scroll. */}
                <KeptAppRegions
                  apps={keptApps()}
                  showing={shownAppId()}
                  wake={searchOverView() ? [searchApp()?.id ?? ''] : undefined}
                  host={(definition) => appHostFor(findWorkspaceApp(definition.id)!)}
                  loading={() => <WorkspaceEntryLoading />}
                />
                <Loading fallback={<WorkspaceEntryLoading />}>
                  <Show when={surface() === 'home'}>
                    <AppRegion
                      app={homeApp}
                      host={systemAppHost(homeApp)}
                      loading={() => <WorkspaceEntryLoading />}
                    />
                  </Show>
                  <Show
                    when={surface() === 'workspace'}
                    fallback={
                      <Show when={surface() === 'library'}>
                        <AppRegion
                          app={libraryApp}
                          host={systemAppHost(libraryApp)}
                          loading={() => <WorkspaceEntryLoading />}
                        />
                      </Show>
                    }
                  >
                    <Show when={awaitedAppId()}>
                      {(id) => (
                        <StartingAppView
                          name={props.services.appPackages?.startingApp?.(id())?.name}
                        />
                      )}
                    </Show>
                    <Show when={sdkApp()} keyed>
                      {(app) => (
                        <Show when={toolbarMount()} fallback={<WorkspaceEntryLoading />}>
                          <Show
                            when={app.id === 'dev' && props.remoteDevActive?.()}
                            fallback={
                              <AppRegion
                                app={app.definition}
                                host={appHostFor(app)}
                                loading={
                                  // Dev opens into the empty workspace frame, as it did
                                  // before it moved onto the SDK.
                                  app.id === 'dev' ? () => <WorkspaceEntryLoading /> : undefined
                                }
                              />
                            }
                          >
                            {props.remoteDevEntry?.()}
                          </Show>
                        </Show>
                      )}
                    </Show>
                    <Show when={chatFixtureActive()}>
                      <ChatVisualFixture state={chatVisualState()} />
                    </Show>
                    <Show when={designerActive()}>
                      <Show
                        when={characterDesignerEnabled()}
                        fallback={
                          <RoomDesignerWorkspace
                            client={props.client}
                            restoreFocusRef={sidebarOpener}
                            onOpenAgent={() => changeView('agent')}
                            initialCharacter={currentCharacter()}
                            initialScene={scene()}
                            onClose={() => setRoomDesignerRoute(false)}
                            onSignIn={props.account.onSignIn}
                          />
                        }
                      >
                        <CharacterDesignerWorkspace
                          client={props.client}
                          initialCharacter={currentCharacter()}
                          onClose={() => changeApp('virtual')}
                          onSignIn={props.account.onSignIn}
                        />
                      </Show>
                    </Show>
                  </Show>
                </Loading>
              </div>
              {/* The open app's right utilities. Keyed on the region's loader, not the app: Tasks,
                  which Agent and Virtual share, stays as it is when the open app changes between
                  them. */}
              <Show when={utilitiesApp()?.definition.utilities} keyed>
                {(_loader) => {
                  const app = untrack(utilitiesApp)!
                  return (
                    <AppRegion
                      app={app.definition}
                      region="utilities"
                      host={appHostFor(app)}
                      loading={() => null}
                    />
                  )
                }}
              </Show>
            </div>
          </div>
          <Show when={props.activeWorkspace}>
            {(workspace) => (
              <ProjectShareHost
                context={{
                  client: props.client,
                  currentUserId: props.accountPrincipalId?.() ?? undefined,
                  workspaceId: workspace().id,
                }}
                {...signInWhileSignedOut()}
                share={projectShare}
              />
            )}
          </Show>
          <MachineApprovalPrompt
            requests={machineRequests()}
            onApprove={relayApprovals.approve}
            onDeny={relayApprovals.deny}
          />
          <Show when={settingsOpen()}>
            <SettingsNavigationSearch
              onPick={(entry) =>
                entry.section === 'appearance'
                  ? openAppearancePanel('global')
                  : openSettings(entry.section as SettingsSection)
              }
            />
          </Show>
          <Show when={creatingWorkspace()}>
            <CreateWorkspaceDialog
              busy={createWorkspace.isPending}
              context={creationOwner()}
              onClose={() => setCreatingWorkspace(false)}
              onCreate={createNamedWorkspace}
              {...signInWhileSignedOut()}
              open
            />
          </Show>
          <Show when={promptLink()}>
            {(result) => (
              <PromptLinkReview
                result={result()}
                loadProjects={
                  props.services.devRuntime
                    ? () =>
                        import('@adea-ai/dev-view/home-sources').then(
                          ({ readPromptLinkProjects }) => readPromptLinkProjects(utilityRuntime)
                        )
                    : undefined
                }
                onUseDraft={usePromptLinkDraft}
                onOpenSession={
                  props.services.devRuntime
                    ? (runtimeSessionId) => openDevSession({ runtimeSessionId })
                    : undefined
                }
                onClose={() => {
                  closePromptLinkReview()
                  setPromptLink(undefined)
                }}
              />
            )}
          </Show>
          {/* Both dialogs mount only when their panel opens: an always-mounted
              lazyComponent fetches its chunk at startup, which silently defeats
              the code split these boundaries exist to create. */}
          <Show when={globalPanel() === 'plugins' && props.activeWorkspace}>
            <PluginsDialog
              open
              onClose={() => workspaceStore.getState().setGlobalPanel(null)}
              provider={props.services.plugins}
              {...signInWhileSignedOut()}
              skills={{
                client: () =>
                  import('@adea-ai/dev-view/skills-client').then((module) =>
                    module.createSkillsClient(utilityRuntime)
                  ),
                // The Skills folder fields' typeahead and Browse button; the browse module loads
                // with the first listing, not with the shell.
                paths: {
                  browse: (directoryPath: string) =>
                    import('@adea-ai/dev-view/path-picker').then((module) =>
                      module.pathBrowseFor(
                        (command) => utilityRuntime.execute(command),
                        () => utilityRuntime.preferenceScope?.()
                      )(directoryPath)
                    ),
                  ...(pickFolder ? { pickFolder } : {}),
                },
              }}
            />
          </Show>
          <Show when={props.updates}>
            {(updates) => (
              <VersionDialog
                channelService={props.services.updates}
                open={updates().open}
                onOpenChange={updates().onOpenChange}
                restoreFocusRef={updatesOpener}
              />
            )}
          </Show>
        </>
      }
    />
  )
}
