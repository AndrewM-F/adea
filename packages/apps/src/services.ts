/**
 * The services built-in apps read from their host. Declared here, once, by augmenting the SDK's
 * `AppServices`; the shell fills them (apps/web workspace-navigation.tsx `appHostFor`).
 */
import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { HqSceneId } from '@adea-ai/app-core'
import type { AppHost } from '@adea-ai/app-sdk/host'
import type { DevWorkspaceEntryProps } from '@adea-ai/dev-view'
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import type { SharedDevUtilityHost } from '@adea-ai/dev-view/utility-host'
import type { SceneStartPosition } from '@adea-ai/spatial'
import type { SimSceneEntity } from '@adea-ai/spatial/sim-bridge'
import type { AgentTasks } from '@adea-ai/workspace-ui/agent-tasks'
import type { AppLibraryPageProps } from '@adea-ai/workspace-ui/app-library-page'
import type {
  ConventionalWorkspaceShell,
  LeadApprovalAuthority,
  WorkspaceNavHost,
} from '@adea-ai/workspace-ui/conventional-workspace-shell'
import type { HomeData, HomeDestination } from '@adea-ai/workspace-ui/home-view'
import type { WorkspacePlatformServices } from '@adea-ai/workspace-ui/platform'
import type { WorkspaceView } from '@adea-ai/workspace-ui/workspace-view-toggle'
import type { ComponentProps, JSX } from '@solidjs/web'
import type { Component } from 'solid-js'

/**
 * What the shell gives the Dev app besides the runtime: the shell-owned pieces the Dev workspace
 * shares with the rest of the frame (the utility owner, the URL's deep link, the cloud sidebar,
 * the desktop's pickers and openers, the chat slots). Fields the shell changes are getters, so the
 * view tracks them.
 */
export type DevWorkspaceService = Readonly<{
  /** The DEV-only fixture workspace (`devE2e=preserved`); always false in production. */
  fixture: boolean
  /** The Dev workspace's props that come from the shell. */
  entry: Pick<
    DevWorkspaceEntryProps,
    | 'sidebarActionMount'
    | 'sidebarOpener'
    | 'utilityOwner'
    | 'utilityHostOwnedByShell'
    | 'deepLinkSelection'
    | 'onSelectionChange'
    | 'workspaceNav'
    | 'pickFolder'
    | 'terminalAgentTools'
    | 'openInEditor'
    | 'openInTerminal'
    | 'openInNewWindow'
    | 'externalOpen'
    | 'openExternalUrl'
    | 'renderSessionChat'
    | 'renderAgentPane'
    | 'launchHarnessTerminal'
    | 'prepareHarnessTerminal'
    | 'renderFirstRun'
    | 'renderOnboarding'
    | 'onProjectsListed'
  >
  /** Dev's right utilities: the shell's shared utility host, which Dev's sidebar toggle opens. */
  utilities: ComponentProps<typeof SharedDevUtilityHost>
}>

/**
 * What the shell gives the Agent app (and Kanban, its board mode): the Agent workspace's props that
 * come from the frame. Getters for what the shell changes.
 */
export type AgentWorkspaceService = Readonly<{
  entry: Pick<
    ComponentProps<typeof ConventionalWorkspaceShell>,
    | 'restoreFocusRef'
    | 'reviewMachineApprovals'
    | 'deepLink'
    | 'onConsumeDeepLink'
    | 'onConversationShown'
    | 'onOpenProject'
    | 'onOpenSettingsSection'
    | 'onBootstrapFallbackChange'
    | 'onViewChange'
    | 'roamRoute'
    | 'services'
    | 'workspaceHost'
  > &
    Readonly<{
      /** Who decides the approvals lead turns wait on, for the conversations (#448). */
      leadApprovals?: LeadApprovalAuthority
    }>
}>

/** The Virtual view's props: the route's (scene, character, camera) and the frame's. */
export type WorkspaceShellProps = {
  apiClient?: AgentHqApiClient
  restoreFocusRef?: () => HTMLElement | undefined
  initialScene: HqSceneId
  initialCharacter: string
  startPosition?: SceneStartPosition
  cameraViewMode?: 'perspective' | 'orthographic'
  onWorkspaceViewChange?: (view: WorkspaceView) => void
  onOpenRoomDesigner?: () => void
  workspaceView?: WorkspaceView
  services?: WorkspacePlatformServices
  /** The frame's workspace switching for the contextual sidebar's accordion. */
  workspaceHost?: WorkspaceNavHost
  /** Starts sign-in, for the Agent Sim's signed-out notice. */
  onSignIn?: () => void
}

/** The hosted Agent Sim's props, as the Virtual view's scene viewport gives them. */
export type VirtualSimProps = {
  client?: AgentHqApiClient
  scene?: HqSceneId
  character?: string
  /** The workspace map's scene, fed to the running engine (docs/specs/sim-bridge-scene.md). */
  workspaceScene?: () =>
    | Readonly<{ workspaceId: string; entities: readonly SimSceneEntity[] }>
    | undefined
  onSignIn?: () => void
}

/** What the shell gives the Virtual app: its props, and the hosted Agent Sim the designers share. */
export type VirtualWorkspaceService = Readonly<{
  shell: WorkspaceShellProps
  Sim: Component<VirtualSimProps>
}>

/**
 * What the shell gives Home and the built-in widgets: what Home shows (read by the shell from the
 * dev runtime, the lead and the forges), where a click goes, and the host each app's widget runs
 * under. Fields the shell changes are getters, so the widgets track them.
 */
export type HomeService = Readonly<{
  /** What the widgets show; a missing list draws that widget's empty state. */
  data: HomeData | undefined
  /** Widgets whose own data is still on its way: they draw placeholder rows. */
  pending: readonly string[]
  /** The signed-in person's first name, for the greeting. */
  userName: string | undefined
  /** Keeps reminders apart per workspace; omitted, they are shared on this device. */
  storageScope: string | undefined
  answer(approvalId: string, choiceId: string): void
  openApproval(approvalId: string): void
  openRow(widget: string, rowId: string): void
  open(destination: HomeDestination): void
  /** What still has to be set up, above the widgets. */
  setup: (() => JSX.Element) | undefined
  /** The host an app's widget runs under (its own host, as in its views). */
  hostFor(appId: string): AppHost | undefined
}>

/**
 * The App Library's shell wiring: the rail preferences it edits, the shell-owned search and
 * filter, and the desktop's add-on and app package services. Open goes through the host.
 */
export type AppLibraryService = Omit<AppLibraryPageProps, 'onOpen'>

/** What Settings needs from the shell: the panel of each page Adea draws itself. */
export type SettingsService = Readonly<{
  renderPage(page: string): JSX.Element
}>

declare module '@adea-ai/app-sdk/host' {
  interface AppServices {
    /** Home's data and wiring (built-in Home and its widgets only). */
    home: HomeService
    /** The App Library's wiring (built-in App Library only). */
    appLibrary: AppLibraryService
    /** The panels of Adea's own Settings pages (built-in apps' pages only). */
    settings: SettingsService
    /** Projects, terminals, files and harnesses on this machine (desktop only). */
    devRuntime: DevRuntimeService
    /** The Dev app's shell wiring (built-in Dev only). */
    devWorkspace: DevWorkspaceService
    /** The Agent app's shell wiring (built-in Agent and Kanban only). */
    agentWorkspace: AgentWorkspaceService
    /** The open conversation's Tasks, beside Agent and Virtual (built-in only). */
    agentTasks: ComponentProps<typeof AgentTasks>
    /** The Virtual app's shell wiring (built-in Virtual only). */
    virtualWorkspace: VirtualWorkspaceService
  }
}

export type { DevRuntimeService }
