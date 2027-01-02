import type { OctyRulesService } from './octy-rules-model'

export type { OctyRule, OctyRuleDraft, OctyRulesAgent, OctyRulesService } from './octy-rules-model'
import type { WindowOpacityChoice } from './window-opacity'
import type { AppPackagesLibraryService } from './app-packages'
import type { CortanaAddOnLibraryService, CortanaMemoryProposalService } from './cortana-add-on'
import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { AgentHqModelConnectionsClient } from '@adea-ai/api-client/model-connections'
import type { SyncedSnapshot } from '@adea-ai/api-client/synced-library'
import type { UpdateChannel } from '@adea-ai/app-framework/release-version'
import type { UpdateChannelService } from '@adea-ai/app-framework/update-adapter'
import type { VoiceClient } from '@adea-ai/app-framework/voice'
import type { AppIconVariant } from '@adea-ai/app-ui/lib/app-icon'
import { DEFAULT_SANDBOX_HARNESSES, type SandboxSource } from '@adea-ai/types/sandbox-preferences'
import {
  defaultNotificationPreferences,
  type AgentNotificationChoices,
  type CompletionSound,
  type QuietHours,
} from '@adea-ai/types/notification-preferences'
import type {
  MigrationSnapshotSection,
  WorkspaceMemoryEntry,
  WorkspaceMemorySnapshot,
} from '@adea-ai/types'
import type { ExecutionMode } from '@adea-ai/types/execution-mode'
import type { RoamConnection, RoamHostAction, RoamHostStatus, RoamOps } from '@adea-ai/types/roam'
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import type { HarnessInstallPort } from '@adea-ai/dev-view/harness-install'
import type {
  CredentialRef,
  HarnessAccountFamily,
  HarnessAccountProfile,
  WorkspaceConnections,
} from '@adea-ai/types/dev-runtime'

export type PrivateContentResolver = Readonly<{
  health?(
    workspaceId: string
  ): Promise<
    Readonly<{ available: boolean; currentKeyVersion: number; rotationInProgress: boolean }>
  >
  read(input: Readonly<{ contentId: string; workspaceId: string }>): Promise<
    Readonly<{
      plaintext: string
    }>
  >
  search?(input: Readonly<{ limit?: number; query: string; workspaceId: string }>): Promise<
    readonly Readonly<{
      contentId: string
      contentType: 'message_body' | 'private_field' | 'task_input' | 'task_objective'
      messageId?: string
      snippet: string
      taskId?: string
    }>[]
  >
}>

/** A member's session asking the main machine for the workspace's keys. */
export type RelayApprovalRequest = Readonly<{
  workspaceId?: string
  requestId: string
  /**
   * `device` when another of the member's machines asks, `session` for a browser or phone, and
   * `control` when an approved device or session first asks to control this machine.
   */
  kind: 'device' | 'session' | 'control'
  /** The member who asked, as Adea names them; the fingerprints are what prove the key. */
  memberName: string
  /** Whether the member is this machine's own person. */
  isSelf: boolean
  /**
   * `commands` runs work on the workspace's machines; `own` only on computers the asking member
   * connects; `content` only reads history.
   */
  access: 'commands' | 'own' | 'content'
  /** The session's or machine's own name for itself, such as a browser and platform. */
  label: string
  /** Must match the code the session or machine shows. */
  sessionFingerprint: string
  /** The session shows this machine's code, for its person to match. */
  deviceFingerprint: string
  requestedAt: string
}>

export type RelayPendingEnrollment = Readonly<{
  code: string
  expiresAt: string
  denied?: true
  deviceId?: string
  /**
   * The devices that can approve it now, by name, with whether each is online (absent from an
   * older Adea); the list is absent from an older desktop.
   */
  approvers?: readonly Readonly<{
    deviceId: string
    name: string
    online?: boolean
    lastSeenAt?: string
  }>[]
}>

/** This computer as the workspace's machine list names it. */
export type RelayThisDevice = Readonly<{ runtimeNodeId: string; deviceId: string }>

/** Whether the workspace has a recovery key, and whether this machine can make (or replace) it. */
export type RelayRecoveryKeyStatus = Readonly<{
  present: boolean
  createdAt?: string
  canCreate: boolean
}>

/**
 * A new recovery key's code, shown once; or why none was made: `not_manager`, `not_owner`,
 * `outdated` (a machine must update first), `too_many_managers`, `refused`, `not_running`.
 */
export type RelayRecoveryKeyCreation = Readonly<{ code: string }> | string

/**
 * Why a change to who manages the workspace's devices was not made, or `done`: `not_manager` (this
 * machine does not manage them), `last_manager` (one must stay), `not_owner` (only the owner's own
 * full-access machines manage), `outdated` (a machine must update before a second manager),
 * `unknown_device`, `refused`, `not_running`.
 */
export type RelayDeviceChangeResult = string

/**
 * The one question the workspace's first machine asks: which of the person's other machines manage
 * its devices beside it. `outdated` lists the machines that must update first.
 */
export type RelayManagerChoice = Readonly<{
  candidates: readonly Readonly<{ deviceId: string; approvedAt: string }>[]
  outdated: readonly Readonly<{
    deviceId: string
    displayName: string | null
    softwareVersion: string | null
  }>[]
}>

/** The desktop's pending machine enrollment, and the approvals waiting on this machine. */
export type RelayApprovalService = Readonly<{
  /** The requests waiting for this machine's person, oldest first. */
  list(): Promise<readonly RelayApprovalRequest[]>
  /** Approves or denies one request. */
  answer(requestId: string, approve: boolean): Promise<void>
  pendingEnrollment?(workspaceId: string): Promise<RelayPendingEnrollment | null>
  /**
   * This computer among the workspace's machines: its runtime node id and relay device id, from its
   * pairing. Null while it is not paired for the workspace.
   */
  thisDevice?(workspaceId: string): Promise<RelayThisDevice | null>
  retryEnrollment?(workspaceId: string): Promise<boolean>
  /** On a machine that manages the workspace: makes another machine a manager, or stops one. */
  setDeviceManager?(
    workspaceId: string,
    deviceId: string,
    manage: boolean
  ): Promise<RelayDeviceChangeResult>
  /** On a machine that manages the workspace: revokes another machine's key. */
  revokeDevice?(workspaceId: string, deviceId: string): Promise<RelayDeviceChangeResult>
  /** On the workspace's first machine, once: the machines it offers as managers; null otherwise. */
  managerChoice?(workspaceId: string): Promise<RelayManagerChoice | null>
  /** The person's answer to `managerChoice` (an empty list keeps one manager). */
  chooseManagers?(
    workspaceId: string,
    deviceIds: readonly string[]
  ): Promise<RelayDeviceChangeResult>
  /** Whether the workspace has a recovery key; null when this machine cannot say. */
  recoveryKeyStatus?(workspaceId: string): Promise<RelayRecoveryKeyStatus | null>
  /** On a manager machine of the owner: makes a recovery key and returns its code once. */
  createRecoveryKey?(workspaceId: string): Promise<RelayRecoveryKeyCreation>
  /**
   * On a machine waiting for approval: approves it with the recovery key its person typed.
   * `approved` (or `manager`), else why not: `invalid`, `no_match`, `not_owner`, `unavailable`,
   * `refused`, `not_running`.
   */
  useRecoveryKey?(workspaceId: string, code: string): Promise<string>
}>

/**
 * Desktop-only: the app window's own relay session, approved by the machine it runs on when that
 * machine manages the workspace, without a second screen. The window registers its session's
 * fingerprint; once approved, the answer carries the workspace key's fingerprint for the window to
 * pin (the field name predates managers).
 */
export type SelfRelaySessionService = Readonly<{
  register(sessionFingerprint: string): Promise<Readonly<{ primaryFingerprint: string | null }>>
}>

/**
 * The desktop's own Pi host reported that what providers charged on this machine reached the alert
 * line. Amounts are whole micro-USD; the host enforces the cap, this only tells the person.
 */
export type SpendAlertNotice = Readonly<{
  /** When the host wrote it; a newer one replaces an older. */
  at: string
  /** What providers charged. */
  spentMicrounits: number
  /** Set aside for turns still running or not yet settled; it counts toward the cap, not spend. */
  heldMicrounits: number
  capMicrounits: number
  alertMicrounits: number
}>

/** The latest spend alert from this machine's Pi host; only the desktop has one. */
export type SpendAlertService = Readonly<{
  read(): Promise<SpendAlertNotice | undefined>
}>

/** Where a clicked system notice opens. */
export type NoticeOpenTarget =
  | Readonly<{ kind: 'session'; runtimeSessionId: string }>
  | Readonly<{ kind: 'conversation'; workspaceId: string; channelId: string }>
  /** Settings, Machines: a machine waits for a password. */
  | Readonly<{ kind: 'machines' }>

/** The desktop's system notices; a click on one opens its place here. */
export type NoticeOpensService = Readonly<{
  watch(open: (target: NoticeOpenTarget) => void): () => void
}>

/** Where new worktrees go on this computer (the shell's dev-runtime/worktrees/location). */
export type WorktreeLocation = 'project' | 'home' | 'custom'

export type WorkspacePreferences = Readonly<{
  /**
   * The Dock and desktop icon colourway. Only the desktop shell acts on it;
   * the icon drawn inside the app follows light and dark appearance instead.
   */
  appIcon: AppIconVariant
  /**
   * Native desktop notifications, one switch per event: a turn finished, a session needs approval,
   * a session needs input, a run failed. `notificationSound` lets them play the system sound.
   */
  notifyFinished: boolean
  notifyApprovals: boolean
  notifyInput: boolean
  notifyErrors: boolean
  notificationSound: boolean
  /** The chime for a finished turn while ADEA is in the background or on another session. */
  completionSound: CompletionSound
  /** Quiet hours for ordinary updates; approvals and input requests still notify. */
  quietHours: QuietHours
  /** Each agent's Customize › Notifications switches, by agent id. Saved on this computer. */
  agentNotifications: Readonly<Record<string, AgentNotificationChoices>>
  /**
   * Appearance › Window Opacity: how see-through the whole desktop window is. `system` follows the
   * desktop's own choice (Omarchy's Window Opacity), Opaque where the desktop keeps none. The shell
   * reads it after every save and fades the window at once (window-opacity.ts).
   */
  windowOpacity: WindowOpacityChoice
  /**
   * Appearance › Window Opacity › Transparent's strength: the focused window's opacity, 0.5 to 1,
   * from the slider under the row. Null is Omarchy's own 0.985 (the unfocused window stays 0.025
   * below it either way).
   */
  windowTransparency: number | null
  /** Glass's opacity over the blur, 0.3 to 1, from its slider. Null is Omarchy's own 0.75. */
  windowGlass: number | null
  /**
   * This computer's default execution mode for new sessions (Settings › Machines › Execution,
   * adea#325). Null until one is chosen: the legacy `worktrees` value then stands as it always
   * did, so nothing changes for anyone who never opens the new settings.
   */
  executionMode: ExecutionMode | null
  /** Desktop launch preference, read once when the native shell starts. */
  desktopClientOnly?: boolean
  /**
   * Settings › Machines › Providers › After a usage limit (adea#403): a chat stopped by a usage
   * limit sends one "continue" message when the provider's reported reset passes, under the account
   * it started with. Off unless turned on; the desktop shell reads it on every check.
   */
  resumeAfterLimitReset: boolean
  /**
   * The legacy Worktrees switch. 'auto' follows GitButler: OFF when it is installed (all work
   * stays in the main checkout, on GitButler branches), ON otherwise (so on Windows, which
   * has no GitButler, 'auto' is ON). Choosing an execution mode writes it too (Local OFF, Worktree ON), so an older
   * desktop shell keeps behaving the same.
   */
  worktrees: 'auto' | 'on' | 'off'
  /** Copy `.env`, `.env.local` and what `.worktreeinclude` lists into each new worktree. */
  worktreeCopyEnv: boolean
  /**
   * Settings › Machines › Execution › Worktree location: `<project>/.adea/worktrees/<name>`
   * (project, the default), `~/.adea/worktrees/<project>/<name>` (home), or
   * `<worktreeFolder>/<project>/<name>` (custom).
   */
  worktreeLocation: WorktreeLocation
  /** The custom worktree folder; empty unless `worktreeLocation` is custom. */
  worktreeFolder: string
  /** Settings › Machines › Execution › Sandbox code: how a new sandbox gets the project's code. */
  sandboxSource: SandboxSource
  /** Settings › Machines › Execution › Sandbox agents: the harnesses every sandbox has. */
  sandboxHarnesses: readonly string[]
  version: 1
}>

/**
 * Local capability health as the shell reports it. Mirrors the native
 * `CapabilityState` taxonomy: a prerequisite is either satisfied, absent with a
 * hint, refused by the host, or did not answer in time.
 */
export type CapabilityState =
  | Readonly<{ state: 'ready' }>
  | Readonly<{ state: 'missing'; hint: string }>
  | Readonly<{ state: 'permissionDenied'; hint: string }>
  | Readonly<{ state: 'timedOut'; hint: string }>

export type CapabilityStatus = Readonly<{
  id: string
  title: string
  state: CapabilityState
}>

export type CapabilitySnapshot = Readonly<{
  capabilities: readonly CapabilityStatus[]
  servedFromCache: boolean
  ageMs: number
  reProbeFloorMs: number
}>

export type CapabilityProvider = Readonly<{
  snapshot(options?: Readonly<{ force?: boolean }>): Promise<CapabilitySnapshot>
}>

export const defaultWorkspacePreferences: WorkspacePreferences = Object.freeze({
  appIcon: 'white',
  ...defaultNotificationPreferences,
  windowOpacity: 'system',
  windowTransparency: null,
  windowGlass: null,
  executionMode: null,
  resumeAfterLimitReset: false,
  worktrees: 'auto',
  worktreeCopyEnv: true,
  worktreeLocation: 'project',
  worktreeFolder: '',
  sandboxSource: 'clone',
  sandboxHarnesses: DEFAULT_SANDBOX_HARNESSES,
  version: 1,
})

/** A change to some preferences: of the quiet hours and an agent's switches, only the ones named. */
export type WorkspacePreferencesChange = Partial<
  Omit<WorkspacePreferences, 'quietHours' | 'agentNotifications'>
> &
  Readonly<{
    quietHours?: Partial<QuietHours>
    agentNotifications?: Readonly<Record<string, Partial<AgentNotificationChoices>>>
  }>

export type WorkspaceSettingsProvider = Readonly<{
  load(): Promise<WorkspacePreferences>
  save(preferences: WorkspacePreferences): Promise<WorkspacePreferences>
  /** Changes only what `patch` names, down to one of the quiet hours or of an agent's switches. */
  update?(patch: WorkspacePreferencesChange): Promise<WorkspacePreferences>
}>

export type WorkspacePluginCategory =
  | 'Business & Operations'
  | 'Communication'
  | 'Creativity'
  | 'Data & Analytics'
  | 'Developer Tools'
  | 'Education & Research'
  | 'Finance'
  | 'Productivity'
  | 'Scientific Research'
  | 'Security'
  | (string & {})

export type WorkspacePluginSurface = 'agent' | 'app' | 'command' | 'hook' | 'mcp' | 'skill'

/**
 * App Library manifest for a plugin that presents an `app` surface. Only a
 * bundled first-party entry may activate in M12 (Dev Runtime spec,
 * "Appearance and App Library"); every other field is presentational or a
 * declaration of what activation would require later.
 */
export type WorkspaceAppSurface = Readonly<{
  /** The bundled first-party entry identifier. Absent for catalog-only apps. */
  bundledEntryId?: string
  supportedPlatforms: readonly string[]
  capabilities: readonly string[]
  /** Permissions activation would require; declarative in M12. */
  requestedPermissions: readonly string[]
  /** Whether and how the app contributes a global rail entry. */
  railContribution: 'none' | 'optional'
  settingsRoute?: string
  version?: string
  digest?: string
}>

/**
 * Activation authority for app surfaces lives in `./app-library`: trust
 * resolves through the compiled first-party entry registry, then verified
 * catalog/install-plan integrity. The names are re-exported here for
 * existing consumers; nothing may activate on a manifest-supplied
 * `bundledEntryId` alone.
 */
export {
  resolveAppActivation,
  trustedFirstPartyAppEntries,
  workspaceAppActivation,
  type TrustedFirstPartyEntry,
  type WorkspaceAppActivation,
} from './app-library'

export type WorkspacePluginDefinition = Readonly<{
  auth: 'api-key' | 'oauth' | 'workspace'
  authenticationPolicy?: 'on-install' | 'on-use'
  category: WorkspacePluginCategory
  categories?: readonly string[]
  capabilities: readonly string[]
  description: string
  iconKey: string
  iconUrl?: string
  /** Marketplace product key: draws the harness-pack logo when the pack has this brand. */
  iconProductKey?: string
  id: string
  installationPolicy?: 'available' | 'installed-by-default' | 'not-available'
  kind: 'connector' | 'skill'
  license?: string
  licenseMetadata?: Readonly<Record<string, unknown>>
  name: string
  ownership: 'public' | 'team'
  publisher: string
  source: string
  sourceId?: string
  sourceRevision?: string
  sourceUrl?: string
  surfaces: readonly WorkspacePluginSurface[]
  pluginId?: string
  releaseId?: string
  canonicalContentDigest?: string
  productGroupingKey?: string
  authors?: readonly string[]
  homepage?: string
  icons?: readonly string[]
  keywords?: readonly string[]
  harnessCompatibility?: Readonly<Record<string, unknown>>
  securityClassification?: Readonly<Record<string, unknown>>
  requiredConnectors?: readonly string[]
  requiredCredentials?: readonly string[]
  provenance?: Readonly<Record<string, unknown>>
  updateMetadata?: Readonly<Record<string, unknown>>
  /** Agent Plugins normalization status; this is descriptive, not activation authority. */
  agentPluginsStatus?: 'portable' | 'partial' | 'unavailable'
  packageDigest?: string
  installationPlan?: Readonly<{
    planVersion: 2
    strategy: 'native-agent-plugin' | 'component-adapter' | 'unavailable'
    compatibility: 'full' | 'partial' | 'unsupported'
    allowedToActivate: false
    approvalRequired: true
  }>
  contentResolution?: 'complete' | 'metadata-only'
  /** Present when one of the plugin's surfaces is `app`. */
  appSurface?: WorkspaceAppSurface
}>

export type WorkspacePluginInstallationStatus =
  | 'available'
  | 'pending-authorization'
  | 'unavailable'
  | 'rejected-by-policy'
  | 'installed'
  | 'superseded'

export type WorkspacePlugin = WorkspacePluginDefinition &
  Readonly<{
    installed: boolean
    installationStatus: WorkspacePluginInstallationStatus
    /**
     * The Control Plane installation handle for the current release, when the
     * Control Plane reported one; required to uninstall.
     */
    installationId?: string
  }>

export type WorkspacePluginsProvider = Readonly<{
  /** Stable workspace/principal cache scope; reading it may track the caller identity. */
  cacheIdentity?(): string
  list(): Promise<readonly WorkspacePlugin[]>
  requestInstall(pluginId: string): Promise<readonly WorkspacePlugin[]>
  /** Uninstalls the workspace's installation of a plugin; absent when unsupported. */
  requestUninstall?(pluginId: string): Promise<readonly WorkspacePlugin[]>
  getState?(): WorkspacePluginsProviderState
}>

export type WorkspacePluginsProviderState =
  | 'idle'
  | 'loading'
  | 'ready'
  | 'stale'
  | 'verification-failure'
  | 'unavailable'

/**
 * Workspace memory (ADR 0012): the desktop store's trusted command family for
 * the authorized workspace. Omitted on surfaces without a desktop shell, where
 * the Memory settings section renders its typed unavailable state.
 */
export type WorkspaceMemoryService = Readonly<{
  list(workspaceId: string): Promise<WorkspaceMemorySnapshot>
  create(input: Readonly<{ workspaceId: string; text: string }>): Promise<WorkspaceMemoryEntry>
  update(
    input: Readonly<{
      workspaceId: string
      entryId: string
      expectedRevision: number
      text: string
    }>
  ): Promise<WorkspaceMemoryEntry>
  remove(
    input: Readonly<{ workspaceId: string; entryId: string; expectedRevision: number }>
  ): Promise<void>
  acceptProposal(
    input: Readonly<{ workspaceId: string; entryId: string; expectedRevision: number }>
  ): Promise<WorkspaceMemoryEntry>
  rejectProposal(
    input: Readonly<{ workspaceId: string; entryId: string; expectedRevision: number }>
  ): Promise<void>
  setInjectionEnabled(input: Readonly<{ workspaceId: string; enabled: boolean }>): Promise<boolean>
}>

/** The local-only result of an on-demand native session inventory diagnostic. */
export type NativeSessionInventoryDiagnosticResult =
  | Readonly<{
      section: MigrationSnapshotSection<'nativeSessions'>
      status: 'captured'
    }>
  | Readonly<{
      reason: 'cancelled' | 'ownership_mismatch' | 'read_failed' | 'timed_out' | 'unavailable'
      status: 'unknown'
    }>

/**
 * Read-only native-session snapshot capture for the active signed desktop
 * scope. The UI supplies the displayed workspace; the adapter selects the local
 * node from its authoritative account-bound service, independent of registration.
 * An optional explicit node assertion must also match that signed local node.
 */
export type NativeSessionInventoryDiagnosticService = Readonly<{
  /** Opaque-to-UI identity of the authoritative signed account/workspace/node binding. */
  scopeIdentity(): string | undefined
  capture(
    input: Readonly<{
      runtimeNodeId?: string
      signal?: AbortSignal
      workspaceId: string
    }>
  ): Promise<NativeSessionInventoryDiagnosticResult>
}>

/**
 * Workspace connections (ADR 0012): the active workspace's git hosting and
 * harness account bindings on this device. Ids only — the service never
 * carries secret material. Errors reject with a typed `{ code, message }`
 * Dev Runtime error; a host without the Dev Runtime omits the service and the
 * settings pane renders a typed unavailable state.
 */
export type WorkspaceConnectionsSnapshot = Readonly<{
  connections: WorkspaceConnections
  profiles: readonly HarnessAccountProfile[]
  credentialRefs: readonly CredentialRef[]
}>

/** Settings › Harnesses › Launch defaults, as the host keeps them. */
export type HarnessLaunchDefaultsState = Readonly<{
  skipPermissions: boolean
  fullscreen: boolean
  extraFlags: readonly Readonly<{ family: string; flags: string }>[]
  version: number
}>

export type HarnessLaunchDefaultsService = Readonly<{
  read(): Promise<HarnessLaunchDefaultsState>
  update(
    input: Readonly<{
      skipPermissions?: boolean
      fullscreen?: boolean
      extraFlags?: Readonly<{ family: string; flags: string }>
      expectedVersion: number
    }>
  ): Promise<HarnessLaunchDefaultsState>
}>

export type WorkspaceConnectionsService = Readonly<{
  load(): Promise<WorkspaceConnectionsSnapshot>
  setGitHosting(
    input: Readonly<{ host: string; credentialRefId: string | null; expectedVersion: number }>
  ): Promise<WorkspaceConnections>
  setHarnessAccount(
    input: Readonly<{
      harnessId: HarnessAccountFamily
      profileId: string | null
      expectedVersion: number
    }>
  ): Promise<WorkspaceConnections>
  createAccountProfile(
    input: Readonly<{ harnessId: HarnessAccountFamily; label: string; credentialRefId: string }>
  ): Promise<HarnessAccountProfile>
  /**
   * Reads each installed harness's newest published version and resolves with the re-read
   * connections. Absent on a host that cannot check.
   */
  checkHarnessUpdates?(): Promise<WorkspaceConnections>
  /**
   * Runs the harness's own update command on this machine (`bun add -g …`, `brew upgrade …`) and
   * resolves with the re-read connections once it exits.
   */
  updateHarness?(input: Readonly<{ harnessId: string }>): Promise<WorkspaceConnections>
  /**
   * Installs a harness with its own official installer (Claude Code, Codex, Pi and more). Absent
   * on a host that cannot install.
   */
  installHarness?: HarnessInstallPort
  /** The flags every agent launch adds (skip permissions, fullscreen, extra). Absent: not offered. */
  launchDefaults?: HarnessLaunchDefaultsService
}>

export type HomeBackupHistory = Readonly<{
  projects: readonly Readonly<{ id: string; name: string; repoIds: readonly string[] }>[]
  sessions: readonly Readonly<{
    id: string
    projectId: string
    title: string
    transcript: readonly Readonly<{ role: 'user' | 'assistant'; text: string }>[]
  }>[]
}>

type HomeBackupResult<T> = Readonly<{ ok: true; data: T }> | Readonly<{ ok: false; code: string }>

export type WorkspaceHomeBackupService = Readonly<{
  export(
    workspaceId: string,
    passphrase: string
  ): Promise<
    HomeBackupResult<{
      file: string
      /** Pi Roam chats that could not be read, so are not in the file. */
      omittedChats?: number
      /** Messages that no longer open here, so are blank in the file. */
      unreadableMessages?: number
    }>
  >
  restore(
    workspaceId: string,
    passphrase: string,
    file: string
  ): Promise<HomeBackupResult<{ conversations: number; sessions: number }>>
  history(workspaceId: string): Promise<HomeBackupResult<HomeBackupHistory>>
}>

export type WorkspacePlatformServices = Readonly<{
  homeBackup?: WorkspaceHomeBackupService
  account?: Readonly<{
    authenticated?: boolean
    busy?: boolean
    label?: string
    /**
     * The host's own id for the signed-in account, from its session rather than from a cache that
     * can outlive it. Account-scoped surfaces that attach data to the account (the self-hosted
     * hosts) show nothing until a host supplies it.
     */
    principalId?: () => string | null | undefined
    onSignIn(): void
    onSignOut(): void | Promise<void>
  }>
  app?: Readonly<{
    name: string
    platform: 'desktop' | 'web'
    version?: string
  }>
  /**
   * Desktop-only Dock icon control; omitted on the web, which has no Dock
   * icon. The pick itself lives in the workspace preferences.
   */
  appIcon?: AppIconService
  /**
   * Desktop-only "Open at login"; omitted on the web. The shell reports `supported: false` where
   * it cannot register one (a development build, or a platform without it).
   */
  loginItem?: LoginItemService
  /**
   * Desktop-only window capture (adea#406): the opt-in shortcut, its picker and the permission it
   * needs; omitted on the web, which cannot see other apps' windows.
   */
  windowCapture?: WindowCaptureService
  /**
   * Desktop-only notification permission and Send test (Settings › Notifications); omitted on
   * the web, whose notifications are the desktop app's.
   */
  notifications?: NotificationPermissionService
  /** Desktop-only completion sound preview and custom clip (Settings › Notifications). */
  completionSound?: CompletionSoundService
  /**
   * Desktop-only choice of the code editor a worktree opens in; omitted on the web, which cannot
   * open a folder on the machine.
   */
  defaultEditor?: DefaultEditorService
  /**
   * Desktop-only choice of the terminal app a worktree opens in; omitted on the web, and where the
   * shell finds no supported terminal.
   */
  defaultTerminal?: DefaultTerminalService
  /** Desktop-only scan for service command-line tools (Settings › Connections). */
  serviceClis?: ServiceClisService
  /**
   * Desktop-only plan usage left per subscription (Claude, ChatGPT, Grok Build, OpenCode Go), read
   * from the sign-ins on this machine: Home's Usage left and Settings › Providers › Usage limits.
   */
  usageLimits?: UsageLimitsService
  /** Desktop-only: separate provider sign-ins a harness can run under (adea#403). */
  providerProfiles?: ProviderProfilesService
  /** Desktop-only: automations on this machine's Pi host (adea#400). */
  automations?: AutomationsService
  /**
   * Desktop-only: the standing rules this machine's Pi host keeps for the agents it runs (#448):
   * the Rules section of an agent's Customize dialog, and Always allow on its approvals.
   */
  standingRules?: OctyRulesService
  client?: AgentHqApiClient
  capabilities?: CapabilityProvider
  /** Workspace connections; omitted where no Dev Runtime exists (web). */
  connections?: WorkspaceConnectionsService
  devRuntime?: DevRuntimeService
  /** Desktop-only native folder picker: one absolute path, null when cancelled, throws when it cannot open. */
  pickFolder?: () => Promise<string | null>
  /**
   * Desktop-only encrypted cloud sync of this device's chats and artifacts; omitted on the
   * web, which sends nothing and shows a note instead.
   */
  deviceSync?: DeviceSyncService
  /** Local-only read-only inventory diagnostics; omitted when no desktop source exists. */
  nativeSessionInventoryDiagnostics?: NativeSessionInventoryDiagnosticService
  /** Desktop-only workspace memory; omitted on the web. */
  memory?: WorkspaceMemoryService
  /** This workspace's Pi Roam. Present only while its chats run there; without
   * it nothing of Roam is shown. The same object for as long as it is present. */
  roam?: RoamConnection<RoamOps>
  /** Desktop-only: this computer's Pi Roam itself, for Settings. */
  roamHost?: (action: RoamHostAction) => Promise<RoamHostStatus>
  privateContent?: PrivateContentResolver
  /** Desktop-only: the main machine's approvals of members' sessions. */
  relayApprovals?: RelayApprovalService
  /** Desktop-only: lets the signed-in app drive the workspace's other machines over the relay. */
  selfRelaySession?: SelfRelaySessionService
  /**
   * Desktop-only: this computer's own model connections, read from its Pi Roam. Settings ›
   * Machines › Octy reads them while no machine is connected for the workspace.
   */
  thisMachineModels?: AgentHqModelConnectionsClient
  /** Desktop-only: this machine's Pi host reporting that spend reached the alert line. */
  spendAlert?: SpendAlertService
  /** Desktop-only: where the person's clicks on system notices open. */
  noticeOpens?: NoticeOpensService
  /** Desktop-only, and only while the Cortana add-on is active: memories agents proposed. */
  cortanaMemoryProposals?: CortanaMemoryProposalService
  /** Desktop-only: install, activate and remove the Cortana add-on from the App Library. */
  cortanaAddOn?: CortanaAddOnLibraryService
  /** Desktop-only: apps installed on demand from the owner's app sources. */
  appPackages?: AppPackagesLibraryService
  plugins?: WorkspacePluginsProvider
  settings?: WorkspaceSettingsProvider
  /** Dictation and read aloud: the desktop shell's voice services, or the browser's. */
  voice?: VoiceClient
  /**
   * Where a copied prompt link (adea#398) points: the shareable web URL for a payload. The desktop
   * names the cloud origin; a browser window falls back to its own origin.
   */
  promptLinks?: Readonly<{ webUrl(payload: string): string }>
  /**
   * Desktop-only: guest links of a conversation (adea#409). The sealing key stays on this device,
   * and the guest opens the link on `linkOrigin`, the cloud web origin.
   */
  guestShares?: Readonly<{ linkOrigin: string }>
  /**
   * Desktop-only: voice mode in Agent conversations, over the shell's voice helpers. An explicit
   * grant, not read from the voice client: the web build leaves it out, so voice mode there stays
   * disabled with "Voice mode is available in ADEA Desktop" even where the browser could converse.
   */
  desktopVoiceMode?: boolean
  /** The desktop update channel; omitted on surfaces with no update service
   * (the web app updates by refresh, not by channel). */
  updates?: UpdatesService
}>

/**
 * Where this device's sync stands, as the desktop shell reports it. `off` is
 * the person's choice; `unavailable` means sync is on but cannot run yet
 * (signed out, or no workspace set up on this device). The rest are the sync
 * engine's last outcome.
 */
export type DeviceSyncState =
  | 'off'
  | 'unavailable'
  | 'starting'
  | 'syncing'
  | 'synced'
  | 'waiting_for_key'
  | 'waiting_for_approval'
  | 'storage_full'
  | 'offline'
  | 'failed'

/** What a person can turn on for cloud sync, each on its own. */
export type DeviceSyncKind = 'chats' | 'agents' | 'artifacts'

export type DeviceSyncStatus = Readonly<{
  /** What is turned on; everything is off until the person turns it on. */
  kinds: Readonly<Record<DeviceSyncKind, boolean>>
  /** Whether anything is. */
  enabled: boolean
  state: DeviceSyncState
  /** ISO time of the last round that finished in step with the other devices. */
  lastSyncedAt?: string
  /** Changes Adea refused for good, so the other devices never get them. */
  refused?: number
  /** While `waiting_for_approval`: the fingerprint to match on the primary device. */
  approval?: Readonly<{ fingerprint: string; expiresAt: string }>
  /** Encrypted storage used by the workspace, when the shell could read it. */
  usage?: Readonly<{ usedBytes: number; quotaBytes: number }>
  /** Sync is off because the copy was deleted on another computer. */
  copyDeleted?: boolean
}>

/** The desktop shell's cloud sync controls. */
export type DeviceSyncService = Readonly<{
  status(): Promise<DeviceSyncStatus>
  setKind(kind: DeviceSyncKind, enabled: boolean): Promise<DeviceSyncStatus>
  /** Runs a sync round now. */
  syncNow?(): Promise<DeviceSyncStatus>
  /**
   * Turns sync off and deletes the workspace's copy from ADEA's servers. When only the deletion
   * fails it throws and sync stays off: `device_sync_not_manager` from a computer that may not.
   */
  deleteCopy?(): Promise<DeviceSyncStatus>
  /**
   * Agent view's Synced section on this machine, read by the shell with this device's own key. The
   * renderer holds item ids and what it may draw, never a key; bytes cross as base64 only for an
   * item it asks to open or save.
   */
  synced?: SyncedBridge
}>

export type SyncedBridgeContent =
  | Readonly<{ kind: 'text'; text: string; truncated: boolean }>
  | Readonly<{ kind: 'image' | 'download'; contentType: string; bytes: string }>

/** Sync is off, has no signed-in account to sync with, or has not started yet. */
export type SyncedUnavailableReason = 'off' | 'signed_out' | 'starting'

export type SyncedBridge = Readonly<{
  /** The log's items, or why this machine cannot read it yet. */
  refresh(): Promise<
    | Readonly<{ available: false; reason: SyncedUnavailableReason }>
    | Readonly<{ available: true; snapshot: SyncedSnapshot }>
  >
  open(id: string): Promise<SyncedBridgeContent>
  /** The whole item, for saving. */
  download(id: string): Promise<Readonly<{ bytes: string }>>
}>

/** The code editors found on this machine and the one the person chose, if any. */
export type DefaultEditorState = Readonly<{
  /** `icon` is the installed app's own icon as an image URL, where the shell could read it. */
  installed: readonly Readonly<{ id: string; label: string; icon?: string }>[]
  selected: string | null
  /** Per-file-type overrides, by lowercase extension without the dot (`ts`), to an editor id. */
  byExtension: Readonly<Record<string, string>>
}>

export type DefaultEditorService = Readonly<{
  get(): Promise<DefaultEditorState>
  /** Chooses an installed editor, or none with null; resolves the state after the change. */
  set(id: string | null): Promise<DefaultEditorState>
  /** Chooses the editor for one file type (`ts`), or null to use the default editor again. */
  setFileOpener(extension: string, id: string | null): Promise<DefaultEditorState>
}>

export type UsageLimitProvider =
  | 'claude'
  | 'codex'
  | 'antigravity'
  | 'grok'
  | 'opencode'
  | 'minimax'
  | 'deepseek'
  | 'openrouter'
  | 'moonshot'
  | 'kilo'

export type UsageLimitKind = 'subscription' | 'api_credits'

export type UsageLimitBalance = Readonly<{
  remaining: number
  currency: string
  limit?: number
  spent?: number
}>

// Usage polls reproject every account even when balances repeat; formatting calls `toFixed` and
// `toUpperCase` each time. Cache the rendered strings by amount and currency in a bounded map so
// re-reads reuse them without retaining more than a fixed set of rendered balances.
const USAGE_BALANCE_FORMAT_CACHE_LIMIT = 512
const usageBalanceFormatCache = new Map<string, Map<number, string>>()
let usageBalanceFormatCacheEntries = 0

function formatUsageBalanceUncached(amount: number, rawCurrency: string): string {
  const currency = rawCurrency.toUpperCase()
  const decimals = amount >= 100 ? 0 : 2
  if (currency === 'USD') return `$${amount.toFixed(decimals)}`
  if (currency === 'CNY' || currency === 'RMB') return `¥${amount.toFixed(decimals)}`
  if (currency === 'EUR') return `€${amount.toFixed(decimals)}`
  if (currency === 'GBP') return `£${amount.toFixed(decimals)}`
  return `${amount.toFixed(decimals)} ${rawCurrency}`
}

function rememberUsageBalanceFormat(rawCurrency: string, amount: number, formatted: string): void {
  let byAmount = usageBalanceFormatCache.get(rawCurrency)
  if (!byAmount) {
    byAmount = new Map()
    usageBalanceFormatCache.set(rawCurrency, byAmount)
  }
  const sizeBefore = byAmount.size
  byAmount.set(amount, formatted)
  if (byAmount.size === sizeBefore) return
  usageBalanceFormatCacheEntries += 1
  if (usageBalanceFormatCacheEntries <= USAGE_BALANCE_FORMAT_CACHE_LIMIT) return
  const oldestCurrency = usageBalanceFormatCache.keys().next().value
  if (oldestCurrency === undefined) return
  const oldestByAmount = usageBalanceFormatCache.get(oldestCurrency)
  if (!oldestByAmount) {
    usageBalanceFormatCache.delete(oldestCurrency)
    return
  }
  const oldestAmount = oldestByAmount.keys().next().value
  if (oldestAmount === undefined) {
    usageBalanceFormatCache.delete(oldestCurrency)
    return
  }
  oldestByAmount.delete(oldestAmount)
  usageBalanceFormatCacheEntries -= 1
  if (oldestByAmount.size === 0) usageBalanceFormatCache.delete(oldestCurrency)
}

/** Formats a credit/cash balance for Home and Settings (`$14.20`, `¥42.50`, `120 credits`). */
export function formatUsageBalance(balance: UsageLimitBalance): string {
  const amount = Math.max(0, balance.remaining)
  const rawCurrency = balance.currency
  if (typeof rawCurrency === 'string') {
    const cached = usageBalanceFormatCache.get(rawCurrency)?.get(amount)
    if (cached !== undefined) return cached
    const formatted = formatUsageBalanceUncached(amount, rawCurrency)
    rememberUsageBalanceFormat(rawCurrency, amount, formatted)
    return formatted
  }
  return formatUsageBalanceUncached(amount, rawCurrency)
}

/** One limit window of a plan: the 5-hour session, the week, the billing month. */
export type UsageLimitWindow = Readonly<{
  id: string
  label: string
  /** 0–100. */
  usedPercent: number
  resetsAt?: string
  /** What the window meters, when its length says: a session, a week or a month. */
  kind?: 'session' | 'weekly' | 'monthly' | 'other'
  /** The window's length, when the provider reported it or it is fixed. */
  windowSeconds?: number
  /** The model family the window meters alone (`opus`, `sonnet`); absent for the whole account. */
  modelFamily?: string
}>

/** One subscription or API credit account as the desktop shell reads it (apps/desktop/shell/src/usage-limits.ts). */
export type UsageLimitAccount = Readonly<{
  provider: UsageLimitProvider
  /** Subscription quota vs API credit balance (defaults to `'subscription'`). */
  kind?: UsageLimitKind
  /** Provider family key used to align subscription and API columns on Home. */
  family?: string
  label: string
  /** Where the sign-in comes from ("Claude Code sign-in", "API key"). */
  source: string
  /** A sign-in or key was found on this machine. */
  detected: boolean
  /** Read and shown on Home. */
  connected: boolean
  /** Reading needs a click first (a macOS Keychain prompt). */
  needsConsent: boolean
  /** A key can be pasted. */
  acceptsKey: boolean
  hasKey: boolean
  state: 'ok' | 'off' | 'missing' | 'expired' | 'error'
  /** The row's sign-in button: renew an expired sign-in, or sign in from scratch. */
  renew?: 'renew' | 'sign_in'
  /** Where to get the tool this row needs, when it is not on this machine. */
  installUrl?: string
  plan?: string
  message?: string
  windows: readonly UsageLimitWindow[]
  /** Credit/cash balance for API-key providers. */
  balance?: UsageLimitBalance
  /** When `windows` were read. */
  fetchedAt?: string
  /** `windows` are the last good reading; the latest read failed (`state` and `message` say why). */
  stale?: boolean
  /** Where the figures come from: the provider's own answer, or the tool's last session log. */
  basis?: 'provider' | 'session_log'
  /** An isolated provider account's row (adea#403); absent for the machine's own sign-in. */
  profileId?: string
  profileLabel?: string
  /** Whether the provider's own account ids were read (never a name or an email). */
  identity?: 'verified' | 'unverified'
  /** Digest of those ids: equal for the same account on any machine. */
  accountKey?: string
  /** This account is already counted by the row with this label: Home shows it once. */
  sameAccountAs?: string
  /**
   * The person's other machines where the same verified account is signed in (adea#403): their
   * rows are folded into this one (machine-usage.ts `mergeMachineUsage`).
   */
  alsoOn?: readonly string[]
  /** The machine whose reading this row shows, when it is not this one. */
  readOn?: string
}>

/**
 * Another of the person's machines and its usage-limit rows (adea#403). `current`: read now;
 * `stale`: the last reading, the machine cannot be read now; `unavailable`: never read and cannot
 * be read now; `unsupported`: its Adea does not share usage limits.
 */
export type MachineUsage = Readonly<{
  machineId: string
  name: string
  status: 'current' | 'stale' | 'unavailable' | 'unsupported'
  /** When the machine took the reading shown. */
  observedAt?: string
  accounts: readonly UsageLimitAccount[]
}>

/**
 * The window a subscription is shown by, on Home and in Settings › Providers alike: the one with
 * the least left, since that is the limit that stops you first (a week at 1% left beats a 5-hour
 * session at 48%). Ties keep the earlier (shorter) window.
 */
export function tightestUsageWindow(
  windows: readonly UsageLimitWindow[]
): UsageLimitWindow | undefined {
  let low: UsageLimitWindow | undefined
  for (const window of windows) if (!low || window.usedPercent > low.usedPercent) low = window
  return low
}

/** The harnesses whose CLI can keep a separate sign-in in a folder ADEA owns (adea#403). */
export type ProviderProfileFamily = 'claude-code' | 'codex' | 'gemini'

/**
 * One isolated provider account on this machine (apps/desktop/shell/src/provider-profiles.ts): a
 * name, its harness, and whether the tool is signed in there. No path, token or email reaches the
 * renderer; "same account" is proven by the provider's own ids on the host.
 */
export type ProviderProfile = Readonly<{
  id: string
  family: ProviderProfileFamily
  label: string
  createdAt: string
  signedIn: boolean
  identity: 'verified' | 'unverified'
  sameAsSystemDefault?: true
  sameAsProfileId?: string
  /** Sessions running under it now; it cannot be removed while any are. */
  activeRuns: number
}>

export type ProviderProfilesService = Readonly<{
  list(): Promise<
    Readonly<{ families: readonly ProviderProfileFamily[]; profiles: readonly ProviderProfile[] }>
  >
  add(family: ProviderProfileFamily, label: string): Promise<readonly ProviderProfile[]>
  /** Opens the tool's own browser sign-in for that account; resolves once it ends. */
  signIn(id: string): Promise<readonly ProviderProfile[]>
  /** Ends that account's open sign-in; its `signIn` then resolves with nothing changed. */
  cancelSignIn(id: string): Promise<void>
  /** The tool signs out of that account, then its folder is deleted. */
  remove(id: string): Promise<readonly ProviderProfile[]>
}>

/** One declared run input of an automation (Control Plane `UserWorkflowInputSchema`, adea#445). */
export type AutomationInput = Readonly<{
  name: string
  type: 'string' | 'number' | 'boolean'
  required: boolean
  description?: string
}>

/** One field of an agent step's declared output (Control Plane `UserWorkflowOutputFieldSchema`). */
export type AutomationOutputField = Readonly<{
  name: string
  type: 'string' | 'number' | 'boolean'
  required: boolean
  description?: string
}>

/** A reported output value: text (at most 4,000 characters), a number, or true or false. */
export type AutomationOutputValues = Readonly<Record<string, string | number | boolean>>

/**
 * A check step's model-free check (control-plane#220): one the agent host ships, with the values
 * of its declared inputs. `automations.attention` (adea#446's Check-ins) takes none.
 */
export type AutomationCheck = Readonly<{
  id: string
  inputs: Readonly<Record<string, string | number | boolean>>
}>

export type AutomationStep = Readonly<{
  id: string
  title: string
  /**
   * `agent` asks an agent to do `prompt`; `approval` waits for a person; `check` runs a model-free
   * check and goes on only when it is actionable.
   */
  kind: 'agent' | 'approval' | 'check'
  prompt?: string
  /** A check step's check. */
  check?: AutomationCheck
  maxAttempts: number
  /** An agent step's typed result; later prompts read it as `{{steps.<id>.<field>}}`. */
  output?: Readonly<{ fields: readonly AutomationOutputField[] }>
  /** An approval step's deadline, and what happens to the run when no one decides by then. */
  timeout?: Readonly<{ afterMinutes: number; onTimeout: 'fail' | 'reject' }>
  /** An approval step that needs a reason to reject. */
  reasonRequiredOn?: readonly 'reject'[]
  /**
   * An agent step's precheck: a required true-or-false output field. When the step reports it
   * false, the later steps are skipped and the run ends skipped.
   */
  continueIf?: string
}>

export type AutomationSchedule = Readonly<{
  cron: string
  timeZone: string
  overlap: 'skip' | 'queue'
  /** A due time reached more than this many minutes late (the computer was off) is skipped. */
  expireAfterMinutes?: number
}>

/** What a person authors; the Control Plane validates it again and versions every save. */
export type AutomationSpec = Readonly<{
  name: string
  description?: string
  inputs: readonly AutomationInput[]
  steps: readonly AutomationStep[]
  schedule?: AutomationSchedule
  maxConcurrentRuns: number
}>

/**
 * A recurring automation (adea#445; the Control Plane's user workflow until its rename ships). The
 * agent host still names the id `workflowId`; the desktop decoder maps it to `automationId`.
 */
export type Automation = Readonly<{
  automationId: string
  version: number
  spec: AutomationSpec
  specDigest: string
  updatedAt: string
  /** The trust grant: this exact version may run unattended, on its schedule. */
  approval?: Readonly<{ version: number; specDigest: string; approvedAt: string }>
  /** The next unattended run of an approved schedule. */
  nextRunAt?: string
  /** Present while signed webhook deliveries may start runs. The secret is never read back. */
  webhook?: Readonly<{ configuredAt: string }>
  /** One of the agent host's built-in automations (`origin: 'built-in'`), and which (adea#446). */
  builtIn?: true
  builtInKind?: AutomationBuiltInKind
}>

/** The built-in automations: Octy's morning brief and its check-ins (adea#446). */
export type AutomationBuiltInKind = 'morning-brief' | 'check-ins'

export type AutomationRunState =
  | 'queued'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'skipped'

/**
 * Why a run was skipped: a due time while a run was active (`overlap`), at the concurrency bound
 * (`concurrency_limit`), reached too late (`expired`), a precheck that said no (`precheck`), or an
 * unattended start while the agent's background work was paused (`background_paused`, adea#442).
 */
export type AutomationSkipReason =
  | 'overlap'
  | 'concurrency_limit'
  | 'expired'
  | 'precheck'
  | 'background_paused'

/**
 * One step's evidence in a run. `waiting` is an agent step queued for a step worker, or an approval
 * step waiting for a person; `running` is an agent step a worker holds.
 */
export type AutomationStepRunState =
  | 'pending'
  | 'waiting'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'skipped'

export type AutomationStepRun = Readonly<{
  stepId: string
  kind: 'agent' | 'approval' | 'check'
  /** A check step's answer: `quiet` ends the run with history only; `actionable` goes on. */
  verdict?: 'quiet' | 'actionable' | 'failure'
  state: AutomationStepRunState
  attempts: number
  /** Attempts a step worker handed back because the app quit mid-step; they are not counted. */
  releases?: number
  startedAt?: string
  waitingSince?: string
  finishedAt?: string
  /** The worker's fixed account of the outcome, or the person's decision note. */
  summary?: string
  /** An opaque pointer to the output: `dev-session:<id>` for a step run in a Dev session. */
  outputReference?: string
  failureCode?: string
  /** The values a succeeded agent step reported for its declared output. */
  output?: AutomationOutputValues
}>

export type AutomationRun = Readonly<{
  runId: string
  automationId: string
  version: number
  trigger: 'manual' | 'schedule' | 'webhook'
  state: AutomationRunState
  createdAt: string
  updatedAt: string
  scheduledFor?: string
  /**
   * Present while the run is paused: no further step starts until it resumes. `budget` is a pause
   * the agent host made because the workspace's spend budget was used up when an agent step was
   * due; it resumes only once the budget allows.
   */
  paused?: Readonly<{ at: string; budget?: true }>
  /** Step evidence in definition order, once the run has started. */
  steps?: readonly AutomationStepRun[]
  failure?: Readonly<{ stepId?: string; code: string }>
  /** Why a `skipped` run did not run to the end. */
  skipReason?: AutomationSkipReason
  /** Further due times this schedule run stands for (caught up on, or skipped alike). */
  coalesced?: number
  finishedAt?: string
}>

/** Where and how a sender delivers to an automation's webhook on this computer's agent host. */
export type AutomationWebhookEndpoint = Readonly<{
  url: string
  /** The Control Plane workspace id a delivery names. */
  workspaceId: string
  signatureHeader: string
}>

/** The answer to turning a webhook on or rotating it: the only time the secret is shown. */
export type AutomationWebhookSetup = Readonly<{
  automation: Automation
  secret: string
  endpoint: AutomationWebhookEndpoint
}>

/** A checkout on this computer the step worker can run agent steps in. */
export type AutomationCheckout = Readonly<{ worktreeId: string; label: string }>

/** This computer's step worker: whether it runs agent steps, where, and what it did last. */
export type AutomationStepWorker = Readonly<{
  enabled: boolean
  worktreeId?: string
  /** Built-in automations start no agent on this computer. Absent from a shell before that. */
  builtInsContained?: boolean
  /** How many connected apps the morning brief can read; absent means none. */
  briefSources?: number
  current?: Readonly<{ runId: string; stepId: string; title: string; startedAt: string }>
  last?: Readonly<{
    runId: string
    stepId: string
    title: string
    outcome: 'succeeded' | 'failed'
    failureCode?: string
    at: string
  }>
}>

export type AutomationInputValues = Readonly<Record<string, string | number | boolean>>

/** One agent's background-work hold, as the agent host answers it (adea#442). */
export type BackgroundWorkHold = Readonly<{
  state: 'running' | 'paused'
  /** Counts changes; a command names the revision it was decided against. */
  revision: number
  /** Whether this hold covers the workspace's Automations (the agent is the workspace lead). */
  lead: boolean
  pausedAt?: string
  resumedAt?: string
  /** Admitted runs still finishing (they keep going under a pause). */
  finishing: number
}>

/**
 * Automations on this machine's Pi host (adea#400, adea#445). Every call fails with an Error whose
 * message is a diagnostic code (`USER_WORKFLOW_VERSION_CONFLICT`, `pi_device_unavailable`…).
 */
export type AutomationsService = Readonly<{
  /** Whether this machine's host serves automations; false hides the Automations section. */
  available(workspaceId: string): Promise<boolean>
  list(workspaceId: string): Promise<readonly Automation[]>
  /**
   * Creates an automation, or saves the next version of the one at `expectedVersion`. `builtIn`
   * creates one of the host's built-in automations: the host keeps one of each, so asking again
   * answers the one it has.
   */
  save(
    workspaceId: string,
    spec: AutomationSpec,
    existing?: Readonly<{ automationId: string; expectedVersion: number }>,
    options?: Readonly<{ builtIn?: AutomationBuiltInKind }>
  ): Promise<Automation>
  /** `unattended` lets that version run on its schedule; `revoked` withdraws the grant. */
  approve(
    workspaceId: string,
    automationId: string,
    version: number,
    grant: 'unattended' | 'revoked'
  ): Promise<Automation>
  /**
   * Deletes one of the person's own automations at the version shown (adea#529); it never runs
   * again. Absent on a shell from before it; a host from before it refuses with
   * `automations_outdated`.
   */
  remove?(workspaceId: string, automationId: string, expectedVersion: number): Promise<void>
  run(
    workspaceId: string,
    automationId: string,
    version: number,
    inputs: AutomationInputValues
  ): Promise<AutomationRun>
  /** Newest first; one automation's runs, or every automation's. */
  runs(workspaceId: string, automationId?: string): Promise<readonly AutomationRun[]>
  cancel(workspaceId: string, runId: string): Promise<AutomationRun>
  pause(workspaceId: string, runId: string): Promise<AutomationRun>
  resume(workspaceId: string, runId: string): Promise<AutomationRun>
  /** Answers an approval step that waits for a person. */
  decide(
    workspaceId: string,
    runId: string,
    stepId: string,
    decision: 'approve' | 'reject',
    note?: string
  ): Promise<AutomationRun>
  /** Turns the webhook on with a new secret (also how it is rotated); shown once in the answer. */
  enableWebhook(workspaceId: string, automationId: string): Promise<AutomationWebhookSetup>
  disableWebhook(workspaceId: string, automationId: string): Promise<Automation>
  webhookEndpoint(workspaceId: string): Promise<AutomationWebhookEndpoint>
  stepWorker(workspaceId: string): Promise<AutomationStepWorker>
  /** Runs agent steps in this checkout, or stops running them with null. */
  setStepWorker(workspaceId: string, worktreeId: string | null): Promise<AutomationStepWorker>
  checkouts(workspaceId: string): Promise<readonly AutomationCheckout[]>
  /**
   * One agent's background-work hold on this host (adea#442). Absent on a shell from before it;
   * a host from before it refuses with `automations_outdated`.
   */
  background?(
    workspaceId: string,
    agent: Readonly<{ id: string; lead: boolean }>
  ): Promise<BackgroundWorkHold>
  /** Pauses or resumes it, against the revision the person saw. */
  setBackground?(
    workspaceId: string,
    agent: Readonly<{ id: string; lead: boolean }>,
    state: 'running' | 'paused',
    expectedRevision: number
  ): Promise<BackgroundWorkHold>
}>

export type UsageLimitsService = Readonly<{
  read(options?: Readonly<{ refresh?: boolean }>): Promise<readonly UsageLimitAccount[]>
  /** Turns a provider on or off; a `key` string stores a pasted key, null removes it. */
  connect(
    provider: UsageLimitProvider,
    connected: boolean,
    key?: string | null,
    /** Turns one isolated provider account's row on or off instead of the machine's own. */
    profileId?: string
  ): Promise<readonly UsageLimitAccount[]>
  /** Has the provider's own tool renew its sign-in, or open its browser sign-in. */
  renew?(provider: UsageLimitProvider): Promise<readonly UsageLimitAccount[]>
  /** Ends that provider's open renewal; its `renew` then resolves with nothing changed. */
  cancelRenew?(provider: UsageLimitProvider): Promise<void>
  /**
   * The person's other machines this app may read and their latest usage-limit rows (adea#403).
   * Read while Settings › Providers › Usage limits is open; cached, never polled.
   */
  machines?(options?: Readonly<{ refresh?: boolean }>): Promise<readonly MachineUsage[]>
}>

/** A service's command-line tool found on this machine: the company, and the command typed. */
export type ServiceCli = Readonly<{ id: string; label: string; command: string }>

export type ServiceClisService = Readonly<{
  /** The service tools installed on this machine; found by name, never run. */
  scan(): Promise<readonly ServiceCli[]>
}>

/** The terminal apps found on this machine and the one the person chose, if any. */
export type DefaultTerminalState = Readonly<{
  /** `icon` is the installed app's own icon as an image URL, where the shell could read it. */
  installed: readonly Readonly<{ id: string; label: string; icon?: string }>[]
  selected: string | null
}>

export type DefaultTerminalService = Readonly<{
  get(): Promise<DefaultTerminalState>
  /** Chooses an installed terminal, or none with null; resolves the state after the change. */
  set(id: string | null): Promise<DefaultTerminalState>
}>

/** Whether the desktop app opens when the person logs in to this computer. */
export type LoginItemStatus = Readonly<{ supported: boolean; enabled: boolean }>

export type LoginItemService = Readonly<{
  status(): Promise<LoginItemStatus>
  /** Resolves the status after the change; rejects when the shell cannot change it. */
  setEnabled(enabled: boolean): Promise<LoginItemStatus>
}>

/** The shortcuts window capture offers; fixed, so no typed accelerator reaches the OS. */
export const WINDOW_CAPTURE_SHORTCUTS = [
  'CommandOrControl+Shift+2',
  'CommandOrControl+Alt+Shift+C',
  'CommandOrControl+Shift+Semicolon',
] as const
export type WindowCaptureShortcut = (typeof WINDOW_CAPTURE_SHORTCUTS)[number]

/** The shell's window capture state (desktop `desktop_window_capture_status`). */
export type WindowCaptureStatus = Readonly<{
  supported: boolean
  method?: 'macos_screencapture' | 'hyprshot' | 'x11_import'
  unsupportedReason?:
    | 'windows_not_yet'
    | 'wayland_compositor'
    | 'no_picker_tool'
    | 'unknown_platform'
  permission: 'granted' | 'denied' | 'not_determined' | 'not_required' | 'unknown'
  enabled: boolean
  shortcut: WindowCaptureShortcut
  shortcutState: 'off' | 'registered' | 'conflict' | 'unavailable'
  capturing: boolean
}>

/** How a capture ended: `captured` is offered to the ADEA window used last, for review. */
export type WindowCaptureOutcome = Readonly<{
  status:
    | 'captured'
    | 'cancelled'
    | 'permission_denied'
    | 'unsupported'
    | 'busy'
    | 'timeout'
    | 'failed'
    | 'empty'
    | 'too_large'
    | 'no_workspace'
}>

/** What a capture that handed nothing over reports, as a toast; undefined for none. */
export function windowCaptureOutcomeText(outcome: WindowCaptureOutcome): string | undefined {
  switch (outcome.status) {
    case 'captured':
    case 'cancelled':
      return undefined
    case 'permission_denied':
      return 'Screen Recording is not allowed for ADEA.'
    case 'busy':
      return 'A window is already being picked.'
    case 'timeout':
      return 'No window was picked in time.'
    case 'empty':
      return 'No image was captured.'
    case 'too_large':
      return 'That capture is too large.'
    case 'no_workspace':
      return 'Open a workspace first.'
    default:
      return 'The window could not be captured.'
  }
}

export type WindowCaptureService = Readonly<{
  status(): Promise<WindowCaptureStatus>
  /** Saves the opt-in and the shortcut; resolves the state after the change. */
  setSettings(settings: {
    enabled: boolean
    shortcut: WindowCaptureShortcut
  }): Promise<WindowCaptureStatus>
  /** Opens the system's window picker now. */
  captureNow(): Promise<WindowCaptureOutcome>
  /** Stops a pick in progress; the pending capture answers `cancelled`. */
  cancel(): Promise<void>
  /** Follows picks as they start and end, whoever started them; returns the unsubscribe. */
  watch?(listener: (capturing: boolean) => void): () => void
  /** macOS: opens Privacy & Security › Screen Recording. */
  openPermissionSettings(): Promise<void>
}>

/** Whether the OS lets the desktop app's notifications through; `unknown` shows no status. */
export type NotificationPermissionState = 'granted' | 'denied' | 'not_determined' | 'unknown'

export type NotificationPermissionStatus = Readonly<{
  state: NotificationPermissionState
  /** Whether the shell can open this platform's notifications pane. */
  canOpenSettings: boolean
}>

export type NotificationTestResult =
  | Readonly<{ sent: true }>
  /**
   * `not_allowed`: macOS neither showed it nor asked (an app it will not let ask stays unasked).
   * `no_notifier` and `no_service` are Linux's: `notify-send` is missing, or nothing answered it.
   */
  | Readonly<{
      sent: false
      reason: 'denied' | 'unavailable' | 'not_allowed' | 'no_notifier' | 'no_service'
    }>

export type NotificationPermissionService = Readonly<{
  status(): Promise<NotificationPermissionStatus>
  openSettings(): Promise<unknown>
  /** Sends one test notification the way the app sends every other one. */
  sendTest(): Promise<NotificationTestResult>
}>

/** What choosing a custom completion sound did; the shell keeps the copy, never the path. */
export type CustomCompletionSoundChoice =
  | Readonly<{ chosen: true; customName: string }>
  | Readonly<{
      chosen: false
      reason:
        | 'cancelled'
        | 'dialog_open'
        | 'unsupported_format'
        | 'too_large'
        | 'player_unavailable'
    }>

export type CompletionSoundService = Readonly<{
  preview(sound: CompletionSound): Promise<Readonly<{ played: boolean }>>
  /** The custom clip's file name, or null when none was added. */
  status(): Promise<Readonly<{ customName: string | null }>>
  chooseCustom(): Promise<CustomCompletionSoundChoice>
}>

/** Asks the desktop shell to show an app icon colourway in the Dock. */
export type AppIconService = Readonly<{
  /** Resolves whether the shell changed the icon now; false still means the pick is saved. */
  apply(variant: AppIconVariant): Promise<boolean>
}>

/** The update channel an installation follows, as defined by the shared framework. */
export type UpdateChannelSetting = UpdateChannel

/** Reads and persists the update channel: the framework's channel service shape. */
export type UpdatesService = UpdateChannelService
