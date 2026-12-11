// The single workspace UI. Both lanes render this exact component: the web
// entry feeds it the cookie bootstrap, the desktop entry feeds it the shell
// session bootstrap. Anything desktop-only is a flag-guarded surface
// (`updates`, account handlers, `platform`), never a forked render tree.
import { createKeptViewMode } from '../lib/kept-view-mode'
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
  type Accessor,
} from 'solid-js'
import { type ComponentProps, type JSX } from '@solidjs/web'
import { Portal } from '@solidjs/web'
import { useNavigate, useSearch } from '@tanstack/solid-router'
import type {
  AgentHqApiClient,
  ApiWorkspaceBootstrapResponse,
  ApiWorkspaceDeleteResponse,
} from '@adea-ai/api-client'
import {
  settledData,
  workspaceQueryKeys,
  useAgentListQuery,
  useTaskListQuery,
  useChannelListQuery,
  useCreateWorkspaceMutation,
  useReorderWorkspacesMutation,
  useUpdateWorkspaceMutation,
  useWorkspaceListQuery,
  useWorkspaceMembersQuery,
} from '@adea-ai/data'
import { useWorkspaceEventStream, WorkspacePrincipalQueryProvider } from '@adea-ai/data/provider'
import { useWorkspaceState, workspaceStore } from '@adea-ai/state'
import { pageAttended, visibleInterval } from '@adea-ai/state/visible-interval'
import { parseSimCharacterValue } from '@adea-ai/spatial/sim-bridge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import {
  SettingsRow,
  SettingsSection as SettingsGroup,
} from '@adea-ai/ui/components/composites/settings'
import { Alert, AlertDescription } from '@adea-ai/ui/components/ui/alert'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { Toaster } from '@adea-ai/ui/components/ui/toast'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { CornerBadge, cornerBadgeLabel } from '@adea-ai/ui/components/ui/badge'
import { cn } from '@adea-ai/app-ui/lib/utils'
import { PanelRightClose, PanelRightOpen } from '@lucide/solid'
import type { WorkspaceSummary } from '@adea-ai/types'
import {
  AGENT_THREADS_OVERLAY_QUERY,
  threadsConversationId,
} from '@adea-ai/workspace-ui/agent-threads-layout'
import type { DevHarnessTerminalLaunch } from '../lib/dev-harness-terminal'
import { answerWorkspaceMembershipLocally } from '../lib/device-local-bootstrap'
import { sessionNameFor } from '../lib/session-name'
import type { DevSessionChatTarget } from './dev-session-chat'
import type {
  UsageLimitAccount,
  WorkspacePlatformServices,
  WorkspacePluginsProvider,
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
  markNewRailApp,
  railMoveAnnouncement,
  readNewRailApps,
  readRailPreferences,
  reorderRailItems,
  reorderRailItemsRelativeTo,
  writeNewRailApps,
  writeRailPreferences,
} from '@adea-ai/workspace-ui/rail-preferences'
import type { WorkspaceView } from '@adea-ai/workspace-ui/workspace-view-toggle'
import {
  appearanceSettingsPlacement,
  currentSettingsHash,
  settingsSectionHash,
  workspaceSettingsSections,
  type SettingsSection,
} from '@adea-ai/workspace-ui/workspace-settings-sections'
import { deviceLocalIdentity } from '@adea-ai/workspace-ui/device-local-workspace'
import { localProfile } from '@adea-ai/workspace-ui/local-profile'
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
import {
  appLibraryNavigationForPreferenceChange,
  appLibraryNavigationForRecovery,
  appLibraryNavigationForRequestedView,
} from '../lib/app-library-navigation'
import { useOptionalTheme } from '@adea-ai/ui/components/theme/lazy'
import {
  paintWorkspaceAccent,
  workspaceAccentRoles,
} from '@adea-ai/app-ui/components/workspace-accent'
import { paintAccentRoles } from '@adea-ai/ui/lib/accent-roles'
import {
  enabledWorkspaceApps,
  orderedWorkspaceApps,
  reorderWorkspaceAppsRelativeTo,
  resolveWorkspaceApp,
  setWorkspaceAppEnabled,
  workspaceApps,
  workspaceFrameLayout,
  type WorkspaceAppId,
} from '@adea-ai/workspace-ui/workspace-apps'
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
import { createDeepLinkAttempts } from '../lib/workspace-deep-link'
import { openThreadSessionWithFallback } from '../lib/workspace-thread-session'
import {
  legacyDirectoryIntentRouteKey,
  normalizeLegacyDirectorySearch,
  resolveLegacyDirectoryIntent,
  stripWorkspaceDeepLinkSearch,
  workspaceSearchKey,
  type LegacyDirectoryIntent,
} from '../lib/workspace-search'
import { createDevWorkspaceNavHost, type DevWorkspaceNavHost } from '../lib/dev-workspace-nav-host'
import { RuntimeResourcesControl } from './runtime-resources-control'
import { NotificationsControl } from './notifications-control'
import type { WorkspaceSearch } from '../start/routes/__root'
import { desktopMacPermissionsService } from '../lib/desktop-permissions'
import { bindDesktopChatPresentation } from '../lib/desktop-chat-presentation'
import {
  isDesktopRuntime,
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
import lazyComponent from './lazy-component'
import { homeOpensOnLaunch, type HomeWidgetId } from '@adea-ai/workspace-ui/home-settings'
import { workspaceSurface } from '../lib/workspace-surface'
import {
  homeAnswer,
  homeApprovalOpen,
  homeData,
  homeRowOpen,
  readHomeDev,
  answerHomeDevApproval,
  type HomeDevSnapshot,
  type HomeOpen,
  stampNeedsYou,
} from '../lib/home-data'
import { readHomeLeadApprovals, type HomeLeadApproval } from '../lib/home-lead'
import {
  leadApprovalChannelSignature,
  leadApprovalChannelsToRead,
  leadApprovalOrder,
  leadApprovalSignatures,
  mergeLeadApprovals,
} from '../lib/home-lead-channels'
import { workspaceHelpLinks, workspaceHelpShortcuts } from './workspace-help'
import type { WorkspaceShellProps } from './workspace-shell'
import { LoadingIndicator } from '@adea-ai/app-ui/components/loading-indicator'
import { LoadingBar } from '@adea-ai/ui/components/ui/progress'
import { WorkspaceEntryLoading } from './workspace-entry-loading'

/**
 * How often an attended window re-reads lead approvals across its active conversations. Each read
 * is one hosted request per conversation, so it runs once a minute and never while the window is
 * hidden or unused: an open window must not spend the hosted database's daily query quota.
 */
const HOME_LEAD_APPROVALS_POLL_MS = 60_000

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
const VersionDialog = __ADEA_DESKTOP_COMPONENTS__
  ? lazyComponent(() => import('./version-dialog').then((module) => module.VersionDialog))
  : () => null

const HomeView = lazyComponent(
  () => import('@adea-ai/workspace-ui/home-view').then((module) => module.HomeView),
  { loading: () => <WorkspaceEntryLoading /> }
)

const AppLibraryPage = lazyComponent(
  () => import('@adea-ai/workspace-ui/app-library-page').then((module) => module.AppLibraryPage),
  { loading: () => <WorkspaceEntryLoading /> }
)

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

const DevWorkspace = lazyComponent(
  () =>
    import('@adea-ai/dev-view').then(
      async ({
        DevWorkspaceEntry,
        createUnavailableDevRuntimeService: createUnavailableDevRuntimeServiceFromView,
      }) => {
        // Fixture mode is DEV-only (`devE2e=preserved`). Reading the fixture
        // workspace behind the build constant lets a production build drop
        // it from the Dev entry chunk instead of shipping dead data.
        const fixtures = import.meta.env.DEV
          ? await import('@adea-ai/dev-view/fixtures/sidebar')
          : undefined
        return (entryProps: {
          fixture: boolean
          runtime?: WorkspacePlatformServices['devRuntime']
          toolbarMount?: HTMLElement
          sidebarActionMount?: HTMLElement
          sidebarOpener?: () => HTMLElement | undefined
          utilityOwner?: SharedDevUtilityOwner
          utilityHostOwnedByShell?: boolean
          deepLinkSelection?: () => { projectId?: string; sessionId?: string } | undefined
          onSelectionChange?: (selection: { projectId: string; sessionId: string | null }) => void
          workspaceNav?: DevWorkspaceNavHost
          pickFolder?: () => Promise<string | null | undefined>
          terminalAgentTools?: ComponentProps<typeof DevWorkspaceEntry>['terminalAgentTools']
          openInEditor?: () => Readonly<{ id: string; label: string }> | undefined
          openInTerminal?: () => Readonly<{ id: string; label: string }> | undefined
          externalOpen?: {
            openerFor(relativePath: string): Readonly<{ id: string; label: string }> | undefined
          }
          openExternalUrl?: (url: string) => Promise<void>
          sessionChat?: DevSessionChatSlots
        }) => {
          const unavailable =
            entryProps.runtime ??
            createUnavailableDevRuntimeServiceFromView({ reason: 'channel_unauthenticated' })
          const runtime = entryProps.fixture
            ? {
                ...unavailable,
                preferenceScope: () => ({
                  accountId: '00000000-0000-4000-8000-000000000001',
                  workspaceId: '00000000-0000-4000-8000-000000000002',
                  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
                }),
              }
            : unavailable
          // #666 render-cost case: a DEV-only URL param scales the fixture
          // workspace so the sidebar can be exercised at 1,000+ rows.
          const fixtureScale =
            import.meta.env.DEV && entryProps.fixture
              ? Number(new URLSearchParams(window.location.search).get('devSidebarScale') ?? '0')
              : 0
          // A value, not a conditional prop: the Dev view reads it from event handlers (split,
          // layout saves), where a ternary prop would create an unowned computation per read.
          const projects =
            import.meta.env.DEV && entryProps.fixture && fixtures
              ? fixtureScale > 1
                ? fixtures.scaleDevFixtureProjects(fixtures.devViewFixtureProjects, fixtureScale)
                : fixtures.devViewFixtureProjects
              : undefined
          return (
            <DevWorkspaceEntry
              projects={projects}
              storage={typeof window === 'undefined' ? undefined : window.localStorage}
              runtime={runtime}
              toolbarMount={entryProps.toolbarMount}
              sidebarActionMount={entryProps.sidebarActionMount}
              sidebarOpener={entryProps.sidebarOpener}
              utilityOwner={entryProps.utilityOwner}
              utilityHostOwnedByShell={entryProps.utilityHostOwnedByShell}
              deepLinkSelection={entryProps.deepLinkSelection}
              onSelectionChange={entryProps.onSelectionChange}
              workspaceNav={entryProps.workspaceNav}
              pickFolder={entryProps.pickFolder}
              {...(entryProps.terminalAgentTools
                ? { terminalAgentTools: entryProps.terminalAgentTools }
                : {})}
              openInEditor={entryProps.openInEditor}
              openInTerminal={entryProps.openInTerminal}
              externalOpen={entryProps.externalOpen}
              openExternalUrl={entryProps.openExternalUrl}
              renderSessionChat={entryProps.sessionChat?.renderSessionChat}
              launchHarnessTerminal={entryProps.sessionChat?.launchHarnessTerminal}
              prepareHarnessTerminal={entryProps.sessionChat?.prepareHarnessTerminal}
              renderFirstRun={entryProps.sessionChat?.renderFirstRun}
              renderOnboarding={entryProps.sessionChat?.renderOnboarding}
              onProjectsListed={entryProps.sessionChat?.onProjectsListed}
            />
          )
        }
      }
    ),
  { loading: () => <WorkspaceEntryLoading /> }
)

const SourceControlView = lazyComponent(
  () =>
    Promise.all([
      import('@adea-ai/dev-view/source-control-app'),
      import('@adea-ai/dev-view/platform'),
    ]).then(
      ([
        { SourceControlApp },
        { createUnavailableDevRuntimeService: createSourceControlRuntime },
      ]) => {
        return (entryProps: {
          runtime?: WorkspacePlatformServices['devRuntime']
          toolbarMount?: HTMLElement
          onOpenDev(): void
          onOpenGitHosting?: () => void
        }) => (
          <SourceControlApp
            runtime={
              entryProps.runtime ??
              createSourceControlRuntime({ reason: 'channel_unauthenticated' })
            }
            toolbarMount={entryProps.toolbarMount}
            onOpenDev={entryProps.onOpenDev}
            onOpenGitHosting={entryProps.onOpenGitHosting}
            hostToaster
          />
        )
      }
    ),
  { loading: () => <WorkspaceEntryLoading /> }
)
// The Design app (canvases in the built-in browser, design MCP servers for agents): its own lazy
// chunk, which carries the browser pane with it.
const DesignView = lazyComponent(
  () =>
    Promise.all([
      import('@adea-ai/dev-view/design-app'),
      import('@adea-ai/dev-view/platform'),
    ]).then(([{ DesignApp }, { createUnavailableDevRuntimeService: createDesignRuntime }]) => {
      return (entryProps: {
        runtime?: WorkspacePlatformServices['devRuntime']
        openExternal?: (url: string) => void
      }) => (
        <DesignApp
          runtime={entryProps.runtime ?? createDesignRuntime({ reason: 'channel_unauthenticated' })}
          openExternal={entryProps.openExternal}
        />
      )
    }),
  { loading: () => <WorkspaceEntryLoading /> }
)
// The Usage app (ccusage estimates across every agent on this Mac): its own lazy chunk.
const UsageView = lazyComponent(
  () =>
    Promise.all([import('@adea-ai/dev-view/usage-app'), import('@adea-ai/dev-view/platform')]).then(
      ([{ UsageApp }, { createUnavailableDevRuntimeService: createUsageRuntime }]) => {
        return (entryProps: {
          runtime?: WorkspacePlatformServices['devRuntime']
          openExternal?: (url: string) => void
          onTurnedOff(): void
        }) => (
          <UsageApp
            runtime={
              entryProps.runtime ?? createUsageRuntime({ reason: 'channel_unauthenticated' })
            }
            openExternal={entryProps.openExternal}
            onTurnedOff={entryProps.onTurnedOff}
          />
        )
      }
    ),
  { loading: () => <WorkspaceEntryLoading /> }
)
const SharedDevUtilityHost = lazyComponent(
  () => import('@adea-ai/dev-view/utility-host').then(({ SharedDevUtilityHost: Host }) => Host),
  { loading: () => null }
)

// Agent and Virtual view's right sidebar: the open conversation's threads.
const AgentThreads = lazyComponent(
  () => import('@adea-ai/workspace-ui/agent-threads').then(({ AgentThreads: Panel }) => Panel),
  { loading: () => null }
)

const ConventionalWorkspace = lazyComponent(
  () =>
    import('./conventional-workspace-entry').then(
      ({ ConventionalWorkspaceEntry }) => ConventionalWorkspaceEntry
    ),
  { loading: () => <WorkspaceEntryLoading /> }
)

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

const SpatialWorkspace = lazyComponent(
  () => import('./workspace-shell').then(({ WorkspaceShell }) => WorkspaceShell),
  { loading: () => <WorkspaceEntryLoading /> }
)

const CharacterDesignerWorkspace = lazyComponent(() =>
  import('./character-designer-entry').then(({ CharacterDesignerEntry }) => CharacterDesignerEntry)
)

const RoomDesignerWorkspace = lazyComponent(
  () => import('./room-designer-entry').then(({ RoomDesignerEntry }) => RoomDesignerEntry),
  { loading: () => <WorkspaceEntryLoading /> }
)

const PluginsDialog = lazyComponent(
  () => import('@adea-ai/workspace-ui/plugins-dialog').then((module) => module.PluginsDialog),
  { ssr: false }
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
  { ssr: false }
)

function WorkspaceBootstrapFailure(props: { retry?: () => void }) {
  return (
    <main class="conventional-workspace conventional-workspace--loading" role="alert">
      <p>Could not open the workspace.</p>
      <Show when={props.retry}>
        <Button type="button" variant="outline" onClick={() => props.retry?.()}>
          Try again
        </Button>
      </Show>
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
          <Alert role="status">
            <AlertDescription>
              {workspacePersistenceProblemMessage(problem())}
              <Show
                when={
                  problem() === 'storage-unavailable' ||
                  problem() === 'storage-read-failed' ||
                  problem() === 'storage-write-failed'
                }
              >
                <p>Continue without saved drafts?</p>
                <Button onClick={() => continueSessionOnly()()}>
                  Continue in session-only mode
                </Button>
              </Show>
            </AlertDescription>
          </Alert>
        )}
      </Show>
      <LoadingBar label="Opening workspace" />
    </main>
  )
}

// Fetch a view's chunk on hover/focus so the switch feels instant. The
// specifiers match the lazy boundaries above, so the module map deduplicates
// a preload that races the mount itself.
function preloadView(nextView: WorkspaceView) {
  if (nextView === 'virtual') void import('./workspace-shell')
  // Destructured, not a bare namespace import: a namespace use keeps every
  // barrel export (the DEV-only fixtures among them) in the production chunk.
  else if (nextView === 'dev')
    void import('@adea-ai/dev-view').then(({ DevWorkspaceEntry }) => DevWorkspaceEntry)
  else void import('./conventional-workspace-entry')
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
      onUpdateWorkspace={async (update) => {
        // A workspace that lives only on this device keeps its look on the device.
        if (props.hosted === false) {
          await deviceLocalIdentity.update(props.workspace.id, update)
          return
        }
        await updateWorkspace.mutateAsync({ update, workspaceId: props.workspace.id })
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
    options?: Readonly<{ signal?: AbortSignal }>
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
  busy: boolean
  /** The hosted page that deletes the signed-in account; omitted where no account cookie exists. */
  deleteAccountHref?: string
  /** The desktop's route to the same page: it opens in the system browser, then checks the outcome. */
  deleteAccount?: DesktopAccountDeletion
  label: string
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

const THREADS_OPEN_STORAGE_KEY = 'adea:agent-threads-open:v1'
/**
 * The toast stack's focus shortcut until the shortcut registry loads, Alt+Shift+T: plain Alt+T
 * fires Dev view's New agent terminal chord. Repeated here because this file may load the Dev
 * package only through its dynamic import; after that the person's own keys apply.
 */
const TOAST_REGION_SHORTCUT = 'alt+shift+t'

/**
 * Agent view's Threads sidebar starts open; a device remembers closing it. A
 * narrow viewport overlays the sidebar on the conversation, so it starts closed.
 */
function readThreadsOpen(): boolean {
  try {
    if (window.matchMedia(AGENT_THREADS_OVERLAY_QUERY).matches) return false
    return window.localStorage.getItem(THREADS_OPEN_STORAGE_KEY) !== '0'
  } catch {
    return true
  }
}

function writeThreadsOpen(open: boolean): void {
  try {
    window.localStorage.setItem(THREADS_OPEN_STORAGE_KEY, open ? '1' : '0')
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
  const position = enabledWorkspaceApps(next).findIndex((app) => app.id === id) + 1
  const moved = position !== enabledWorkspaceApps(previous).findIndex((app) => app.id === id) + 1
  return railMoveAnnouncement(
    workspaceApps.find((app) => app.id === id)?.name ?? id,
    position,
    enabledWorkspaceApps(next).length,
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
    workspaceApps.find((app) => app.id === id)?.name ?? id,
    position,
    ordered.length,
    position !== previousPosition
  )
}

// Rail customization applies the versioned order/hidden preference, keeping
// the active view visible even when it is hidden. Unknown ids preserved by
// the preference (contributions from other builds) never reach the rail.

const ANONYMOUS_BROWSER_OWNER_ID = 'anonymous-browser'

export function WorkspaceNavigation(props: WorkspaceNavigationProps) {
  const identity = () => (props.accountPrincipalId ? props.accountPrincipalId() : null)
  const identityKnown = () => identity() !== undefined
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
  const utilityOwner =
    props.utilityOwner ??
    createSharedDevUtilityOwner(
      utilityRuntime,
      typeof window === 'undefined' ? undefined : window.localStorage
    )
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
  // The composers send on Enter; a person who chose ⌘/Ctrl+Enter in Settings has that applied here.
  onSettled(() => installComposerSendKey())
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
  const persistRailPreferences = (next: RailPreferencesV1) => {
    const requested = requestedAppId()
    const wasLibrary = libraryOpen()
    setRailPreferences(next)
    writeRailPreferences(() => window.localStorage, next)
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
  // The stream lives above view switching: agent/virtual/dev share the query
  // cache, so one subscription keeps every lane's lists fresh instead of
  // reconnecting and replaying on each surface change.
  useWorkspaceEventStream({
    enabled: () => !props.deviceLocal,
    headers: () => props.client.eventStreamHeaders(),
    identity: () => props.accountPrincipalId?.(),
    url: () => {
      const id = props.activeWorkspace?.id
      return id ? props.client.workspaceEventStreamUrl(id) : undefined
    },
    workspaceId: () => props.activeWorkspace?.id,
  })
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
  // Read by every rail button, the top bar and each view branch: resolve it once per change.
  const activeApp = createMemo(() => resolveWorkspaceApp(railPreferences(), requestedAppId()))
  const activeAppId = (): WorkspaceAppId => activeApp()?.id ?? 'agent'
  const libraryOpen = () => currentSearch().app === 'library' || !activeApp()
  // Home is a fixed rail destination, not a rail app: it lays over the Agent view's route.
  const homeOpen = () => currentSearch().app === 'home' && !libraryOpen()
  const surface = () => workspaceSurface({ home: homeOpen(), library: libraryOpen() })
  const view = (): WorkspaceView => activeApp()?.view ?? 'agent'
  const designerActive = () =>
    view() === 'virtual' && (roomDesignerEnabled() || characterDesignerEnabled())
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
  // view put the open conversation's Threads there instead.
  const devUtilitiesVisible = () =>
    contextualUtilitiesAvailable() &&
    view() === 'dev' &&
    !devFocusMode() &&
    !utilityOwner
      .utilityPreferences()
      .some((item) => item.side === 'left' && item.visible && item.fullWidth)
  createEffect(
    () => (contextualUtilitiesAvailable() && view() === 'dev' ? 'dev' : 'workspace'),
    (next) => {
      utilityOwner.setView(next)
    }
  )
  // An app on screen is no longer new.
  createEffect(
    () => (surface() === 'workspace' ? activeAppId() : undefined),
    (shown) => {
      if (shown) markRailApp(shown, false)
    }
  )
  const [threadsOpen, setThreadsOpen] = createSignal(readThreadsOpen())
  // A window narrowed past the overlay width closes Threads rather than covering
  // the conversation; widening it again restores the device's remembered choice.
  const overlayViewport = createMediaQuery(AGENT_THREADS_OVERLAY_QUERY)
  createEffect(
    overlayViewport,
    () => {
      setThreadsOpen(readThreadsOpen())
    },
    { defer: true }
  )
  const toggleThreads = () => {
    const next = !threadsOpen()
    setThreadsOpen(next)
    writeThreadsOpen(next)
  }
  const rightSidebarOpen = () =>
    view() === 'dev' ? utilityOwner.rightUtilityOpen() : threadsOpen()
  const toggleRightSidebar = () =>
    view() === 'dev' ? utilityOwner.toggleRightUtility() : toggleThreads()
  // The main machine's waiting session requests sit at the top of Threads; a
  // closed Threads counts them on its toggle so none waits unseen.
  const relayApprovals = useRelayApprovals(props.services.relayApprovals)
  const approvalRequests = createMemo(() => relayApprovals.approvals().map(relayApprovalRequest))
  const machineRequests = createMemo(() =>
    approvalRequests().filter((request) => request.kind === 'machine')
  )
  const workspaceMachineRequests = (workspaceId: string | undefined) =>
    workspaceId
      ? relayApprovals
          .approvals()
          .filter((request) => request.kind === 'device' && request.workspaceId === workspaceId)
      : []
  const machineApprovalCount = (workspaceId: string) => workspaceMachineRequests(workspaceId).length
  const threadRequests = createMemo(() =>
    approvalRequests().filter((request) => request.kind !== 'machine')
  )
  const spendAlert = useSpendAlert(props.services.spendAlert)
  const memoryProposals = useCortanaMemoryProposals(() => props.services.cortanaMemoryProposals)
  // A browser reads the workspace's history only once the main machine approves it; while Threads
  // is open it says so above every thread. The desktop holds its own keys and never asks.
  const relayAccessRead = createMemo(() => {
    const workspaceId = props.activeWorkspace?.id
    return props.platform === 'web' && threadsOpen() && workspaceId
      ? relaySessionAccess(props.client, workspaceId)
      : undefined
  })
  const relayAccess = useRelayAccess(relayAccessRead)
  // The workspace owner decides a lead's governed effects from Threads; the machine checks again.
  // A workspace this machine serves itself (no account) has one person, its owner: there is no
  // member list to ask Adea for, and the machine's own host checks every decision again.
  const servedByThisMachine = () => {
    const workspaceId = props.activeWorkspace?.id
    return !!workspaceId && props.client.hasLocalAgent(workspaceId)
  }
  const threadsMembers = useWorkspaceMembersQuery(props.client, () =>
    threadsOpen() && !servedByThisMachine() ? props.activeWorkspace?.id : undefined
  )
  const viewerOwnsWorkspace = () => {
    if (servedByThisMachine()) return true
    const userId = props.accountPrincipalId?.()
    return (
      !!userId &&
      threadsMembers.data?.members?.some(
        (member) => member.userId === userId && member.role === 'owner'
      ) === true
    )
  }
  const waitingApprovals = () => (view() !== 'dev' && !threadsOpen() ? threadRequests().length : 0)
  const rightSidebarLabel = () =>
    view() === 'dev'
      ? rightSidebarOpen()
        ? 'Collapse utility sidebar'
        : 'Expand utility sidebar'
      : rightSidebarOpen()
        ? 'Collapse threads'
        : waitingApprovals() > 0
          ? `Expand threads, ${relayApprovalLabel(waitingApprovals())}`
          : 'Expand threads'
  const orderedViews = createMemo(() =>
    enabledWorkspaceApps(railPreferences()).map((app) => app.id)
  )
  // Once the first view has drawn and the window is idle, fetch the code of the other enabled
  // views, so the first switch to each one draws without waiting on its chunk.
  const preloadEnabledViews = () => {
    const views = new Set(enabledWorkspaceApps(railPreferences()).map((app) => app.view))
    if (views.has('agent')) void ConventionalWorkspace.preload()
    if (views.has('virtual')) void SpatialWorkspace.preload()
    if (views.has('dev')) void DevWorkspace.preload()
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
    return props.activeWorkspace?.scene ?? (value === 'work' ? 'work' : 'home')
  }
  const currentCharacter = () =>
    parseSimCharacterValue(currentSearch().character) ?? props.virtualProps.initialCharacter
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
  const applySearch = (patch: Partial<WorkspaceSearch>) => {
    searchNavigation = searchNavigation
      .catch(() => undefined)
      .then(() =>
        navigate({
          search: { ...urlSearch(), ...(search() as WorkspaceSearch), ...patch } as never,
          // Carry the hash through: a search update must not drop a deep link such
          // as `#settings/privacy-data` while the dialog it opened is mounting.
          hash: window.location.hash.replace(/^#/, ''),
          replace: true,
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
    if ((currentSearch().devProject ?? undefined) !== (selection.projectId ?? undefined))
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
  const [legacyDirectoryIntent, setLegacyDirectoryIntent] = createSignal<LegacyDirectoryIntent>()
  const switchToWorkspace = (
    workspace: WorkspaceSummary,
    options: Readonly<{ fromDeepLink?: boolean; isCurrent?: () => boolean }> = {}
  ) => {
    if (!options.fromDeepLink) setLegacyDirectoryIntent(undefined)
    if (workspace.id === props.activeWorkspace?.id) return Promise.resolve(false)
    if (switchingWorkspaceId()) return Promise.resolve(false)
    const authority = selectionAuthority()
    setSwitchingWorkspaceId(workspace.id)
    return Promise.resolve(props.onAuthorizeWorkspace?.(workspace.id))
      .then(() => {
        // The person may have walked away while the switch was authorised.
        if (!isCurrentSelectionAuthority(authority) || (options.isCurrent && !options.isCurrent()))
          return false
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
        deepLinks.release()
        return
      }
      if (requestedWorkspace === activeWorkspaceId) {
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
      if (!workspace || switching) return
      deepLinks.start(workspace.id)
    }
  )

  // The top bar's title slot shows Workspace › Project › Leaf (ADR 0011) in
  // Dev, from its selected project and branch, and Workspace › Conversation in
  // Agent and Virtual, from the mounted sidebar. Every other surface keeps the
  // plain title.
  const [navBreadcrumbs, setNavBreadcrumbs] =
    createSignal<Accessor<readonly WorkspaceBreadcrumb[]>>()
  // Agent view stays mounted behind Virtual, so each keeps its own crumbs: a
  // shared slot would be cleared by Virtual's unmount while Agent shows.
  const [agentBreadcrumbs, setAgentBreadcrumbs] =
    createSignal<Accessor<readonly WorkspaceBreadcrumb[]>>()
  const topBarBreadcrumbs = (): readonly WorkspaceBreadcrumb[] | undefined => {
    const workspace = props.activeWorkspace
    if (libraryOpen() || designerActive() || !workspace) return undefined
    // Dev names nothing here: its session tabs take the slot (the switcher names the workspace).
    if (activeAppId() === 'dev') return undefined
    if (activeAppId() === 'agent') return agentBreadcrumbs()?.()
    if (activeAppId() === 'virtual') return navBreadcrumbs()?.()
    return undefined
  }

  // The workspace switcher in the top bar switches through the same helper the
  // `?workspace=` links use, so a click and a link authorize and reset context
  // identically. The sidebar only reports its breadcrumb path.
  const workspaceHost = breadcrumbHost(navBreadcrumbs, (crumbs) => setNavBreadcrumbs(() => crumbs))
  const agentWorkspaceHost = breadcrumbHost(agentBreadcrumbs, (crumbs) =>
    setAgentBreadcrumbs(() => crumbs)
  )

  const selectedChannelId = useWorkspaceState((state) => state.selectedChannelId)
  const newConversationOpen = useWorkspaceState((state) => state.newConversationOpen)
  const activeSurface = useWorkspaceState((state) => state.activeSurface)
  // Threads follows the conversation Agent view shows: none while a new one is open.
  const threadsChannelId = () =>
    threadsConversationId({
      surface: activeSurface(),
      newConversation: newConversationOpen(),
      selectedChannelId: selectedChannelId(),
    })

  // The Dev sidebar renders the same projects from the same cloud queries,
  // joined with the desktop runtime's local bindings (ADR 0011).
  // The signed-in label is the owner of a new workspace. Guests and unknown identities
  // get no owner, so the creation draft keeps its generic wording.
  const creationOwner = () =>
    props.account.authenticated ? { ownerLabel: props.account.label } : undefined
  const projectShare = createProjectShare()
  const devNavHost = createDevWorkspaceNavHost({
    client: props.client,
    activeWorkspace: () => props.activeWorkspace,
    workspaces: () => orderedWorkspaces(),
    active: () => view() === 'dev',
    onShareProject: projectShare.open,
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
    () => workspaceAccentRoles(props.activeWorkspace?.accent ?? null, theme),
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
  createEffect(settingsOpen, (isOpen) => {
    if (!isOpen) restoredWorkspaceOpener.cancel()
  })

  createEffect(
    () => ({
      activeWorkspace: props.activeWorkspace,
      selected: selectedWorkspaceId(),
      currentScene: (search() as WorkspaceSearch).scene,
    }),
    ({ activeWorkspace, selected, currentScene }) => {
      if (!activeWorkspace) return
      // Reconcile the store with the server-authoritative active workspace. The
      // summary lands asynchronously, so this is a fill-in, not a user switch:
      // `switchWorkspace` resets per-workspace context (drafts, panels, the Dev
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
      if (currentScene !== activeWorkspace.scene) void setScene(activeWorkspace.scene)
    }
  )

  // While Settings is open the address names its section on the canonical
  // `#settings/<section>` link (a retired link is rewritten). Re-writing an
  // already-current hash makes the router re-resolve the route, so only a
  // changed link is written, and each link at most once per open: a write that does not take
  // (a host that drops history calls) must not re-run the router into the same write forever.
  let writtenSettingsHash: string | undefined
  createEffect(
    () => (settingsOpen() ? settingsSectionHash(settingsSection()) : undefined),
    (canonical) => {
      if (canonical === undefined) {
        writtenSettingsHash = undefined
        return
      }
      if (window.location.hash === canonical || writtenSettingsHash === canonical) return
      writtenSettingsHash = canonical
      window.history.replaceState(null, '', canonical)
    }
  )
  // Leaving the settings link (history back) closes a link-opened dialog.
  onSettled(() => {
    // oxlint-disable-next-line unicorn/consistent-function-scoping
    const closeOnLinkExit = () => {
      if (!isSettingsLink(window.location.hash)) setHashSettingsOpen(false)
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
        app:
          id === 'kanban' || id === 'source-control' || id === 'usage' || id === 'design'
            ? id
            : undefined,
      } as never,
      hash: '',
      replace,
    })
  }
  // Focus a runtime session in Dev (the resources sheet's "Go to session").
  // One navigation carries the app switch and the Dev deep-link params, so
  // the request wins over whatever selection the URL held; Dev View resolves
  // it and reports back through `applyDevSelection` like any deep link.
  const openDevSession = (target: { runtimeSessionId: string; projectId?: string }) => {
    const destination = resolveWorkspaceApp(railPreferences(), 'dev')
    if (destination?.id !== 'dev') return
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
        ...(target.projectId !== undefined ? { devProject: target.projectId } : {}),
        devSession: target.runtimeSessionId,
      } as never,
      hash: '',
    })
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
  // Threads opens a lead's or child's session: the host's Octy session view when it has one,
  // otherwise (or if that read fails) the usual Dev deep link.
  const openThreadSession = (runtimeSessionId: string) => {
    void openThreadSessionWithFallback({
      authority: selectionAuthority(),
      isCurrentAuthority: isCurrentSelectionAuthority,
      runtimeSessionId,
      openAgentSession: props.openAgentSession,
      openDevSession,
    })
  }
  // Tasks are listed on the Kanban app only. A search result or link to a Task
  // opens it there; with Kanban turned off the board opens inside Agent view instead.
  const openTaskBoard = () =>
    resolveWorkspaceApp(railPreferences(), 'kanban')?.id === 'kanban'
      ? () => changeApp('kanban')
      : undefined
  // Agent view's conversations; the Kanban app renders the board alone. Once
  // shown it stays mounted, hidden, while another view, Home or the library shows,
  // so switching back does not rebuild the sidebar, transcript and composer.
  const agentShowing = createMemo(
    () =>
      surface() === 'workspace' &&
      view() === 'agent' &&
      !(import.meta.env.DEV && currentSearch().chatE2e === 'visual')
  )
  /** Search asked for from another view: the Agent shell mounts (hidden) to open its palette. */
  const [searchOverView, setSearchOverView] = createSignal(false)
  const agentMounted = createMemo<boolean>(
    (mounted) => mounted === true || agentShowing() || searchOverView()
  )
  // The shell's mode follows the app only while it shows, so leaving Kanban for
  // another view keeps the hidden board instead of rebuilding the Agent surface.
  const taskBoardOnly = createKeptViewMode(agentShowing, () => activeAppId() === 'kanban')
  // A memo, not a conditional prop: the shell reads it from click handlers, where a ternary
  // prop would create an unowned computation on every read.
  const taskBoardOpener = createMemo(() => (taskBoardOnly() ? undefined : openTaskBoard()))
  const agentWorkspace = () => (
    <ConventionalWorkspace
      active={agentShowing}
      restoreFocusRef={sidebarOpener}
      taskBoardOnly={taskBoardOnly()}
      reviewMachineApprovals={(workspaceId) => {
        if (workspaceId !== props.activeWorkspace?.id) return undefined
        const count = machineApprovalCount(workspaceId)
        return count > 0 ? { count, open: () => openSettings('machines') } : undefined
      }}
      client={props.client}
      deepLink={deepLink}
      onConsumeDeepLink={consumeDeepLink}
      onOpenTaskBoard={taskBoardOpener()}
      onOpenProject={openDevProject}
      onOpenSettingsSection={(section) => {
        // Terminal, Code and Appearance live in the Appearance panel: search opens it on that tab.
        const tab = appearancePanelTabForSection(section)
        if (tab) openAppearancePanel(tab)
        return tab !== undefined
      }}
      onBootstrapFallbackChange={setAgentShellBootstrapFallback}
      onViewChange={changeView}
      services={props.services}
      workspaceHost={agentWorkspaceHost}
    />
  )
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
  // 30 s while Home or the notifications sheet is open and every 60 s otherwise (without the pull
  // requests), the hosted lead approvals every 60 s, and neither while the window is unattended.
  const homeWorkspaceId = () => (homeOpen() ? props.activeWorkspace?.id : undefined)
  const homeTasks = useTaskListQuery(props.client, homeWorkspaceId)
  const homeChannels = useChannelListQuery(props.client, () => props.activeWorkspace?.id)
  const [homeDev, setHomeDev] = createSignal<HomeDevSnapshot>()
  const [homeLead, setHomeLead] = createSignal<readonly HomeLeadApproval[]>([])
  const [notificationsOpen, setNotificationsOpen] = createSignal(false)
  // Home's sessions (running, recent) have been read with Home open, and separately its pull
  // requests: each widget draws its rows as its own source lands, not when the slowest does.
  const [homeDevFull, setHomeDevFull] = createSignal(false)
  const [homePullsRead, setHomePullsRead] = createSignal(false)
  // Which conversations the last approvals read covered, so a refetched list the person did not
  // change re-reads nothing, and a message re-reads only the conversation it was posted in.
  let leadCovered: { workspaceId: string; signatures: Map<string, string> } | undefined
  const homeLeadWatch = () => {
    if (!props.activeWorkspace?.id) return undefined
    const channels = settledData(homeChannels)
    // A signature, not the list's identity: every message event refetches the list, and an
    // unchanged list must not read twenty conversations again.
    return [
      props.activeWorkspace.id,
      viewerOwnsWorkspace(),
      channels ? channels.map(leadApprovalChannelSignature).join('\n') : 'unread',
    ].join('\u0001')
  }
  createEffect(homeLeadWatch, (watched) => {
    if (!watched) return
    let cancelled = false
    const read = async (full: boolean) => {
      const workspaceId = props.activeWorkspace?.id
      const channels = settledData(homeChannels)
      // Only the owner decides lead approvals; others see them in the conversation.
      if (!workspaceId || !channels || !viewerOwnsWorkspace()) return
      const covered = leadApprovalSignatures(channels)
      const order = leadApprovalOrder(channels)
      const previousSignatures =
        leadCovered?.workspaceId === workspaceId ? leadCovered.signatures : undefined
      const only = full
        ? new Set(covered.keys())
        : leadApprovalChannelsToRead(channels, previousSignatures)
      let found: HomeLeadApproval[] = []
      try {
        if (only.size > 0)
          found = await readHomeLeadApprovals(props.client, workspaceId, channels, { only })
      } catch {
        return
      }
      if (cancelled) return
      setHomeLead((previous) =>
        // A message in one conversation must not blank the other nineteen.
        mergeLeadApprovals(previous, only, order, found)
      )
      leadCovered = { workspaceId, signatures: covered }
    }
    // A changed list reads only the conversations that changed; the minute-long poll reads
    // them all, so a turn that started waiting with no message is still caught.
    void read(leadCovered?.workspaceId !== props.activeWorkspace?.id)
    const stop = visibleInterval(() => void read(true), HOME_LEAD_APPROVALS_POLL_MS)
    return () => {
      cancelled = true
      stop()
    }
  })
  createEffect(
    // The workspace and whether Home or the notifications show restart the shell's snapshot read.
    () =>
      props.activeWorkspace?.id
        ? [props.activeWorkspace.id, homeOpen(), notificationsOpen()]
        : undefined,
    (watched) => {
      if (!watched) return
      const full = homeOpen()
      let cancelled = false
      const read = async () => {
        try {
          const snapshot = await readHomeDev(utilityRuntime, {
            attentionOnly: !full,
            // Sessions land before the forges answer; the pull requests shown last stay meanwhile.
            onSessions: (sessions) => {
              if (cancelled) return
              setHomeDevFull(true)
              setHomeDev((previous) => ({
                ...sessions,
                pullRequests: previous?.pullRequests,
                targets: new Map([...(previous?.targets ?? []), ...sessions.targets]),
              }))
            },
          })
          if (cancelled) return
          if (full) {
            setHomeDevFull(true)
            setHomePullsRead(true)
          }
          // Closed, only Needs you is refreshed; what Home showed last stays until it opens.
          setHomeDev((previous) =>
            full || !previous
              ? snapshot
              : {
                  ...previous,
                  attention: snapshot.attention,
                  targets: new Map([...previous.targets, ...snapshot.targets]),
                }
          )
        } catch {
          if (cancelled) return
          if (full) {
            setHomeDevFull(true)
            setHomePullsRead(true)
          }
          setHomeDev((previous) => previous ?? { targets: new Map() })
        }
      }
      void read()
      const stop = visibleInterval(read, full || notificationsOpen() ? 30_000 : 60_000)
      return () => {
        cancelled = true
        stop()
      }
    }
  )
  // Usage left: each connected subscription's plan usage, from the desktop shell. It caches for a
  // couple of minutes and answers from its last reading at once, so this poll stays cheap.
  const [homeLimits, setHomeLimits] = createSignal<readonly UsageLimitAccount[]>()
  createEffect(
    () => (homeOpen() ? props.services.usageLimits : undefined),
    (service) => {
      if (!service) return
      let cancelled = false
      const read = () =>
        service
          .read()
          .then((accounts) => !cancelled && setHomeLimits(accounts))
          // A failed first read still ends Usage left's wait: it offers Connect.
          .catch(() => !cancelled && setHomeLimits((previous) => previous ?? []))
      if (pageAttended()) void read()
      const stop = visibleInterval(read, 30_000)
      return () => {
        cancelled = true
        stop()
      }
    }
  )
  // When each Needs you item was first seen here, for the notifications' "how long ago".
  const needsYouFirstSeen = new Map<string, string>()
  const homeLiveData = createMemo(() => {
    const data = homeData({
      limits: homeLimits(),
      dev: homeDev(),
      relay: relayApprovals.approvals(),
      memories: memoryProposals.proposals(),
      tasks: settledData(homeTasks),
      lead: homeLead(),
      spend: spendAlert.notice(),
    })
    return { ...data, approvals: stampNeedsYou(data.approvals ?? [], needsYouFirstSeen) }
  })
  /** Which Home widgets still wait on their own first read; the rest draw at once. */
  const homePending = createMemo((): HomeWidgetId[] => {
    const waiting: HomeWidgetId[] = []
    if (!homeDev()) waiting.push('needs-you')
    if (!homeDevFull()) waiting.push('running', 'recent')
    if (!homePullsRead()) waiting.push('pull-requests')
    if (props.services.usageLimits && homeLimits() === undefined) waiting.push('usage')
    if (props.activeWorkspace?.id && homeTasks.isPending) waiting.push('tasks')
    return waiting
  })
  /** Home's Needs you and the top bar's notifications: one list. */
  const needsYou = () => homeLiveData().approvals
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
    } else if (target.kind === 'task')
      void navigate({
        search: {
          ...stripWorkspaceDeepLinkSearch(currentSearch()),
          view: 'agent',
          app: 'kanban',
          task: target.taskId,
        } as never,
        hash: '',
      })
    else if (target.kind === 'channel')
      void navigate({
        search: {
          ...stripWorkspaceDeepLinkSearch(currentSearch()),
          view: 'agent',
          app: undefined,
          channel: target.channelId,
        } as never,
        hash: '',
      })
    else {
      changeApp('agent')
      setThreadsOpen(true)
    }
  }
  const answerHome = (approvalId: string, choiceId: string) => {
    const answer = homeAnswer(approvalId, choiceId, homeLead(), homeDev())
    if (answer?.kind === 'harness') {
      // Gone from the list at once; a refusal (it expired, the run ended) leaves it gone, and a
      // request still waiting comes back on the next read.
      const { item, decision } = answer
      setHomeDev((previous) =>
        previous
          ? {
              ...previous,
              attention: previous.attention?.filter((entry) => entry.id !== item.id),
            }
          : previous
      )
      void answerHomeDevApproval(utilityRuntime, item, decision).catch(() => undefined)
    } else if (answer?.kind === 'lead') {
      const workspaceId = props.activeWorkspace?.id
      if (!workspaceId) return
      const { approval, decision } = answer
      setHomeLead((list) => list.filter((item) => item !== approval))
      void props.client
        .answerLeadApproval(workspaceId, {
          dispatchId: approval.dispatchId,
          approvalId: approval.approvalId,
          effectDigest: approval.effectDigest,
          decision,
        })
        .catch(() => setHomeLead((list) => [...list, approval]))
    } else if (answer?.kind === 'relay')
      void (answer.approve ? relayApprovals.approve : relayApprovals.deny)(answer.requestId)
    else if (answer?.kind === 'memory') {
      const proposal = memoryProposals
        .proposals()
        .find((candidate) => candidate.record.proposal.proposal_id === answer.proposalId)
      if (proposal) void memoryProposals.decide(proposal, answer.decision)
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
  // Virtual view is kept too, once shown, like Agent view: while another view shows it waits
  // hidden with its scene and map unmounted, so returning draws the scene without rebuilding or
  // restyling the sidebar's hundreds of conversation rows.
  const virtualShowing = createMemo(
    () => surface() === 'workspace' && view() === 'virtual' && !designerActive()
  )
  const virtualMounted = createMemo<boolean>((mounted) => mounted === true || virtualShowing())
  const spatialWorkspace = () => (
    <SpatialWorkspace
      {...props.virtualProps}
      initialCharacter={currentCharacter()}
      restoreFocusRef={sidebarOpener}
      apiClient={props.client}
      initialScene={scene()}
      onOpenRoomDesigner={() => setRoomDesignerRoute(true)}
      onWorkspaceViewChange={changeView}
      services={props.services}
      showing={virtualShowing()}
      workspaceHost={workspaceHost}
      workspaceView={view()}
      onSignIn={props.account.onSignIn}
    />
  )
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
  // A new workspace needs a name; the switcher and Settings share one dialog,
  // and the new workspace becomes the active one.
  const createNamedWorkspace = async (name: string) => {
    const authority = selectionAuthority()
    const result = await createWorkspace.mutateAsync({
      // A fresh key per attempt: a retry after a failure is a new request,
      // while a network replay of this one stays a single create.
      idempotencyKey: globalThis.crypto.randomUUID(),
      name,
      scene: 'home',
    })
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
    if (resolveWorkspaceApp(railPreferences(), 'agent')?.id !== 'agent') {
      setLibrarySearchRequest((request) => request + 1)
      openAppLibrary()
      return
    }
    // The palette belongs to the Agent shell but opens over the view on show (Dev, Home, Usage):
    // a shell not mounted yet mounts hidden to take the request, and only a result that lives in
    // Agent view switches to it.
    if (!agentShowing()) setSearchOverView(true)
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
      }),
    (navigation) => {
      if (navigation.kind === 'open-library') openAppLibrary(navigation.replace)
      else if (navigation.kind === 'open-app') changeApp(navigation.appId, navigation.replace)
    }
  )
  // Settings never waits on a workspace: with none reachable it opens on a local placeholder, so
  // Appearance, Account and the rest of the device-local sections work with no account or cloud.
  const settingsOnDevice = () => props.deviceLocal === true || !props.activeWorkspace
  // A hosted save refreshes the workspace list, but the host's activeWorkspace is the bootstrap
  // snapshot, so Settings kept the old icon (and version) while the top bar showed the new one.
  // The listed copy of the same workspace is the fresh one.
  const settingsWorkspace = () => {
    if (settingsOnDevice())
      return deviceLocalIdentity.apply(props.activeWorkspace ?? unreachableWorkspace)
    const active = props.activeWorkspace!
    const listed = orderedWorkspaces().find(({ id }) => id === active.id)
    return listed && listed.version >= active.version ? listed : active
  }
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
              accountAuthenticated={props.account.authenticated}
              accountLabel={props.account.label}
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
  const settingsConfig: ApplicationSettingsConfig = {
    sections: workspaceSettingsSections({
      workspaceName: () => props.activeWorkspace?.name ?? '',
      machineApprovalCount: () => workspaceMachineRequests(settingsWorkspace()?.id).length,
      render: settingsSectionPanel,
      voice: () => props.services.voice,
    }),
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
      if (!appearancePanelTabForSection(id)) lastRealSettingsSection = id
      setSettingsSection(id)
    },
  }
  // Search, Settings and the sidebar chords are the framework's. A person's own keys for one (Settings
  // › Keyboard shortcuts) are passed on to it, and the labels that name them follow.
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
        if (event.defaultPrevented || event.repeat) return
        if (module.matchShortcut(event, 'app.help')) {
          event.preventDefault()
          appCommands?.openHelp()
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
      authenticated={props.account.authenticated}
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
        // The profile photo from Settings › Account stays on this device, and the rail shows it
        // signed in or not: ADEA needs no account.
        avatarSrc: localProfile().photo || undefined,
        busy: props.account.busy,
        // The menu is the path to Settings: warm its panels when the user reaches for it.
        onIntent: () => preloadPanel('settings'),
        settingsShortcut: shortcuts()
          ? appChordCaps('app.settings', []).join(detectShortcutPlatform() === 'mac' ? '' : '+')
          : settingsShortcutLabel(detectShortcutPlatform()),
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
        search: true,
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
          onAnswer={answerHome}
          onOpenItem={(id) => openHomeTarget(homeApprovalOpen(id, homeDev(), homeLead()))}
          onOpenChange={setNotificationsOpen}
        />
      )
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
      if (resolveWorkspaceApp(railPreferences(), nextView)?.id === nextView) preloadView(nextView)
    },
    onPanelIntent: preloadPanel,
    reorder: {
      onDrop: (id, targetId, position) => {
        const previous = railPreferences()
        const next = reorderRailItemsRelativeTo(previous, id, targetId, position)
        persistRailPreferences(next)
        return railMoveAnnouncementFor(id, previous, next)
      },
      onMove: (id, direction) => {
        const previous = railPreferences()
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
    // The global rail's content scrolls once its labels grow at large text
    // sizes. Keep that scroll region itself keyboard-focusable, as the
    // scrollable-region rule requires even while a modal inerts its rows.
    document
      .querySelector<HTMLElement>('[data-slot="shell-rail-content"]')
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
      viewLandmark={view() === 'dev' ? 'dev-center' : 'workspace-main'}
      navigation={topBar.navigation}
      workspace={topBar.workspace}
      title={topBar.title}
      actions={topBar.actions}
      content={
        <>
          <Show when={Object.keys(persistenceStatus().conflicts).length > 0}>
            <Alert role="status">
              <AlertDescription>
                Draft edited in several tabs. Newest is shown; older copies are below.
                <div>
                  <For each={Object.entries(persistenceStatus().conflicts)}>
                    {([channelId, candidates]) => (
                      <details>
                        <summary>Preserved drafts for channel {channelId}</summary>
                        <For each={candidates}>{(candidate) => <pre>{candidate.value}</pre>}</For>
                      </details>
                    )}
                  </For>
                </div>
              </AlertDescription>
            </Alert>
          </Show>
          <Portal>
            <Toaster position="bottom-right" shortcut={toastRegionShortcut()} />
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
            >
              <div class="workspace-contextual-utility-frame__view">
                {/* Each view loads behind its own boundary: a view that suspends (its code
                    loading the first time it opens) shows its own fallback, and never takes a
                    kept-alive view out of the document, which would reset its scroll. */}
                <Show when={agentMounted()}>
                  <div
                    class="workspace-view-keepalive"
                    data-kept-hidden={agentShowing() ? undefined : ''}
                  >
                    <Loading fallback={<WorkspaceEntryLoading />}>{agentWorkspace()}</Loading>
                  </div>
                </Show>
                <Show when={virtualMounted()}>
                  <div
                    class="workspace-view-keepalive"
                    data-kept-hidden={virtualShowing() ? undefined : ''}
                  >
                    <Loading fallback={<WorkspaceEntryLoading />}>{spatialWorkspace()}</Loading>
                  </div>
                </Show>
                <Loading fallback={<WorkspaceEntryLoading />}>
                  <Show when={surface() === 'home'}>
                    <HomeView
                      data={homeLiveData()}
                      pending={homePending()}
                      storageScope={props.activeWorkspace?.id}
                      userName={
                        props.account.authenticated ? homeFirstName(props.account.label) : undefined
                      }
                      onAnswer={answerHome}
                      onOpenApproval={(id) =>
                        openHomeTarget(homeApprovalOpen(id, homeDev(), homeLead()))
                      }
                      onOpenRow={(widget, id) => openHomeTarget(homeRowOpen(widget, id, homeDev()))}
                      onOpenApp={(destination) => {
                        if (destination === 'providers') {
                          openSettings('machine-providers')
                          return
                        }
                        const id =
                          destination === 'inbox'
                            ? 'agent'
                            : destination === 'sessions'
                              ? 'dev'
                              : destination
                        // An app that is not in the rail cannot open: offer it in the App Library.
                        if (resolveWorkspaceApp(railPreferences(), id)?.id === id) changeApp(id)
                        else openAppLibrary()
                      }}
                    />
                  </Show>
                  <Show
                    when={surface() === 'workspace'}
                    fallback={
                      <Show when={surface() === 'library'}>
                        <AppLibraryPage
                          focusSearchRequest={librarySearchRequest()}
                          focusSearchRequestHandled={librarySearchRequestHandled()}
                          onFocusSearchRequestHandled={(request) =>
                            setLibrarySearchRequestHandled((handled) => Math.max(handled, request))
                          }
                          preferences={railPreferences()}
                          search={librarySearch()}
                          onSearchChange={setLibrarySearch}
                          enabledOnly={libraryEnabledOnly()}
                          onEnabledOnlyChange={setLibraryEnabledOnly}
                          onReorder={(id, targetId, position) => {
                            const previous = railPreferences()
                            const next = reorderWorkspaceAppsRelativeTo(
                              previous,
                              id,
                              targetId,
                              position
                            )
                            if (next !== previous) persistRailPreferences(next)
                            return appLibraryMoveAnnouncementFor(id, previous, next)
                          }}
                          onSetEnabled={(id, enabled) => {
                            persistRailPreferences(
                              setWorkspaceAppEnabled(railPreferences(), id, enabled)
                            )
                            markRailApp(id, enabled)
                            // Turning Usage off in the library also clears its saved results.
                            if (id === 'usage' && !enabled && utilityRuntime)
                              void import('@adea-ai/dev-view/usage-app').then(({ turnOffUsage }) =>
                                turnOffUsage(utilityRuntime)
                              )
                          }}
                          onOpen={(id) => changeApp(id)}
                          onReset={() => persistRailPreferences(defaultRailPreferences)}
                          cortanaAddOn={props.services.cortanaAddOn}
                        />
                      </Show>
                    }
                  >
                    <Show
                      when={view() !== 'dev'}
                      fallback={
                        <Show when={toolbarMount()} fallback={<WorkspaceEntryLoading />}>
                          {(mount) => (
                            <Show
                              when={
                                activeAppId() === 'source-control' ||
                                activeAppId() === 'usage' ||
                                activeAppId() === 'design'
                              }
                              fallback={
                                <Show
                                  when={props.remoteDevActive?.()}
                                  fallback={
                                    <DevWorkspace
                                      fixture={
                                        import.meta.env.DEV &&
                                        Reflect.get(currentSearch(), 'devE2e') === 'preserved'
                                      }
                                      runtime={utilityRuntime}
                                      toolbarMount={mount()}
                                      sidebarActionMount={sidebarActionMount()}
                                      sidebarOpener={sidebarOpener}
                                      utilityOwner={utilityOwner}
                                      utilityHostOwnedByShell
                                      deepLinkSelection={devDeepLinkSelection}
                                      onSelectionChange={applyDevSelection}
                                      workspaceNav={devNavHost}
                                      pickFolder={pickFolder}
                                      terminalAgentTools={terminalAgentTools()}
                                      openInEditor={openInEditor}
                                      openInTerminal={openInTerminal}
                                      externalOpen={externalOpen}
                                      openExternalUrl={openExternal}
                                      sessionChat={props.devSessionChat}
                                    />
                                  }
                                >
                                  {props.remoteDevEntry?.()}
                                </Show>
                              }
                            >
                              <Show
                                when={activeAppId() === 'usage'}
                                fallback={
                                  <Show
                                    when={activeAppId() === 'design'}
                                    fallback={
                                      <SourceControlView
                                        runtime={utilityRuntime}
                                        toolbarMount={mount()}
                                        onOpenDev={() => changeApp('dev')}
                                        onOpenGitHosting={() => openSettings('workspace-overrides')}
                                      />
                                    }
                                  >
                                    <DesignView
                                      runtime={utilityRuntime}
                                      openExternal={openExternal}
                                    />
                                  </Show>
                                }
                              >
                                <UsageView
                                  runtime={utilityRuntime}
                                  openExternal={openExternal}
                                  onTurnedOff={() => {
                                    persistRailPreferences(
                                      setWorkspaceAppEnabled(railPreferences(), 'usage', false)
                                    )
                                    openAppLibrary(true)
                                  }}
                                />
                              </Show>
                            </Show>
                          )}
                        </Show>
                      }
                    >
                      <Show
                        when={view() === 'virtual'}
                        fallback={
                          <Show when={import.meta.env.DEV && currentSearch().chatE2e === 'visual'}>
                            <ChatVisualFixture state={chatVisualState()} />
                          </Show>
                        }
                      >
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
                              />
                            }
                          >
                            <CharacterDesignerWorkspace
                              client={props.client}
                              initialCharacter={currentCharacter()}
                              onClose={() => changeApp('virtual')}
                            />
                          </Show>
                        </Show>
                      </Show>
                    </Show>
                  </Show>
                </Loading>
              </div>
              <Show when={devUtilitiesVisible() && utilityOwner.rightUtilityOpen()}>
                <SharedDevUtilityHost
                  owner={utilityOwner}
                  restoreFocusRef={utilityOpener}
                  onOpenSession={openDevSession}
                />
              </Show>
              <Show
                when={
                  contextualUtilitiesAvailable() &&
                  view() !== 'dev' &&
                  activeAppId() !== 'kanban' &&
                  threadsOpen()
                }
              >
                <AgentThreads
                  client={props.client}
                  workspaceId={props.activeWorkspace?.id}
                  channelId={threadsChannelId()}
                  spendAlert={
                    props.services.spendAlert
                      ? { notice: spendAlert.notice(), onDismiss: spendAlert.dismiss }
                      : undefined
                  }
                  approvals={
                    props.services.relayApprovals
                      ? {
                          requests: threadRequests(),
                          onApprove: relayApprovals.approve,
                          onDeny: relayApprovals.deny,
                        }
                      : undefined
                  }
                  memoryProposals={
                    props.services.cortanaMemoryProposals
                      ? {
                          proposals: memoryProposals.proposals(),
                          onDecide: memoryProposals.decide,
                          onReconcile: memoryProposals.reconcile,
                        }
                      : undefined
                  }
                  isOwner={viewerOwnsWorkspace()}
                  access={{
                    state: relayAccess(),
                    onReview: () => openSettings('machines'),
                  }}
                  onOpenSession={
                    resolveWorkspaceApp(railPreferences(), 'dev')?.id === 'dev'
                      ? (runtimeSessionId) => openThreadSession(runtimeSessionId)
                      : undefined
                  }
                  onClose={() => {
                    toggleThreads()
                    utilityOpener()?.focus()
                  }}
                />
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
                  : openSettings(entry.section)
              }
            />
          </Show>
          <Show when={creatingWorkspace()}>
            <CreateWorkspaceDialog
              busy={createWorkspace.isPending}
              context={creationOwner()}
              onClose={() => setCreatingWorkspace(false)}
              onCreate={createNamedWorkspace}
              open
            />
          </Show>
          {/* Both dialogs mount only when their panel opens: an always-mounted
              lazyComponent fetches its chunk at startup, which silently defeats
              the code split these boundaries exist to create. */}
          <Show when={globalPanel() === 'plugins' && props.activeWorkspace}>
            <PluginsDialog
              open
              onClose={() => workspaceStore.getState().setGlobalPanel(null)}
              provider={props.services.plugins}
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
