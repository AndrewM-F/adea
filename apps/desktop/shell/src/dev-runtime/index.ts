import { registerChatAttachmentRuntime } from './attachments/register'
// The Dev Runtime host composition root: registers every production provider
// the shipped shell can serve onto the M10 channel authority, and fills every
// remaining registry operation with a typed-unavailable provider so no
// operation is ever "unknown" or falsely successful. The returned matrix is
// the acceptance evidence: each operation is either a reachable provider or a
// documented host-capability result (spec: every registered operation has a
// reachable production provider or an explicitly documented host capability
// result).
//
// Ownership: browser/device internals (#422), terminal internals (#396),
// worktree internals (#397), and supervision (#185) are other slices' code —
// this file only composes their existing registration seams.
import { realpathSync, rmdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { isPathInside } from '../path-contains'

import {
  deviceFolderHostId,
  parseFolderHostId,
  parseGitRemoteConfig,
  sshFolderHostId,
  type FolderHostId,
  type DevError,
  type DevOperation,
  type RuntimeSession,
  type RuntimeSessionWork,
} from '../../../../../packages/types/src/dev-runtime'
import type { ComponentManifest } from '../supervision/component-manifest'
import { createRecordStore } from '../supervision/records'
import { createProcessAdapter } from '../supervision/process-adapter'
import {
  createSupervisor,
  type Supervisor,
  type SupervisionAdapter,
} from '../supervision/supervisor'
import type { CarriedSessions } from './carried-sessions'
import { INTERNAL_DISPATCH_MARKER, type ChannelAuthority } from './channel/authority'
import type { ChannelGateway } from './channel/server'
import type { DesktopIdentityAuthority } from './channel/identity'
import { sameScope, type OwnerApprovalVerifier } from './authority'
import { createAuthorityAudit, type AuthorityAudit } from './audit'
import {
  createControlPlaneGrantSync,
  type ControlPlaneProjectIdResolver,
} from './control-plane-grants'
import {
  createProjectGrantAuthority,
  type ProjectGrantAuthority,
  type ProjectGrantRecord,
} from './grants'
import { createRootBookmarkAuthority, everyRootBookmark, type RootBookmarkAuthority } from './roots'
import { createSessionRootCheck, revokeReleasedRoots } from './project-roots'
import { createRepoRegistryStore, type RepoRegistryRecord } from './repos/registry-store'
import type { SupervisionRecord } from '../supervision/records'
import { registerBrowserDeviceRuntime, type BrowserDeviceRuntime } from './browser/register'
import type { AdeaOwnedService } from './browser/navigation-policy'
import { registerComputerUseRuntime, type ComputerUseRuntime } from './computeruse/register'
import type { ComputerUseEngine } from './computeruse/engine'
import type { MacPermissionService } from '../desktop-permissions'
import {
  registerProjectSessionRuntime,
  type ProjectSessionRuntime,
} from './project-session/register'
import { registerHarnessRuntime, type HarnessRuntimeRegistration } from './harness/register'
import { HARNESS_RUNS_FILE } from './harness/runs'
import { authorityStoreFile } from './project-session/store-file'
import {
  createCachedHarnessHistory,
  createControlGrantGate,
  createIdentityMemo,
  createKeyedIdentityMemo,
  createPeerRefHostResolver,
  fileIdentities,
  fileIdentity,
  isTerminalRunState,
  projectPlacementActivity,
  sessionResourceModeOf,
} from './index-hot-paths'
import type { HarnessDiscoverySource } from './discovery/types'
import type { CheckpointRestoreAdapter } from './harness/checkpoints'
import type { AcpLaneDriver } from './harness/acp-lane'
import type { HarnessMcpServer } from './harness/mcp-servers'
import type { MemoryStore } from '../memory/store'
import type { MemoryAgentTrace } from '../memory/provenance'
import type { HarnessInstallRunner } from './harness/install'
import { registerTerminalRuntime, type TerminalRuntimeRegistration } from './terminal/register'
import type { ShellDetectionDeps } from './terminal/shells'
import { createMachineMeta } from '../herdr-core/machine-meta'
import { createMachineAdea } from '../herdr-core/machine-adea'
import { createMachineRoots } from '../herdr-core/machine-roots'
import { createSshAskpass } from '../herdr-core/askpass'
import { createAskpassNotifier } from '../notifications/askpass-notifications'
import { chooseKnownHostsPath, createMachines } from '../herdr-core/machines'
import {
  machineLivenessFor,
  withMachineLiveness,
  type MachineLiveness,
} from '../herdr-core/machine-liveness'
import { ADEA_CORE_SESSION } from '../herdr-core/transport'
import { registerMachineMetaRuntime } from './machines/meta-register'
import { machineTerminalTargets, registerMachinesRuntime } from './machines/register'
import {
  controlGrantSources,
  registerControlLinksRuntime,
  sshTargetAccess,
} from './machines/control-register'
import { registerDirectMachineClient } from './machines/direct-client'
import { registerMachineAdeaRuntime } from './machines/adea-register'
import type { LanBrowser } from '../lan/lan-discovery'
import { completeRuntimeRegistration } from './registration'
import { createFolderSyncPeerHost } from './folder-sync/peer-sync-host'
import { projectRootOf, registerFolderSyncRuntime } from './folder-sync/register'
import {
  createFolderSyncAcceptedStore,
  createFolderSyncPairStore,
  folderSyncDir,
} from './folder-sync/store'
import { createPeerDevRuntimeHost, peerCommand } from './peer/peer-host'
import type { RoamSession } from '../local-agent/roam-routes'
import type { PeerDevHost } from '../pi-device/direct-dev'
import { startPeerDevBridge, type PeerDevBridge } from '../pi-device/peer-dev-bridge'
import { directPairLabel } from '../pi-device/direct-machines'
import {
  controlGrantsPath,
  createControlGrantStore,
  isSshTarget,
  SSH_TARGETS_MIGRATION,
} from '../pi-device/control-grants'
import { projectFoldersContext, registerProjectFoldersRuntime } from './projects/folders-register'
import { createProjectFolderStore, projectFoldersPath } from './projects/project-folders'
import { createProjectInstanceStore, projectInstancesPath } from './projects/project-instances'
import { createDeviceDirectMachines, type DirectMachines } from '../pi-device/direct-machines'
import type { CoreHost } from '../herdr-core'
import { registerResourcesRuntime, type ResourcesSupervisionView } from './resources/register'
import type { ResourceSample } from './resources/metrics'
import {
  createCleanupPolicyAuthority,
  type CleanupFacts,
  type CleanupPolicyAuthority,
} from './resources/policy'
import { createProcessSampler } from './resources/sample-processes'
import { createCappedCommandRunner, type CappedCommandRunner } from './resources/capped-command'
import { withLinuxProcAnswers } from './resources/linux-proc-ports'
import { linuxFootprintReader } from './resources/process-footprint'
import { observeSessionPorts } from './resources/session-ports'
import { createPlacementObserver } from './peer/placement-observation'
import {
  createPeerPreviewStream,
  type PeerPreviewSelection,
  type PeerPreviewTarget,
} from './peer/preview-stream'
import {
  createForeignStopAuthority,
  createLiveIdentityObserver,
  type ForeignSignal,
} from './resources/foreign-stop'
import { createMachineInventory, type MachineStats } from './resources/machine-inventory'
import { createResourcePreferenceStore } from './resources/preferences'
import {
  createJanitorAuthority,
  pruneJanitorWorktree,
  readJanitorIgnoredPaths,
  readJanitorWorktreeFacts,
} from './resources/janitor'
import { expandSearchFolders } from './resources/janitor-model'
import { createWorktreeStorage } from './resources/worktree-storage'
import { createRetainedDataProjection } from './resources/retained-data'
import { createCleanupWorktreeFacts, type OwnedResourceRef } from './resources/cleanup-facts'
import { createHarnessUsageAdapter, createTypedUnavailableUsageAdapter } from './usage/on-device'
import { createUsageService, type UsageService } from './usage/service'
import { ccusageStatePath, createCcusageHost, type UsageAccountHome } from './usage/ccusage'
import { createOnlinePrices } from './usage/online-prices'
import { nonessentialTrafficDisabled } from '../network-policy'
import { registerUsageRuntime } from './usage/register'
import { createDesignStore, designStatePath } from './design/store'
import { registerDesignRuntime } from './design/register'
import {
  createGitButlerHost,
  readExecutionModePreference,
  readWorktreeCopyEnv,
  readWorktreeLocation,
  type GitButlerHost,
} from '../gitbutler/host'
import { readResumeAfterLimitReset } from './harness/limit-recovery-host'
import { withGitButlerSessions } from '../gitbutler/driver'
import { createGitButlerTerminalTurns } from '../gitbutler/terminal-turns'
import { registerGitButlerRuntime } from './gitbutler/register'
import { registerPrerequisitesRuntime } from './prerequisites/register'
import { createHostPrerequisiteService } from '../prerequisites'
import { registerSkillsRuntime } from './skills/register'
import { createCcusageInstaller } from '../ccusage/install'
import type {
  Project,
  ProjectFolder,
  RetainedDataRecord,
  Scope,
} from '../../../../../packages/types/src/dev-runtime'
import { registerWorktreeRuntime } from './worktrees/register'
import { createProjectActionsHost } from './project-actions/host'
import { registerProjectActionsRuntime } from './project-actions/register'
import { registerTaskFolderRuntime } from './task-folders/register'
import { createNewProjectFolder } from './projects/create-new'
import {
  createWorktreeService,
  type WorktreeRecord,
  type WorktreeService,
} from './worktrees/service'
import { INDEX_SETTLE_MS } from './worktrees/prepared-pool'
import { WorktreeError } from './worktrees/errors'
import type { WorktreeRunning } from './worktrees/cleanup-plan'
import { runGit, runGitChecked } from './worktrees/git-run'
import {
  createWorktreeSessionEnvironment,
  type WorktreeEnvironmentSession,
  type WorktreeSessionEnvironment,
} from './execution/worktree-session-environment'
import { registerProjectScanRuntime } from './projects/register'
import { createManagedCloneAuthority } from './projects/clone'
import { autoAdoptBindings } from './repos/auto-adopt'
import { MANAGED_WORKTREES_DIR } from './repos/managed'
import { registerRepoRuntime } from './repos/register'
import { registerFilesRuntime } from './files/register'
import { registerGitRuntime } from './git/register'
import { registerGithubRuntime, type GhRunner, type GithubRepoContext } from './github/register'
import { registerGitlabRuntime, type GlabRunner } from './gitlab/register'
import { createCredentialVault, type CredentialVault } from './vault'
import { registerConnectionsRuntime, type ConnectionsRuntime } from './connections/register'
import { workspaceAuditFile } from './connections/store'
import { harnessFamilySpec } from './discovery/families'
import {
  createLatestVersionCache,
  resolveHarnessUpdate,
  runHarnessUpdate,
  targetHarnessUpdate,
} from './harness/update'
import { createGitRemoteEnvResolver } from './connections/transport-env'
import { createPiSessionResolver } from './pi-sessions/resolver'
import type { PiDeviceLocalHost } from '../pi-device/local-credentials'
import { createHostExecutionProviders, type HostExecutionProviders } from './execution'
import { readSandboxKits, readSandboxSource } from './execution/sandbox/preferences'
import { createSbxRunner, findSbx } from './execution/sandbox/sbx'
import { trustHarnessFolder } from './harness/folder-trust'
import { sbxCredentialsFile } from './execution/sandbox/credential-binding'
import { registerSandboxRuntime } from './execution/sandbox/register'
import { createLocalForwards } from './execution/sandbox/local-forwards'
import { createSandboxSessions, type SandboxSessions } from './execution/sandbox/sessions'
import { fileSandboxStore } from './execution/sandbox/store'
import { machinePrerequisitesOf } from './execution/prerequisites'
import type { MachinePrerequisites } from '../../../../../packages/types/src/machine-prerequisites'
import type { PeerUsageSnapshot } from '../../../../../packages/types/src/peer-usage-limits'

export type DevRuntimeHost = Readonly<{
  roots: RootBookmarkAuthority
  vault: CredentialVault
  grants: ProjectGrantAuthority
  browserDevices: BrowserDeviceRuntime
  computerUse: ComputerUseRuntime
  /** Present only when a verified scope exists at composition time. */
  projectSession?: ProjectSessionRuntime
  /**
   * Makes the warm sandbox when Sandbox is the default of the project worked in last; the shell
   * calls it after a preferences save. Absent without a Sandbox provider.
   */
  prewarmSandbox?: () => void
  /** Present only when a verified scope exists at composition time. */
  repos?: ReturnType<typeof registerRepoRuntime>
  /** Present only when a verified scope exists at composition time. */
  harness?: HarnessRuntimeRegistration
  /** Local encrypted attachment operations; present with a verified session/event host. */
  attachments?: ReturnType<typeof registerChatAttachmentRuntime>
  /** Workspace connections (ADR 0012); present with a verified scope. */
  connections?: ConnectionsRuntime
  worktrees: ReturnType<typeof registerWorktreeRuntime>
  /** The Local (#327) and Worktree (#328) execution providers on this host (adea#325); present
   *  with a verified scope. */
  execution?: HostExecutionProviders
  /** The ONE worktree service of this composition (present with a verified
   *  scope): session validation, the worktree register, the terminal/files/
   *  git/github resolvers, and the repo registry's primary-checkout
   *  reconciliation all read the same instance. */
  worktreeService?: WorktreeService
  /** Present only when a verified scope exists at composition time (#399). */
  files?: ReturnType<typeof registerFilesRuntime>
  /** Present only when a verified scope exists at composition time (#399). */
  git?: ReturnType<typeof registerGitRuntime>
  /** Present only when a verified scope exists at composition time (#423). */
  github?: ReturnType<typeof registerGithubRuntime>
  /** Present only when a verified scope exists at composition time. */
  gitlab?: ReturnType<typeof registerGitlabRuntime>
  terminal?: TerminalRuntimeRegistration
  /** Present only when a verified scope exists at composition time. */
  resources?: ReturnType<typeof registerResourcesRuntime>
  /** Present only when the component manifest was composed in (#424): the
   *  held supervision engine other slices register their processes with. */
  supervision?: Supervisor
  /** The durable launch/exit journal the held engine appends to (#424). */
  supervisionRecords?: { list(): readonly SupervisionRecord[] }
  /** Present only when a verified scope exists at composition time. */
  cleanupPolicies?: CleanupPolicyAuthority
  usage?: UsageService
  /**
   * Runs Dev work the person's other machines ask of this one through the account relay
   * (adea#315); present with a verified scope. pi-device/index.ts hands it each admitted request.
   */
  accountPeerDev?: PeerDevHost
  /** Direct-pair host, using the serve grant store; also available without a loopback bridge. */
  directPeerDev?: PeerDevHost
  registration: ReturnType<typeof completeRuntimeRegistration>
  /**
   * Releases what this composition holds on longer-lived objects: its binding listener, its
   * terminal backend's Core subscriptions and streams, and its git watchers. A recomposition (a
   * workspace switch, sign-in or sign-out) retires the previous host through this; before it,
   * every replaced host stayed subscribed and reachable for the life of the app. Processes keep
   * running: terminals live on in Core and are found again by the next composition.
   */
  /** Stops every project action still running: nothing could show or stop it after this host. */
  stopActions(): Promise<void>
  dispose(): void
}>

export type CreateDevRuntimeHostInput = {
  authority: ChannelAuthority
  /**
   * The app log (`logs/shell.log`). Diagnostic lines a device run reads: each harness launch's
   * lane and model, terminal input ownership changes, and what each terminal has in front.
   */
  log?: (line: string) => void
  /** Full-duplex gateway for stream protocols (terminal/browser/device). */
  gateway?: ChannelGateway
  dataDir: string
  /** The verified local-lane scope; commands outside it fail at the gate. */
  scope: { accountId: string; workspaceId: string; runtimeNodeId: string } | undefined
  identity: DesktopIdentityAuthority
  readRemoteChild?: Parameters<typeof registerProjectSessionRuntime>[0]['readRemoteChild']
  /**
   * Trusts each session's folder in a terminal harness's own config before it starts, so Claude
   * Code, Codex and Gemini open without their trust prompt (harness/folder-trust.ts). The app turns
   * it on; a host composed without it (tests) never writes the person's harness config.
   */
  trustHarnessFolders?: boolean
  /** Isolated provider accounts (adea#403): the environment one launch under a profile gets. */
  providerProfileEnv?: (
    profileId: string,
    family: string | undefined
  ) => Promise<Readonly<Record<string, string>>>
  /** The other provider accounts, whose sessions the Usage app counts too. */
  usageAccountHomes?: () => readonly UsageAccountHome[]
  /**
   * This machine's latest usage-limit rows for the person's other machines (adea#403): answers
   * `peer.usage.limits` over a direct pairing and the account relay. Absent, neither offers it.
   */
  usageLimitsSnapshot?: () => Promise<PeerUsageSnapshot>
  /** This machine's Pi Roam while it is in use, for the person's other devices (adea#472). */
  roam?: () => RoamSession | undefined
  /** This machine's running Pi host, whose sessions Dev reads (read-only) for its own workspace. */
  piHost?: () => PiDeviceLocalHost | undefined
  /** The shipped `resources/ccusage` lockfile folder the Usage app installs ccusage from
   *  (ccusage/install.ts); defaults to the checkout's. */
  ccusageShippedDir?: string
  /** Installed App Library apps' sidecar MCP servers for a harness launch in a folder. */
  appMcpServers?: (
    cwd: string | undefined
  ) => readonly HarnessMcpServer[] | Promise<readonly HarnessMcpServer[]>
  /** Told the root bookmarks a removed project gave up, which apps' sidecars know it by. */
  appProjectsReleased?: (bookmarkIds: readonly string[]) => void
  /**
   * How a waiting SSH question reaches the person when Settings, Machines is not open: the shell's
   * fixed OS notification (notifications/askpass-notifications.ts). Absent, nothing is sent.
   */
  askpassNotification?: Readonly<{
    windowFocused: () => boolean
    enabled: () => boolean
    request: () => void
  }>
  /** The GitButler host (tests inject one); defaults to the user's own `but`. */
  gitButlerHost?: GitButlerHost
  /** Required: durable single-use owner-approval authority (M10 #34). */
  approvalVerifier: OwnerApprovalVerifier
  audit?: AuthorityAudit
  /** Deterministic environments inject the vault's key store; production
   *  omits it and the vault uses the OS credential store. */
  credentialStore?: import('./vault').VaultKeyStore
  /** The machines paired directly, shared with the local agent that runs turns on one of them. */
  directMachines?: DirectMachines
  /** Nearby ADEA machines on the LAN; the system's multicast DNS browser unless a test names one. */
  lanBrowser?: LanBrowser
  /**
   * The data directory of `adea serve` on this machine, whose control grants Settings › Machines
   * lists beside the app's own. Absent: only the app's own grants.
   */
  serveDataDir?: string
  /**
   * Whether `adea serve` hands admitted Dev requests over a loopback bridge (adea#315).
   * Default on with `serveDataDir`; co-located callers can disable it and use `directPeerDev`.
   */
  peerDevBridge?: boolean
  /**
   * The data directory whose control grants admit this account's machines and sessions over the
   * relay (adea#315). Default `dataDir`, the app's own; `adea serve` gates the relay with its own
   * store, beside the direct pairs' grants (adea#407).
   */
  accountGrantsDir?: string
  /** Owner-only runtime root (harness credential launch pipes live beneath it). */
  runtimeRoot: string
  /** The app's Herdr Core host; without it terminal stays typed-unavailable. */
  core?: CoreHost
  /** Sessions carried between scopes at sign-in (`carry-over.ts`): their terminals follow. */
  carried?: readonly CarriedSessions[]
  /** Whether to register SSH machines. A headless direct host only serves its own machine. */
  sshMachines?: boolean
  /** Test seam: where terminal shells are looked for (see terminal/shells.ts). */
  shellDetection?: ShellDetectionDeps
  /**
   * Whether a harness launched into a terminal runs inside the login shell (the default) or as the
   * terminal's program; see `RegisterTerminalRuntimeInput.harnessInShell`.
   */
  harnessInShell?: boolean
  runLsof?: () => Promise<string>
  resolveDns?: (hostname: string) => Promise<readonly { address: string; family: 4 | 6 }[]>
  ownedServices?: () => readonly AdeaOwnedService[]
  /** The shell's open-files dialog, for a browser lane page's file input. */
  pickFiles?: (request: Readonly<{ multiple: boolean }>) => Promise<readonly string[]>
  publish?: (event: string, payload: unknown) => void
  /** Test seams: inject constructed subsystems instead of production ones. */
  worktreeService?: WorktreeService
  /** Test seam: the prerequisite answers the execution providers read; production adapts this
   *  host's #330 prerequisite service. */
  executionPrerequisites?: MachinePrerequisites
  /** Overrides the harness installer runner (tests script it; production runs the official installer). */
  harnessInstallRunner?: HarnessInstallRunner
  /** Overrides the harness attach replay bound (tests only; production replays the newest 500). */
  streamReplayLimit?: number
  /**
   * M10 #30: the discovery sources the explicit rescan
   * (`dev.harness.inventoryRefresh`) probes. The shipped shell passes the
   * local-executable source; absent, the harness inventory is read-only.
   */
  discoverySources?: readonly HarnessDiscoverySource[]
  /** Scan once at start and renew a stale observation in the background. Default: on, off in tests. */
  keepInventoryFresh?: boolean
  /**
   * Test-only: let `dev.project.clone` admit `file://` remotes (local fixture
   * origins). The shipped shell (`bun/index.ts`) never sets it, so production
   * accepts only https and ssh remotes.
   */
  allowLocalCloneRemotes?: boolean
  /** Prepared worktree pool (latency hedge for New session with worktrees on):
   *  ready checkouts kept per repository. 0 keeps it off. Absent, the shipped
   *  shell (the composition that names its shipped resources, `ccusageShippedDir`)
   *  keeps SHIPPED_PREPARED_WORKTREES and test compositions keep none. */
  preparedWorktrees?: number
  /** Overrides the ACP lane driver (#32; tests inject scripted handshakes). */
  acpDriver?: AcpLaneDriver
  /** Test composition seams; the shipped shell supplies no restore adapter. */
  checkpointRestoreAdapter?: CheckpointRestoreAdapter
  checkpointRestoreTimeoutMs?: number
  /**
   * ADR 0012 workspace memory: the shell's one memory store (shared with the
   * legacy `memory_*` commands). Launches inject the session workspace's
   * preamble and `dev.memory.propose` stores pending proposals through it;
   * absent, launches inject nothing and proposals refuse typed.
   */
  memory?: MemoryStore
  /** Overrides the #471 permission service for the computer-use lanes (#472). */
  macPermissions?: MacPermissionService
  /** Overrides the computer-use input engine (#472; tests inject scripted ones). */
  computerUseEngine?: ComputerUseEngine
  /** Samples OS metrics for the supervised PIDs (bounded, pull-based).
   *  #424: absent composes the real fixed-argv `ps` sampler. */
  sampleProcesses?: (
    pids: readonly number[]
  ) => Promise<readonly ResourceSample[]> | readonly ResourceSample[]
  /** #424: the bundled component manifest. When present the composition
   *  constructs and holds the M10 supervision engine over its durable
   *  journal and binds the resources surface to it: listings prove from the
   *  journal joined against the engine's live snapshot, and stop delegates
   *  to the engine's public stop (identity re-proven before any signal).
   *  Without it (and without a scripted `supervision` override) resource
   *  listings stay truthful-empty and process stop fails closed. */
  componentManifest?: ComponentManifest
  /** #424: overrides the supervision process adapter (tests script one;
   *  production defaults to the fixed-argv host adapter). Requires
   *  `componentManifest`. */
  supervisionAdapter?: SupervisionAdapter
  /** #424: overrides the supervision journal directory (defaults to
   *  `<dataDir>/dev-runtime/supervision`). Requires `componentManifest`. */
  supervisionRecordsDir?: string
  /** #424: narrow read-only view of the supervision engine (snapshot plus
   *  the public stop API). Overrides the engine the composition constructs
   *  from `componentManifest` (tests script one). Without either, resource
   *  listings stay truthful-empty and process stop fails closed with
   *  `capability_unavailable`. */
  supervision?: ResourcesSupervisionView
  /** #424: the durable journal inventory entries are proven from. Overrides
   *  the journal of the constructed engine (tests script one). */
  supervisionRecords?: { list(): readonly SupervisionRecord[] }
  /** #424: retained-data breakdown source (terminal/checkpoint/templates).
   *  Absent composes the real read-only projection over the local stores. */
  retainedData?: () => readonly RetainedDataRecord[]
  /** #424: usage adapter cache; absent composes the real service over the
   *  on-device adapters (harness session counts and wall-clock durations from
   *  the durable run history, terminal durable-history bytes from the sealed
   *  checkpoint segments) plus typed-unavailable rows for file-stream bytes
   *  and provider-billed usage. */
  usage?: UsageService
  /** Machine-wide resources: the bounded, fixed-argv command runner for the
   *  `ps`/`lsof` observations. Absent composes the real capped runner on
   *  macOS only; elsewhere foreign inventory and foreign stop stay
   *  unavailable (tests script one). */
  runResourceCommand?: CappedCommandRunner
  /** Machine-wide resources: overrides the signal sender for foreign stop. */
  foreignSignal?: ForeignSignal
  /** Machine-wide janitor: a scripted authority overrides the whole seam. */
  janitor?: ReturnType<typeof createJanitorAuthority>
  /** Machine-wide janitor: overrides the default scan roots (the register's
   * authorized repository roots). */
  janitorScanRoots?: () => readonly string[]
  /** Machine-wide resources: overrides the machine memory/CPU/disk reader. */
  machineStats?: () => MachineStats
  /** #424: live worktree facts for cleanup-policy evaluation; absence fails
   *  the evaluation closed (never satisfied). Absent composes the real
   *  read-only adapter over the worktree service when one is composed. */
  cleanupWorktreeFacts?: (worktreeId: string) => CleanupFacts | undefined
  /** #423: scripted gh transport (tests inject one; production spawns `gh`). */
  runGh?: GhRunner
  /** Scripted glab transport (tests inject one; production spawns `glab`). */
  runGlab?: GlabRunner
  /** #399 residue: overrides the git status watcher's production seams
   *  (tests script them; production uses recursive `fs.watch` plus the
   *  `setTimeout` scheduler, and an unwatchable platform degrades — typed
   *  `mode: 'degraded'`, never a crash). */
  /** Control Plane #5 F-03 (adea#250): maps a desktop grant to its Control Plane `prj_`/`wsp_`
   *  ids. With it, the host keeps the Local Control Plane grants snapshot current; without it,
   *  no snapshot is written and a Local Control Plane composed with the snapshot path refuses
   *  every start. */
  controlPlaneProjectIds?: ControlPlaneProjectIdResolver
  gitStatusWatcher?: {
    openWatcher?: import('./git/status-watcher').OpenWatcher
    schedule?: import('./git/status-watcher').Scheduler
  }
}

export function createDevRuntimeHost(input: CreateDevRuntimeHostInput): DevRuntimeHost {
  if (!input.approvalVerifier) {
    throw new Error('the Dev Runtime host requires an owner approval verifier')
  }
  if (!input.identity) {
    throw new Error('the Dev Runtime host requires the desktop identity authority')
  }

  // M10 #34 grant authorities. A missing verifier fails construction, so the
  // shell can never boot into a state where owner consent is structural only.
  // The workspace's one audit trail: the connections audit file the shell
  // writes without an injected sink. Root bookmark grants and revocations
  // (Remove project) land there too, so they are never silent.
  const workspaceAudit =
    input.audit ??
    (input.scope
      ? createAuthorityAudit({ file: workspaceAuditFile(input.dataDir, input.scope) })
      : undefined)
  const roots = createRootBookmarkAuthority({
    dataDir: input.dataDir,
    ...(workspaceAudit ? { audit: workspaceAudit } : {}),
    approvalVerifier: input.approvalVerifier,
  })
  const vault = createCredentialVault({
    dataDir: input.dataDir,
    ...(input.audit ? { audit: input.audit } : {}),
    approvalVerifier: input.approvalVerifier,
    // Deterministic environments (Linux CI, tests) inject a scripted store;
    // production omits it and the vault uses the OS credential store.
    ...(input.credentialStore ? { credentialStore: input.credentialStore } : {}),
  })
  // Control Plane #5 F-03 (adea#250): with a Control Plane id resolver, every grant change
  // rewrites the snapshot a Local Control Plane reads through CONTROL_PLANE_PROJECT_GRANTS_FILE.
  // A failed write keeps the grant change, removes the stale snapshot so the Control Plane sees
  // no grant (fail closed), and surfaces in the audit log.
  const controlPlaneGrants = input.controlPlaneProjectIds
    ? createControlPlaneGrantSync({
        dataDir: input.dataDir,
        roots,
        resolveIds: input.controlPlaneProjectIds,
      })
    : undefined
  const syncControlPlaneGrants = (records: ReadonlyArray<ProjectGrantRecord>) => {
    if (!controlPlaneGrants) return
    try {
      controlPlaneGrants.sync(records)
    } catch {
      input.audit?.append({
        action: 'grant.control_plane_snapshot',
        subjectId: 'control-plane-project-grants',
        outcome: 'failed',
        detail: { reason: 'snapshot write failed' },
      })
    }
  }
  const grants = createProjectGrantAuthority({
    dataDir: input.dataDir,
    roots,
    vault,
    ...(input.audit ? { audit: input.audit } : {}),
    approvalVerifier: input.approvalVerifier,
    onChange: syncControlPlaneGrants,
  })
  syncControlPlaneGrants(grants.all())

  // Workspace connections (ADR 0012): the active scope's git hosting and
  // harness account bindings. Every credentialed git/gh/glab child and every
  // harness launch below resolves through this one seam; it reads only the
  // active scope's partition, so no workspace ever borrows another's binding.
  let harness: HarnessRuntimeRegistration | undefined
  // Terminal input and placement read the run journal through this: unchanged
  // runs reuse one projection instead of deep-copying every run per line.
  const cachedHistory = createCachedHarnessHistory({
    files: [
      join(input.dataDir, HARNESS_RUNS_FILE),
      join(input.dataDir, 'dev-runtime', 'harness', 'runs.json'),
    ],
    list: () => harness?.history.list() ?? [],
  })
  const historySnapshot = () => cachedHistory.snapshot()
  const latestVersions = createLatestVersionCache({ offline: nonessentialTrafficDisabled() })
  const connections = input.scope
    ? registerConnectionsRuntime({
        authority: input.authority,
        dataDir: input.dataDir,
        scope: input.scope,
        vault,
        ...(workspaceAudit ? { audit: workspaceAudit } : {}),
        ...(input.publish ? { publish: input.publish } : {}),
        // Every discovered family is listed; one that takes no account simply has none to pick.
        discoveredHarnesses: () => harness?.discoveredFamilies() ?? [],
        renewHarnesses: async () => harness?.renewInventory(),
        updater: {
          resolve: (entry) => {
            const resolved = entry.executable
              ? resolveHarnessUpdate({
                  executable: entry.executable,
                  spec: harnessFamilySpec(entry.harnessId),
                })
              : undefined
            return resolved && { ...resolved, harnessId: entry.harnessId }
          },
          latest: (source) => latestVersions.read(source),
          refreshLatest: (sources) => latestVersions.refresh(sources),
          run: async (update) => {
            await runHarnessUpdate(
              targetHarnessUpdate(
                update,
                update.latestSource ? latestVersions.read(update.latestSource) : undefined
              )
            )
            if (update.latestSource) latestVersions.forget(update.latestSource)
            await harness?.rescan(update.harnessId)
            if (update.latestSource) await latestVersions.refresh([update.latestSource])
          },
        },
        signIn: async (harnessId) => {
          if (!harness)
            throw {
              code: 'capability_unavailable',
              retryable: true,
              message: 'the harness runtime is not ready yet',
            }
          await harness.signIn(harnessId)
        },
      })
    : undefined
  const gitRemoteEnv = connections
    ? createGitRemoteEnvResolver(connections.resolveGitHosting)
    : undefined

  // The capability snapshot is the channel's own probe operation: it reports
  // grants for the verified scope truthfully.
  input.authority.registerCommandProvider('dev.capability.snapshot', (command, identity) =>
    input.authority.capabilitySnapshot(command.scope, identity)
  )

  // ADR 0011: production composes exactly one worktree service per verified
  // scope (tests may inject one). It reads repositories from the single
  // `dev.repo.*` registry, so a repository adopted through the registry is
  // immediately a source for worktree creation and its primary checkout is a
  // worktree record sessions can bind to.
  // Repository-defined project actions (adea#396): `.adea/actions.json`, owner approvals and runs.
  // The worktree service reads its approved worktree setup through the same host.
  const projectActions = input.scope
    ? createProjectActionsHost({ dataDir: input.dataDir })
    : undefined
  const worktreeService: WorktreeService | undefined =
    input.worktreeService ??
    (input.scope
      ? createWorktreeService({
          dataDir: input.dataDir,
          runtimeNodeId: input.scope.runtimeNodeId,
          roots,
          ...(projectActions ? { resolveBootstrap: projectActions.resolveWorktreeSetup } : {}),
          ...(input.audit ? { audit: input.audit } : {}),
          ...(preparedWorktreesFor(input)
            ? { preparedWorktrees: { size: preparedWorktreesFor(input) } }
            : {}),
          settleIndexMs: INDEX_SETTLE_MS,
        })
      : undefined)
  // GitButler (Settings › Source control): the user's own `but`, the consent-gated installer and
  // the Worktrees switch. With worktrees OFF, sessions share the main checkout on GitButler branches.
  const gitButler: GitButlerHost =
    input.gitButlerHost ?? createGitButlerHost({ dataDir: input.dataDir })
  registerGitButlerRuntime({ authority: input.authority, host: gitButler })
  const gitButlerSessionTitle = (id: string): string | undefined => {
    const title = (projectSession?.getSession(id) as { title?: unknown } | undefined)?.title
    return typeof title === 'string' ? title : undefined
  }
  const gitButlerTerminalTurns = createGitButlerTerminalTurns({
    host: gitButler,
    sessionTitle: gitButlerSessionTitle,
  })
  // Execution prerequisites (#330): Git, GitButler and Docker Sandboxes on this machine, for
  // Settings › Machines › Execution, onboarding and the new-session menu, here or from a peer.
  const prerequisiteService = createHostPrerequisiteService({ dataDir: input.dataDir, gitButler })
  registerPrerequisitesRuntime({ authority: input.authority, service: prerequisiteService })
  // Plugins › Skills: inventory, search and preview with no account behind them, and plan and
  // apply for installs ADEA records in its own data folder.
  registerSkillsRuntime({ authority: input.authority, dataDir: input.dataDir })
  // The host-owned service reads the durable worktree file on every lookup; keep
  // its records indexed by that file's identity while repeated commands run.
  // Injected test services keep their direct `getWorktree` path.
  const cachedWorktreeRecords =
    input.worktreeService === undefined && input.scope && worktreeService
      ? createIdentityMemo({
          identity: () =>
            fileIdentity(join(input.dataDir, 'dev-runtime', 'worktrees', 'worktrees.json')),
          load: () => {
            const byId = new Map<string, WorktreeRecord>()
            for (const record of worktreeService.listWorktrees({ scope: input.scope! }))
              if (!byId.has(record.id)) byId.set(record.id, record)
            return byId
          },
        })
      : undefined
  /** Non-throwing lookup for the resolver seams: an unknown or out-of-scope
   *  worktree is `undefined`; every other failure (corrupt state) surfaces. */
  const lookupWorktree = (worktreeId: string): WorktreeRecord | undefined => {
    if (!worktreeService || !input.scope) return undefined
    try {
      if (cachedWorktreeRecords) return cachedWorktreeRecords.get().get(worktreeId)
      return worktreeService.getWorktree(input.scope, worktreeId)
    } catch (error) {
      if (error instanceof WorktreeError && error.code === 'not_found') return undefined
      throw error
    }
  }
  // A Worktree session's own worktree is archived, restored and deleted with it (#336 Q32).
  const worktreeEnvironment: WorktreeSessionEnvironment | undefined =
    input.scope && worktreeService
      ? createWorktreeSessionEnvironment({
          scope: input.scope,
          worktrees: worktreeService,
          sessions: (): readonly WorktreeEnvironmentSession[] =>
            projectSession?.localSessions() ?? [],
          handoffDir: join(input.dataDir, 'dev-runtime', 'worktrees', 'handoff'),
          git: (args, cwd, options) => runGit(args, { cwd, timeoutMs: 120_000, ...options }),
        })
      : undefined
  // Folder authority over a project's lifetime: Remove project revokes the
  // root bookmarks no remaining project uses, and every harness start
  // re-proves the session's root (revoked, missing, symlinked or replaced
  // roots refuse before anything spawns).
  const repoRegistry = createRepoRegistryStore(input.dataDir)
  const repoRegistryFile = join(input.dataDir, 'dev-runtime', 'repos', 'registry.json')
  const scopedReposMemo = createIdentityMemo({
    identity: () => fileIdentity(repoRegistryFile),
    load: () =>
      input.scope
        ? repoRegistry.load().filter((entry) => sameScope(entry.scope, input.scope!))
        : [],
  })
  const scopedRepos = () => scopedReposMemo.get()
  const assertSessionRoot = input.scope
    ? createSessionRootCheck({
        roots,
        scope: input.scope,
        findWorktree: lookupWorktree,
        listRepos: scopedRepos,
      })
    : undefined
  // Remote-only projects (ADR 0011): `dev.project.clone` places a managed
  // bare clone in owner-only app data, and unbinding such a project removes
  // it through the quarantine path once all of its worktrees are cleaned.
  const managedClones = input.scope
    ? createManagedCloneAuthority({
        dataDir: input.dataDir,
        scope: input.scope,
        ...(worktreeService ? { worktreeService } : {}),
        ...(input.audit ? { audit: input.audit } : {}),
        ...(input.allowLocalCloneRemotes === true ? { allowLocalRemotes: true } : {}),
      })
    : undefined
  // Late-bound so the import-time auto-adopt hook can reach the repository
  // registry that composes below (the project register comes first, and the
  // hook must not delay or fail the command that just bound the project).
  let repos: ReturnType<typeof registerRepoRuntime> | undefined
  // Late-bound the same way: the worktree registrar composes below and owns
  // where a repository's worktrees (and its prepared checkouts) live.
  let worktreeRuntime: ReturnType<typeof registerWorktreeRuntime> | undefined
  /** A repository's prepared checkouts go with its last project (never blocks), then Adea's own
   *  worktree folder for it once nothing is left in it (a user's managed worktree keeps it). */
  const discardPreparedOf = async (records: readonly RepoRegistryRecord[]): Promise<void> => {
    for (const record of records) {
      await worktreeRuntime?.discardPrepared(record)
      if (record.layout === 'bare_managed') continue
      try {
        rmdirSync(join(input.dataDir, MANAGED_WORKTREES_DIR, record.id))
      } catch {
        // Never created, or it still holds worktrees.
      }
    }
  }
  const discardPreparedFor = (repoIds: readonly string[]): Promise<void> =>
    discardPreparedOf(scopedRepos().filter((entry) => repoIds.includes(entry.id)))
  const piSessions =
    input.scope && input.piHost
      ? createPiSessionResolver({ scope: input.scope, host: input.piHost })
      : undefined
  // Sandbox sessions (adea#329), late-bound: the Sandbox provider composes with the other
  // execution providers below, after the session register and the terminal runtime.
  let sandboxSessions: SandboxSessions | undefined
  const projectSession = input.scope
    ? registerProjectSessionRuntime({
        sandbox: () => sandboxSessions,
        assertSessionInputAvailable: (id) => harness?.checkpoints.assertInputAvailable(id),
        authority: input.authority,
        dataDir: input.dataDir,
        scope: input.scope,
        ...(input.readRemoteChild ? { readRemoteChild: input.readRemoteChild } : {}),
        ...(piSessions ? { piSessions } : {}),
        assertRemoteScopeCurrent: () => input.identity.assertCommandScope(input.scope!),
        ...(input.publish ? { publish: input.publish } : {}),
        validateSessionCreation: (body) => {
          const worktree = lookupWorktree(body.worktreeId)
          if (!worktree) {
            throw {
              code: 'not_found',
              retryable: false,
              message: 'session creation requires a registered worktree on this runtime node',
            } satisfies DevError
          }
          // Any live checkout binds, the primary included; a removed one never.
          if (
            worktree.archived ||
            worktree.lifecycle === 'cleaned' ||
            worktree.lifecycle === 'quarantined'
          ) {
            throw {
              code: 'invalid_state',
              retryable: false,
              message: 'session creation requires a live, unarchived worktree',
            } satisfies DevError
          }
          // Nothing can run in a folder that was moved or deleted; a session there is only a dead tab.
          if (!statSync(worktree.canonicalRoot, { throwIfNoEntry: false })?.isDirectory()) {
            throw {
              code: 'not_found',
              retryable: false,
              message: `Project folder is missing: ${worktree.canonicalRoot}`,
            } satisfies DevError
          }
          return { folderPath: worktree.canonicalRoot, worktreeKind: worktree.kind }
        },
        // Import resolves the authorized root fail-closed through the roots
        // authority: unknown, revoked, drifted, or replaced bookmarks refuse
        // before any project record exists.
        resolveImportRoot: (rootBookmarkId) => {
          const bookmark = roots.validate({ scope: input.scope!, bookmarkId: rootBookmarkId })
          return { canonicalRoot: bookmark.canonicalRoot }
        },
        // The clone-URL import kind mints its bookmark through the same
        // roots authority after the bounded clone lands inside the
        // authorized destination; the approve action over the scope-bound
        // channel is the owner confirmation for both.
        authorizeRoot: (absolutePath, label) => {
          const minted = roots.authorize({ scope: input.scope!, absolutePath, label })
          return { id: minted.id }
        },
        releaseProjectRoots: ({ removed, remaining }) => {
          // The records are read before the release mutates the registry: the
          // prepared checkouts are found through them, and the same snapshot
          // answers the root revocation.
          const records = scopedRepos()
          const revoked = revokeReleasedRoots({
            roots,
            scope: input.scope!,
            removed,
            remaining,
            repoRecords: records,
          })
          input.appProjectsReleased?.(revoked)
          const kept = new Set(remaining.flatMap((entry) => entry.repoIds))
          // The project's terminals, found while its worktree records still name it: a terminal
          // belongs to the project of its session (a shared repository's other project keeps its
          // own), or, with no session record, to the project of its worktree.
          const ending = (terminal?.terminals() ?? [])
            .filter((entry) => {
              const session = projectSession?.getSession(entry.runtimeSessionId)
              if (session) return session.projectId === removed.projectId
              return lookupWorktree(entry.worktreeId)?.projectId === removed.projectId
            })
            .map((entry) => entry.terminalId)
          const retired = worktreeService?.releaseProject({
            scope: input.scope!,
            removed,
            remaining,
          })
          const released = new Set([
            ...removed.repoIds.filter((repoId) => !kept.has(repoId)),
            ...(retired?.retiredRepoIds ?? []),
          ])
          void discardPreparedOf(records.filter((record) => released.has(record.id)))
          git?.statusWatchers.prune()
          for (const lane of browserDevices.lanes.list({}, { limit: 500 }).items)
            if (projectSession?.getSession(lane.runtimeSessionId)?.projectId === removed.projectId)
              browserDevices.closeSession(lane.runtimeSessionId)
          // Its shells and harnesses would otherwise keep running in a folder this device no
          // longer uses, out of reach of the UI, until the app quits. Their runs end as cancelled
          // first, so neither the kill's exit nor the start-up reconcile calls them disconnected.
          // Its project actions (a dev server) are out of reach the same way.
          return async () => {
            const actions = (retired?.retiredWorktreeIds ?? []).map((id) =>
              projectActions?.stopIn(id)
            )
            if (terminal && ending.length > 0) {
              harness?.endTerminalRuns(new Set(ending), PROJECT_REMOVED)
              await terminal.endTerminals(ending, PROJECT_REMOVED)
            }
            // The sandbox kept warm for its next session would run on for good.
            void sandboxSessions?.releaseWarm()
            await Promise.all(actions)
          }
        },
        // An archived session (a closed session tab) keeps nothing running: its shells, terminal
        // harnesses and structured (stream-json / ACP) harness processes end, their runs first as
        // cancelled, as for a removed project.
        releaseSessionTerminals: async (runtimeSessionId) => {
          browserDevices.closeSession(runtimeSessionId)
          await Promise.all([
            endSessionTerminals((entry) => entry.runtimeSessionId === runtimeSessionId),
            harness?.endSessionLanes(runtimeSessionId, SESSION_ARCHIVED),
          ])
          // Then its execution context stops (adea#327, #328): its GitButler claims end or its
          // worktree leases go. The checkout or worktree itself, and every file in it, stay. A
          // Sandbox session's sandbox is archived: stopped, kept, and recorded as archived.
          await stopSessionExecution(runtimeSessionId, 'archive')
          // A worktree archived with it is off every list, so an action left running there (a dev
          // server) could not be stopped any more.
          const worktreeId = projectSession?.getSession(runtimeSessionId)?.worktreeId
          if (worktreeId && lookupWorktree(worktreeId)?.archived)
            await projectActions?.stopIn(worktreeId)
        },
        // A deleted Sandbox session's sandbox goes with it (#336 Q18/Q32): its work exported, then
        // removed with its remote and refs. A Worktree session's own worktree goes the same way:
        // its uncommitted and untracked files saved, then its folder removed; its branch stays.
        // Local sessions keep their checkout.
        removeSessionEnvironment: (session) =>
          session.executionMode === 'sandbox'
            ? removeSessionExecution(session)
            : worktreeEnvironment?.owned(session)
              ? worktreeEnvironment.remove(session).then(() => undefined)
              : undefined,
        // What a delete would take out of the sandbox or worktree, for its confirmation (#336 Q18).
        readSessionWork: (session) =>
          session.executionMode === 'sandbox'
            ? readSandboxWork(session)
            : worktreeEnvironment?.owned(session)
              ? readWorktreeWork(session)
              : undefined,
        // A Sandbox session's own branch: its worktree is the main checkout, on another branch.
        sessionBranch: (session): string | undefined =>
          session.executionMode === 'sandbox'
            ? execution?.sandbox?.storedBranch(session.id)
            : undefined,
        // A restored Sandbox session's sandbox is no longer archived; it reads stopped, with Restart.
        // A restored Worktree session's worktree is listed again.
        restoreSessionEnvironment: (session) =>
          session.executionMode === 'sandbox'
            ? restoreSessionExecution(session)
            : Promise.resolve().then(() => worktreeEnvironment?.restore(session)),
        // `dev.project.createNew`: the picker's New project starts a Git repository under
        // ~/Adea/Projects (T3 Code's named projects).
        createNewProjectFolder: (name) => createNewProjectFolder(name),
        ...(managedClones
          ? {
              // A managed clone is proven to have no other git worktrees
              // before it goes, so its prepared checkouts are removed first.
              managedUnbind: async (project) => {
                await discardPreparedFor(project.repoIds)
                return managedClones.prepareUnbind(project)
              },
              // `dev.project.clone` with `mode: 'managed'`; the register owns
              // the operation and delegates the bare clone here.
              managedClone: (request): Promise<Project> =>
                managedClones.cloneManaged(request, projectSession!, (credentialRefId) => {
                  const credential = vault.get({ scope: input.scope!, credentialRefId })
                  return { id: credential.id, host: credential.host, state: credential.state }
                }),
            }
          : {}),
        // Auto-adopt (owner request): a project bound by import or creation
        // joins the repository registry without the manual Adopt step. The
        // hook is fire-and-forget — the command already committed, and this
        // must never fail or hang it. Archived projects are skipped
        // entirely: they get no registry records from this path. Each
        // binding adopts through the same `dev.repo.adopt` proof the
        // Repositories panel issues; a refusal (missing checkout, drifted
        // root, stale race) leaves the honest unregistered state for a
        // manual Adopt, never a fabricated success. This is an
        // import/creation side effect, not a reconciler: removing a
        // registry record is never undone by reloading.
        onProjectBound: (project) => {
          const repoRuntime = repos
          if (!repoRuntime) return
          return autoAdoptBindings(project, (repoId) => repoRuntime.adoptUnadopted(repoId))
        },
        ...(input.allowLocalCloneRemotes === true ? { allowLocalCloneRemotes: true } : {}),
      })
    : undefined

  // The monorepo scan provider rides the same authorized-root gate: scan
  // recommendations are previews bound to a bookmark, never free-form paths.
  if (input.scope) {
    registerProjectScanRuntime({
      authority: input.authority,
      scope: input.scope,
      resolveScanRoot: (rootBookmarkId) => {
        const bookmark = roots.validate({ scope: input.scope!, bookmarkId: rootBookmarkId })
        return { canonicalRoot: bookmark.canonicalRoot }
      },
    })
  }

  // The repository registry (#398): adopt/authorize/inspect/refresh over the
  // project register's import-minted bindings. Every proof revalidates the
  // authorized bookmark through the roots authority; the vault seam resolves
  // credential references without exposing secret material; git reads run
  // through the bounded argv-only runner.
  repos = input.scope
    ? registerRepoRuntime({
        authority: input.authority,
        dataDir: input.dataDir,
        scope: input.scope,
        validateRootBookmark: (rootBookmarkId) => {
          const bookmark = roots.validate({ scope: input.scope!, bookmarkId: rootBookmarkId })
          return { canonicalRoot: bookmark.canonicalRoot }
        },
        resolveCredentialRef: (credentialRefId) => {
          const credential = vault.get({ scope: input.scope!, credentialRefId })
          return { id: credential.id, host: credential.host, state: credential.state }
        },
        findRepoBindings: (repoId) => projectSession?.findRepoBindings(repoId) ?? [],
        // ADR 0011: a proven git repository's primary checkout is exactly one
        // worktree record, created here once and re-inspected on every
        // later proof (adopt/authorize/refresh/inspect with refresh).
        ...(worktreeService
          ? {
              onRepoProven: async (repoId: string) => {
                await worktreeService.ensurePrimaryWorktree({ scope: input.scope!, repoId })
                // A proven repository gets a checkout ready for its first New session.
                void worktreeRuntime?.prepare(repoId)
              },
              onRepoRemoved: (record) => void worktreeRuntime?.discardPrepared(record),
            }
          : {}),
      })
    : undefined

  // SSH machines: Adea owns which host keys are trusted and which remote
  // directories are approved roots; Core owns the connections. Core's ssh
  // command line is split on whitespace, so the known hosts file lives where
  // its path has none (the data directory on macOS does: "Application Support").
  // Nicknames, kinds and directions for both kinds of machine, beside the approved roots.
  const machineMeta = createMachineMeta({
    storePath: join(input.dataDir, 'dev-runtime', 'ssh', 'machines.json'),
  })
  const machineRoots =
    input.core && input.scope && input.sshMachines !== false
      ? (() => {
          const knownHostsPath = chooseKnownHostsPath(input.dataDir, homedir())
          if (!knownHostsPath) return undefined
          // Password and passphrase prompts: the helper lives beside known_hosts, under the
          // same whitespace rule, and asks this process while it runs.
          const askpass = createSshAskpass({
            dir: dirname(knownHostsPath),
            session: ADEA_CORE_SESSION,
            runtime: process.execPath,
          })
          let machines: ReturnType<typeof createMachines>
          let liveness: MachineLiveness
          try {
            const core = createMachines({ core: input.core, knownHostsPath, askpass })
            // Every machine list reads a connected machine that stopped answering as offline
            // within seconds, not when Core's ssh gives up on it (adea#341).
            liveness = machineLivenessFor(core, (name) => machineMeta.hostOf(name))
            machines = withMachineLiveness(core, liveness)
          } catch (error) {
            // A machines setup fault leaves SSH machines off; it never takes the Dev Runtime down.
            console.error(
              `dev runtime: SSH machines are unavailable (${error instanceof Error ? error.message : 'setup failed'})`
            )
            return undefined
          }
          const notify = input.askpassNotification
          const notifier = notify
            ? createAskpassNotifier({
                pending: () => askpass.pending(),
                onChange: (listener) => askpass.onChange(listener),
                windowFocused: notify.windowFocused,
                enabled: notify.enabled,
                request: notify.request,
              })
            : undefined
          return {
            askpass,
            notifier,
            machines,
            liveness,
            roots: createMachineRoots({
              machines,
              storePath: join(input.dataDir, 'dev-runtime', 'ssh', 'roots.json'),
            }),
          }
        })()
      : undefined
  // Who can control this machine, who can use each of its SSH machines through it, and the
  // machines this app controls (adea#313). The app's own store comes first: it keeps the grants on
  // SSH machines, since this app holds their keys.
  const grantSources = controlGrantSources({
    dataDir: input.dataDir,
    ...(input.serveDataDir ? { serveDataDir: input.serveDataDir } : {}),
  })
  if (machineRoots && input.scope)
    registerMachinesRuntime({
      authority: input.authority,
      scope: input.scope,
      machines: machineRoots.machines,
      roots: machineRoots.roots,
      meta: machineMeta,
      grants: grantSources[0]!.store,
      askpass: {
        // Settings, Machines reads this while it is open; a question then needs no notification.
        pending: () => {
          machineRoots.notifier?.viewed()
          return machineRoots.askpass.pending()
        },
        answer: (id, secret) => machineRoots.askpass.answer(id, secret),
      },
    })

  // Machines paired directly with `adea serve --listen`: their session keys are sealed under a key
  // derived from the device seed, so they need the OS credential store, not Core.
  const credentialStore = input.credentialStore
  const directMachines =
    input.directMachines ??
    (credentialStore ? createDeviceDirectMachines(input.dataDir, credentialStore) : undefined)
  const peerRuntime =
    directMachines && input.scope
      ? registerDirectMachineClient({
          authority: input.authority,
          scope: input.scope,
          direct: directMachines,
          meta: machineMeta,
          ...(input.lanBrowser ? { lan: input.lanBrowser } : {}),
        })
      : undefined
  // Setting Adea up on an SSH machine, and managing it, over that SSH connection. A machine paired
  // this way takes the SSH machine's nickname and kind: it is the same machine.
  if (machineRoots && input.scope)
    registerMachineAdeaRuntime({
      authority: input.authority,
      scope: input.scope,
      machines: machineRoots.machines,
      meta: machineMeta,
      adea: createMachineAdea({
        machines: machineRoots.machines,
        workspaceId: input.scope.workspaceId,
        ...(directMachines
          ? {
              linkHostKey: machineMeta.linkHostKey,
              pair: async (invite: string, name: string) => {
                const paired = await directMachines.pair({
                  invite,
                  name,
                  direction: 'this-controls-it',
                })
                const ssh = machineMeta.describe({ ssh: name })
                return {
                  ...paired,
                  ...machineMeta.set(
                    { direct: paired.id },
                    {
                      direction: 'this-controls-it',
                      ...(ssh.nickname !== undefined ? { nickname: ssh.nickname } : {}),
                      ...(ssh.kind !== undefined ? { kind: ssh.kind } : {}),
                    }
                  ),
                }
              },
            }
          : {}),
      }),
    })
  if (input.scope && (machineRoots || directMachines))
    registerMachineMetaRuntime({
      authority: input.authority,
      scope: input.scope,
      meta: machineMeta,
      ...(machineRoots
        ? {
            sshNames: async () =>
              (await machineRoots.machines.list()).map((machine) => machine.name),
          }
        : {}),
      ...(directMachines
        ? { directIds: () => directMachines.list().map((machine) => machine.id) }
        : {}),
    })
  const sshMachineNames = machineRoots
    ? async () => (await machineRoots.machines.list()).map((machine) => machine.name)
    : undefined
  if (input.scope)
    registerControlLinksRuntime({
      authority: input.authority,
      scope: input.scope,
      grants: grantSources,
      ...(directMachines ? { direct: directMachines } : {}),
      ...(sshMachineNames ? { sshMachines: sshMachineNames } : {}),
    })
  // Before SSH machines had grants, anything with full control here reached them all. The first
  // run with them carries every live full controller onto each SSH machine already added, so
  // nothing that worked stops working; later controllers and machines start with no reach. Until
  // it has run (Core may not be up yet) no peer reaches an SSH machine; it is tried again on the
  // next request that needs it.
  let sshTargetsMigration: Promise<void> | undefined
  const migrateSshTargets = (): Promise<void> => {
    const own = grantSources[0]!.store
    if (!sshMachineNames) return Promise.resolve()
    sshTargetsMigration ??= (async () => {
      if (own.migrated(SSH_TARGETS_MIGRATION)) return
      const names = await sshMachineNames()
      const controllers = grantSources.slice(1).flatMap((source) => source.store.list())
      const carried = own.migrateTargets(
        controllers,
        names.map((name) => sshFolderHostId(name)).filter(isSshTarget)
      )
      if (carried > 0) console.info(`[peer-dev] carried ${carried} grants onto SSH machines`)
    })().catch((error: unknown) => {
      sshTargetsMigration = undefined
      console.warn('[peer-dev] SSH machine grants were not carried in yet', error)
    })
    return sshTargetsMigration
  }
  if (input.scope) void migrateSshTargets()

  // A project's folders on this computer and on SSH machines (adea#316).
  const projectFolders =
    input.scope && projectSession
      ? registerProjectFoldersRuntime({
          authority: input.authority,
          scope: input.scope,
          store: createProjectFolderStore({ path: projectFoldersPath(input.dataDir, input.scope) }),
          // Each folder is its own project instance, on one machine (adea#326).
          instances: createProjectInstanceStore({
            path: projectInstancesPath(input.dataDir, input.scope),
          }),
          projects: projectSession,
          // A folder on this computer leaves its project only once no worktree of it is in use;
          // then its repository and checkout records go as a removed project's do (the files and
          // the root bookmark stay, so the folder can be added again).
          releaseLocalRepo: ({ projectId, repoId, remaining }) => {
            if (!worktreeService) return
            const inUse = worktreeService
              .listWorktrees({ scope: input.scope!, projectId, repoId, archived: false })
              .some(
                (record) =>
                  record.kind !== 'primary' &&
                  record.lifecycle !== 'cleaned' &&
                  record.lifecycle !== 'quarantined'
              )
            if (inUse)
              throw {
                code: 'invalid_state',
                retryable: false,
                message: 'archive the worktrees in this folder first',
              } satisfies DevError
            const records = scopedRepos()
            const retired = worktreeService.releaseProject({
              scope: input.scope!,
              removed: { projectId, repoIds: [repoId] },
              remaining,
              only: true,
            })
            const released = new Set(retired.retiredRepoIds)
            for (const id of retired.retiredWorktreeIds) void projectActions?.stopIn(id)
            void discardPreparedOf(records.filter((record) => released.has(record.id)))
          },
          resolveRoot: (rootBookmarkId) => {
            const bookmark = roots.validate({ scope: input.scope!, bookmarkId: rootBookmarkId })
            return { canonicalRoot: bookmark.canonicalRoot }
          },
          ...(machineRoots ? { machineRoots: machineRoots.roots } : {}),
          localRemotes: async (path) => {
            const result = await runGit(['config', '--get-regexp', '^remote\\..*\\.url$'], {
              cwd: path,
              timeoutMs: 5_000,
            })
            return result.exitCode === 0 ? parseGitRemoteConfig(result.stdout) : []
          },
        })
      : undefined
  // The project-folder read reconciles its stores; unchanged inputs reuse the
  // indexed project view across repeated peer list checks instead of re-reading
  // and re-planning every folder for every item.
  const projectFolderCachePaths = input.scope
    ? (() => {
        const authorityDb = authorityStoreFile(input.dataDir, input.scope)
        return [
          projectFoldersPath(input.dataDir, input.scope),
          projectInstancesPath(input.dataDir, input.scope),
          authorityDb,
          `${authorityDb}-wal`,
          `${authorityDb}-shm`,
          ...(machineRoots ? [join(input.dataDir, 'dev-runtime', 'ssh', 'roots.json')] : []),
        ]
      })()
    : []
  const projectFoldersOf: (projectId: string) => readonly ProjectFolder[] = projectFolders
    ? (() => {
        const memo = createKeyedIdentityMemo({
          // While approved roots are only partly readable the reconciliation keeps
          // folders it cannot rule out; read the stores directly in that state.
          identity: () =>
            machineRoots?.roots.incomplete() ? undefined : fileIdentities(projectFolderCachePaths),
          load: (projectId: string) => projectFolders.folders(projectId),
        })
        return (projectId: string) => memo.get(projectId)
      })()
    : () => []
  // Folder sync between machines (adea#317): this computer's side of the pairs other machines run
  // into its folders (answered through the peer hosts below), and the pairs it runs itself over
  // its direct links. Each pair reaches only the one project folder it names on each end.
  const folderSyncAccepted = input.scope
    ? createFolderSyncAcceptedStore({ dataDir: input.dataDir, scope: input.scope })
    : undefined
  const folderSyncPeer =
    folderSyncAccepted && projectSession
      ? createFolderSyncPeerHost({
          accepted: folderSyncAccepted,
          projectRoot: (projectId) => projectRootOf(projectSession.listProjects(), projectId),
          stagingDir: join(folderSyncDir(input.dataDir), 'accepted'),
        })
      : undefined
  const folderSync =
    input.scope && projectSession && folderSyncAccepted && folderSyncPeer
      ? registerFolderSyncRuntime({
          authority: input.authority,
          scope: input.scope,
          dataDir: input.dataDir,
          pairs: createFolderSyncPairStore({ dataDir: input.dataDir, scope: input.scope }),
          accepted: folderSyncAccepted,
          peerHost: folderSyncPeer,
          projects: () => projectSession.listProjects(),
          direct: directMachines ?? {
            list: () => [],
            peerDev: async () => ({
              kind: 'refused' as const,
              reason: 'unreachable' as const,
              code: 'DIRECT_UNAVAILABLE',
            }),
          },
          machineName: (machineId) => machineMeta.describe({ direct: machineId }).nickname,
          thisName: () => directPairLabel(),
        })
      : undefined
  /** The project's folders as a harness started in it is told about them. */
  const projectContext = (session: RuntimeSession): string | undefined => {
    if (!projectFolders) return undefined
    return projectFoldersContext(projectFoldersOf(session.projectId), (folder) => {
      const host = parseFolderHostId(folder.hostId)
      if (host?.kind === 'ssh') return machineMeta.describe({ ssh: host.id }).nickname ?? host.id
      if (host?.kind === 'direct')
        return machineMeta.describe({ direct: host.id }).nickname ?? host.id
      return host && 'id' in host ? host.id : folder.hostId
    })
  }

  // #400 residue: the terminal runtime composes before the harness runtime so
  // the launch transaction can deliver initial prompts through its guarded
  // input-authority seam (PTY-backed launches only; ACP lanes deliver through
  // their own adapter).
  /**
   * Stops a closed session's execution context; never fails the close. Archiving a Sandbox
   * session stops its sandbox and records it archived, once nothing else runs on it.
   */
  async function stopSessionExecution(
    runtimeSessionId: string,
    reason: 'close' | 'archive' = 'close'
  ): Promise<void> {
    if (!execution) return
    try {
      const session = projectSession?.getSession(runtimeSessionId)
      if (!session || !('worktreeId' in session) || typeof session.worktreeId !== 'string') return
      const kind = lookupWorktree(session.worktreeId)?.kind
      if (reason === 'archive' && session.executionMode === 'sandbox')
        await sandboxSessions?.followArchive(session.id)
      else await execution.stopSession(session, kind)
      // A Worktree session's own worktree is archived with it, so neither is left listed alone.
      if (reason === 'archive' && session.executionMode !== 'sandbox')
        worktreeEnvironment?.archive(session)
    } catch {
      // Stopping is bookkeeping: the session's close already ended its processes.
    }
  }

  /** Takes a restored Sandbox session's sandbox out of the archive; it reads stopped. */
  async function restoreSessionExecution(session: RuntimeSession): Promise<void> {
    await sandboxSessions?.followArchive(session.id)
  }

  /**
   * Removes a deleted Sandbox session's sandbox through the session lifecycle. Its work is
   * exported to the project before the sandbox goes, so the removal does not wait on a clean guest.
   */
  async function removeSessionExecution(session: RuntimeSession): Promise<void> {
    if (!execution?.sandbox) return
    await execution.applySessionLifecycle('delete_environment', session, { confirmedLoss: true })
  }

  /** A Sandbox session's unsaved guest work, counted; `unknown` when the guest can't be read. */
  async function readSandboxWork(session: RuntimeSession): Promise<RuntimeSessionWork> {
    const sandbox = execution?.sandbox
    const context = sandbox?.storedContext(session.id)
    const work = sandbox && context ? await sandbox.workBeforeDelete(context) : undefined
    if (!work) return { state: 'unknown', environment: 'sandbox' }
    return {
      state: 'read',
      uncommitted: work.uncommitted ?? (work.dirty ? 1 : 0),
      untracked: work.untracked ?? 0,
      commits: work.commits ?? (work.unpushed ? 1 : 0),
      environment: 'sandbox',
      ...(work.files?.length ? { files: work.files } : {}),
      ...(work.keptAt ? { keptAt: work.keptAt } : {}),
      ...(context?.resource.kind === 'sandbox'
        ? {
            savedTo: join(
              input.dataDir,
              'dev-runtime',
              'sandboxes',
              'handoff',
              context.resource.name
            ),
          }
        : {}),
    }
  }

  /** A Worktree session's uncommitted and untracked files; its commits stay on its branch. */
  async function readWorktreeWork(session: RuntimeSession): Promise<RuntimeSessionWork> {
    const work = await worktreeEnvironment?.readWork(session).catch(() => undefined)
    if (!work) return { state: 'unknown', environment: 'worktree' }
    return { state: 'read', ...work, commits: 0, environment: 'worktree' }
  }

  /** Ends the terminals `which` picks, their harness runs first as cancelled. */
  async function endSessionTerminals(
    which: (entry: Readonly<{ runtimeSessionId: string; state: string }>) => boolean
  ): Promise<void> {
    if (!terminal) return
    const ending = terminal
      .terminals()
      .filter(which)
      .map((entry) => entry.terminalId)
    if (ending.length === 0) return
    harness?.endTerminalRuns(new Set(ending), SESSION_ARCHIVED)
    await terminal.endTerminals(ending, SESSION_ARCHIVED)
  }

  /** When a line was last typed into each session's terminals (epoch ms; this run of the app). */
  const sessionInputAt = new Map<string, number>()
  const terminal =
    input.core && input.scope && input.gateway
      ? registerTerminalRuntime({
          ...(input.log ? { log: input.log } : {}),
          resolveSessionGeneration: (id) => projectSession?.getSession(id)?.generation,
          // Only a line to an agent running in that terminal is a prompt (archive-policy.ts).
          onSessionInput: (id, terminalId) => {
            // Session sleep (adea#394) reads this: a session typed into recently stays awake.
            sessionInputAt.set(id, Date.now())
            if (harness && historySnapshot().terminalAgents.has(id, terminalId))
              projectSession?.markSessionActive(id)
            // A raw shell or TUI agent in a checkout GitButler manages: other sessions' turns there
            // no longer assign unclaimed changes, since this terminal may have made them (#327).
            if (gitButler.gitButlerMode()) {
              const session = projectSession?.getSession(id) as { worktreeId?: unknown } | undefined
              const root =
                typeof session?.worktreeId === 'string'
                  ? lookupWorktree(session.worktreeId)?.canonicalRoot
                  : undefined
              if (root) gitButler.sessions.terminalActivity({ sessionId: id, repoRoot: root })
            }
          },
          assertSessionInputAvailable: (id) => harness?.checkpoints.assertInputAvailable(id),
          interruptAgent: (terminalId, generation) =>
            harness?.interruptTerminalAgent(terminalId, generation),
          authority: input.authority,
          gateway: input.gateway,
          core: input.core,
          scope: input.scope,
          ...(input.carried ? { carried: input.carried } : {}),
          runtimeRoot: input.runtimeRoot,
          resolveWorktreeRoot: (worktreeId) => lookupWorktree(worktreeId)?.canonicalRoot ?? null,
          // A Sandbox session's terminals are panes in its guest (adea#329), never host shells.
          sandbox: {
            isSandboxSession: (id) => sandboxSessions?.isSandboxSession(id) === true,
            hasHarness: async (id, family) => sandboxSessions?.hasHarness(id, family),
            launch: (id, terminalId, live, wrapper) => {
              if (!sandboxSessions)
                return Promise.reject({
                  code: 'capability_unavailable',
                  retryable: false,
                  message: 'Sandboxes are not available on this machine.',
                } satisfies DevError)
              return sandboxSessions.terminalLaunch(id, terminalId, live, wrapper)
            },
            writeLaunchScript: async (id, terminalId, line) =>
              sandboxSessions!.writeLaunchScript(id, terminalId, line),
          },
          // A shell (New terminal, or the fallback when a harness is refused) re-proves the root too.
          ...(assertSessionRoot ? { assertWorktreeRoot: assertSessionRoot } : {}),
          ...(machineRoots ? machineTerminalTargets({ ...machineRoots, meta: machineMeta }) : {}),
          ...(input.shellDetection ? { shellDetection: input.shellDetection } : {}),
          ...(input.harnessInShell !== undefined ? { harnessInShell: input.harnessInShell } : {}),
        })
      : undefined

  /**
   * The machines what a peer request names lives on (adea#313): a session's recorded host, an SSH
   * folder's location session, a terminal's session, a project's folders. Unknown ids name none;
   * the request then fails as it would have anyway.
   */
  const peerRefHosts = createPeerRefHostResolver({
    session: (runtimeSessionId) => projectSession?.getSession(runtimeSessionId),
    terminals: () => terminal?.terminals(),
    // A checkout recorded here is on this machine; an SSH folder's root id names its machine.
    worktreeExists: (worktreeId) => lookupWorktree(worktreeId) !== undefined,
    roots: () => machineRoots?.roots.roots(),
    folders: (projectId) => projectFoldersOf(projectId),
  })
  let serveDataRoot = input.serveDataDir
  if (serveDataRoot) {
    try {
      serveDataRoot = realpathSync(serveDataRoot)
    } catch {
      // A desktop may start before the operator has ever run the CLI.
    }
  }
  const servePrivateRoots = serveDataRoot
    ? ['cli', 'components', 'secrets'].map((directory) => join(serveDataRoot!, directory))
    : []
  const peerReach = {
    hostsOf: peerRefHosts,
    access: async (peerId: string, host: FolderHostId) => {
      if (!isSshTarget(host)) return undefined
      await migrateSshTargets()
      return sshTargetAccess(grantSources, peerId, host)
    },
    name: (host: FolderHostId) => {
      const parsed = parseFolderHostId(host)
      if (parsed?.kind !== 'ssh') return host
      return machineMeta.describe({ ssh: parsed.id }).nickname ?? parsed.id
    },
  }

  function sessionResourceMode(scope: Scope, runtimeSessionId: string) {
    return sessionResourceModeOf(projectSession?.getSession(runtimeSessionId), scope)
  }

  // Dev work another machine asks of this one (adea#315) runs here, in this machine's own scope.
  // Each route has its own host, bound to the grant store that admits its requests: one revoked
  // there loses its terminal viewers here within a second (round-2 N8). Both check SSH machines
  // against this app's own grants (peerReach), since this app holds their keys.
  let resolvePreview: (
    selection: PeerPreviewSelection
  ) => Promise<PeerPreviewTarget | undefined> = async () => undefined
  const observePlacement =
    input.scope && terminal && worktreeService
      ? createPlacementObserver({
          checkout(worktreeId) {
            const checkout = lookupWorktree(worktreeId)
            if (
              !checkout ||
              checkout.kind !== 'primary' ||
              checkout.archived ||
              checkout.lifecycle !== 'ready'
            )
              return undefined
            const repo = scopedRepos().find((entry) => entry.id === checkout.repoId)
            if (
              repo?.kind !== 'git' ||
              repo.lifecycle !== 'ready' ||
              repo.canonicalRoot !== checkout.canonicalRoot ||
              !repo.rootBookmarkId ||
              !repo.gitCommonDirIdentity ||
              servePrivateRoots.some(
                (root) =>
                  isPathInside(root, checkout.canonicalRoot) ||
                  isPathInside(checkout.canonicalRoot, root)
              )
            )
              return undefined
            assertSessionRoot?.(worktreeId)
            return { ...checkout, gitCommonDirIdentity: repo.gitCommonDirIdentity }
          },
          async modes() {
            if (input.core?.state().status !== 'ready') return []
            const modes: ('local' | 'worktree' | 'sandbox')[] = ['local']
            if (worktreeRuntime) modes.push('worktree')
            if (
              readSandboxSource(input.dataDir) === 'folder' &&
              (await sandboxSessions?.readiness())?.state === 'ready'
            )
              modes.push('sandbox')
            return modes
          },
          readyHarnesses: () =>
            harness
              ?.discoveredFamilies()
              .filter((entry) => entry.auth === 'ready')
              .map((entry) => entry.harnessId) ?? [],
          activity() {
            // Only a session with a live terminal or agent run uses this machine. Its lifecycle says
            // nothing about that: it is `preparing` until its first agent, then `active` for good.
            return projectPlacementActivity({
              terminals: terminal.terminals(),
              runs: harness ? historySnapshot().runs : [],
              sessions: projectSession?.localSessions() ?? [],
              scope: input.scope!,
            })
          },
          async start(worktreeId, mode, commit, operationId, granted) {
            const scope = input.scope!
            const checkout = lookupWorktree(worktreeId)
            if (!checkout || !granted())
              return { status: 403, body: { code: 'placement_grant_required' } }
            if (input.core?.state().status !== 'ready')
              return { status: 503, body: { code: 'placement_unavailable' } }
            input.identity.assertCommandScope(scope)
            let selected = checkout
            if (mode === 'worktree') {
              const repo = scopedRepos().find((record) => record.id === checkout.repoId)
              if (!worktreeRuntime || !repo)
                return { status: 409, body: { code: 'placement_capability_changed' } }
              gitButler.gitWriteGuard('checkout', checkout.canonicalRoot)
              const created = await worktreeService.createWorktree({
                scope,
                repoId: checkout.repoId,
                projectId: checkout.projectId,
                baseRef: commit,
                branchName: `adea/session-${operationId}`,
                worktreeBaseDir: worktreeRuntime.baseDirFor(repo),
                idempotencyKey: `placement:${operationId}`,
                updateBase: false,
                copyEnvFiles: false,
              })
              if (created.worktree.headSha !== commit || created.worktree.lifecycle !== 'ready')
                return { status: 409, body: { code: 'checkout_changed' } }
              selected = created.worktree
            }
            if (mode === 'sandbox' && readSandboxSource(input.dataDir) !== 'folder')
              return { status: 409, body: { code: 'placement_capability_changed' } }
            if (!granted()) return { status: 403, body: { code: 'placement_grant_required' } }
            const command = peerCommand(scope, {
              v: 1,
              operation: 'dev.session.create',
              body: {
                projectId: selected.projectId,
                repoId: selected.repoId,
                worktreeId: selected.id,
                executionMode: mode,
              },
            })
            const result = await input.authority.dispatchLocal(INTERNAL_DISPATCH_MARKER, {
              ...command,
              idempotencyKey: `placement:${operationId}`,
            })
            if (!result.ok) return { status: 409, body: { code: result.error.code } }
            const session = result.value as RuntimeSession
            return {
              status: 200,
              body: {
                sessionId: session.id,
                projectId: session.projectId,
                worktreeId: session.worktreeId,
                generation: session.generation,
                mode: session.executionMode,
              },
            }
          },
          ...(input.machineStats ? { machineStats: input.machineStats } : {}),
        })
      : undefined
  const peerDevHostFor = (scope: Scope, grantsDir: string, direct = false) => {
    const store = createControlGrantStore({ path: controlGrantsPath(grantsDir) })
    const grantGate = createControlGrantGate(() => store.list())
    const fullDirectGrant = grantGate.fullDirectGrant
    return createPeerDevRuntimeHost({
      scope,
      dispatch: (command) => input.authority.dispatchLocal(INTERNAL_DISPATCH_MARKER, command),
      label: () => directPairLabel(),
      worktreeSessions: () => worktreeRuntime !== undefined,
      sandboxSessions: async () => (await sandboxSessions?.readiness())?.state === 'ready',
      ...(direct
        ? {
            fullDirectGrant,
            ...(observePlacement ? { observePlacement } : {}),
            preview: createPeerPreviewStream({
              resolve: (selection) => resolvePreview(selection),
              granted: fullDirectGrant,
            }),
          }
        : {}),
      sessionResourceMode: (runtimeSessionId) => sessionResourceMode(scope, runtimeSessionId),
      ...(terminal
        ? {
            openViewer: terminal.openPeerViewer,
            terminals: {
              peerMaySee: terminal.peerMaySee,
              isDevSession: terminal.isDevSession,
            },
          }
        : {}),
      // A grant on an SSH machine alone never keeps a viewer of this machine's terminals.
      granted: grantGate.granted,
      reach: peerReach,
      peerGitCheckoutAllowed(worktreeId) {
        const checkout = lookupWorktree(worktreeId)?.canonicalRoot
        return (
          !checkout ||
          !servePrivateRoots.some(
            (root) => isPathInside(root, checkout) || isPathInside(checkout, root)
          )
        )
      },
      ...(folderSyncPeer ? { folderSync: folderSyncPeer } : {}),
      ...(input.usageLimitsSnapshot ? { usageLimits: input.usageLimitsSnapshot } : {}),
      ...(input.roam ? { roam: input.roam } : {}),
      audit: (line) => console.info(`[peer-dev] ${line}`),
    })
  }

  // Serve authenticates and admits requests before dispatching to this host. A co-located
  // headless runtime can use it directly; the desktop still uses the loopback bridge.
  const directPeerDev =
    input.serveDataDir && input.scope
      ? peerDevHostFor(input.scope, input.serveDataDir, true)
      : undefined
  const peerBridge: PeerDevBridge | undefined =
    input.serveDataDir && directPeerDev && input.peerDevBridge !== false
      ? (() => {
          try {
            return startPeerDevBridge({ serveDataDir: input.serveDataDir!, host: directPeerDev })
          } catch (error) {
            console.warn('[peer-dev] bridge did not start', error)
            return undefined
          }
        })()
      : undefined

  // The person's machines on their Adea account: the relay client opens and gates each request
  // (pi-device/index.ts) with this app's own grants, then hands it here.
  const accountPeerDev = input.scope
    ? peerDevHostFor(input.scope, input.accountGrantsDir ?? input.dataDir)
    : undefined

  // The shell event bus fans out to the host publisher AND the harness
  // event-log ingester, so the canonical stream carries the register's
  // session lifecycle facts alongside the harness run facts.
  const publish = (event: string, payload: unknown): void => {
    input.publish?.(event, payload)
    harness?.ingestSessionPublish(event, payload)
  }
  // The attachment store is composed after the harness (it writes to the harness event log),
  // so the follow-up queue reads it through this late-bound reference.
  let attachmentReader: ReturnType<typeof registerChatAttachmentRuntime> | undefined
  // The Design app: saved canvases, and the design-tool MCP servers every harness launch receives.
  const designStore = createDesignStore({ path: designStatePath(input.dataDir) })
  registerDesignRuntime({ authority: input.authority, store: designStore })
  harness = input.scope
    ? registerHarnessRuntime({
        authority: input.authority,
        ...(input.log ? { log: input.log } : {}),
        designMcpServers: designStore.mcpServers,
        ...(input.trustHarnessFolders ? { trustFolder: trustHarnessFolder } : {}),
        ...(input.appMcpServers ? { appMcpServers: input.appMcpServers } : {}),
        readAttachments: () => attachmentReader?.readForDelivery,
        // adea#403: the person's opt-in, read from the saved preferences on every check.
        resumeAfterLimitReset: () => readResumeAfterLimitReset(input.dataDir),
        dataDir: input.dataDir,
        scope: input.scope,
        ...(input.streamReplayLimit !== undefined
          ? { streamReplayLimit: input.streamReplayLimit }
          : {}),
        resolveSession: (runtimeSessionId) => projectSession?.getSession(runtimeSessionId),
        ...(piSessions ? { piSessions } : {}),
        persistSession: (session, restoreId) => projectSession?.upsertSession(session, restoreId),
        markSessionActive: (runtimeSessionId) =>
          projectSession?.markSessionActive(runtimeSessionId),
        getSessionRestoreCommit: (restoreId) =>
          projectSession?.getCheckpointRestoreCommit(restoreId),
        publish,
        ...(input.gateway ? { gateway: input.gateway } : {}),
        ...(input.harnessInstallRunner ? { harnessInstallRunner: input.harnessInstallRunner } : {}),
        ...(input.acpDriver
          ? {
              acpDriver: withGitButlerSessions(input.acpDriver, {
                host: gitButler,
                sessionTitle: gitButlerSessionTitle,
              }),
            }
          : {}),
        // A prompt typed into a harness's own TUI makes the session's GitButler branch and turn as
        // a chat prompt does (#344 Q06), from the harness's session log. Never for a Sandbox
        // session: its harness runs in the guest, on no checkout GitButler manages.
        // A Sandbox session's guest, for chat to follow its harness (execution/sandbox).
        sandboxHarnessView: (runtimeSessionId) =>
          projectSession?.getSession(runtimeSessionId)?.executionMode === 'sandbox'
            ? (execution?.sandbox?.harnessView(runtimeSessionId) ?? null)
            : undefined,
        onNativeTranscriptItem: ({ runtimeSessionId, worktreeRoot, item }) => {
          if (projectSession?.getSession(runtimeSessionId)?.executionMode === 'sandbox') return
          void gitButlerTerminalTurns.observe({
            sessionId: runtimeSessionId,
            repoRoot: worktreeRoot,
            item,
          })
        },
        resolveWorktreeRoot: (worktreeId) => lookupWorktree(worktreeId)?.canonicalRoot,
        ...(assertSessionRoot ? { assertSessionRoot } : {}),
        checkpointRestoreAdapter: input.checkpointRestoreAdapter,
        checkpointRestoreTimeoutMs: input.checkpointRestoreTimeoutMs,
        ...(input.discoverySources ? { discoverySources: input.discoverySources } : {}),
        // On by default outside tests, so a test's discovery source is only probed when asked.
        ...((input.keepInventoryFresh ?? process.env.NODE_ENV !== 'test')
          ? { keepInventoryFresh: true }
          : {}),
        projectContext,
        ...(input.memory
          ? {
              memoryPreamble: input.memory.preamble,
              proposeMemory: (workspaceId: string, text: string, origin: MemoryAgentTrace) =>
                input.memory!.propose(workspaceId, { text, origin }),
            }
          : {}),
        ...(connections ? { resolveHarnessAccount: connections.resolveHarnessAccount } : {}),
        ...(input.providerProfileEnv ? { providerProfileEnv: input.providerProfileEnv } : {}),
        ...(terminal
          ? { deliverPrompt: terminal.deliverPrompt, deliverTyped: terminal.deliverTyped }
          : {}),
        ...(terminal
          ? {
              spawnHarnessTerminal: terminal.spawnHarnessTerminal,
              observeTerminalExit: terminal.onTerminalExited,
              observeTerminalStatus: terminal.onTerminalStatus,
              readTerminalStatus: terminal.terminalStatus,
              terminalAlive: terminal.terminalAlive,
              harnessInFront: terminal.harnessInFront,
              // Waits for Herdr Core, then settles the runs whose terminal did not outlive the app.
              terminalCensus: terminal.census,
              rewatchHarness: terminal.rewatchHarness,
              // Session sleep (adea#394): only the agent's own terminal ends; shells stay.
              endHarnessTerminals: terminal.endTerminals,
              // A person's Stop, and a cancelled automation (adea#446): the agent really ends.
              stopHarnessTerminal: terminal.stopHarnessTerminal,
              lastSessionInputAt: (runtimeSessionId: string) =>
                sessionInputAt.get(runtimeSessionId),
              externalSessionViewers: terminal.peerViewers,
            }
          : {}),
      })
    : undefined
  // A session archived while Herdr Core was unreachable, or by an Adea from before archiving ended
  // its terminals, still has programs running in Core with no pane or tab left to stop them. They
  // end once Core is up, and so does the record of an ended terminal whose session is archived or
  // gone (an Adea from before closing a pane removed its terminal left one behind). A live
  // session's terminals, and a running one no session here knows, stay.
  if (terminal && projectSession && input.core) {
    void input.core.ready
      .then(() =>
        endSessionTerminals((entry) => {
          const session = projectSession.getSession(entry.runtimeSessionId)
          if (session?.archived === true) return true
          return entry.state === 'exited' && session === undefined
        })
      )
      .catch(() => undefined)
  }
  const attachments =
    input.scope && projectSession && harness
      ? registerChatAttachmentRuntime({
          authority: input.authority,
          dataDir: input.dataDir,
          scope: input.scope,
          resolveSession: projectSession.getSession,
          events: harness.events,
        })
      : undefined
  attachmentReader = attachments

  // Bound with the resource commands below: what a session's own terminals serve on this machine.
  let sessionServices:
    | ((runtimeSessionId: string, port: number) => Promise<readonly AdeaOwnedService[]>)
    | undefined
  /** A Sandbox session's servers, opened on this computer for its browser lanes. */
  let sandboxForwards: ReturnType<typeof createLocalForwards> | undefined
  const browserDevices = registerBrowserDeviceRuntime({
    authority: input.authority,
    ...(input.gateway ? { gateway: input.gateway } : {}),
    ...(input.scope ? { scope: input.scope } : {}),
    ...(input.runLsof ? { runLsof: input.runLsof } : {}),
    ...(input.resolveDns ? { resolveDns: input.resolveDns } : {}),
    ...(input.ownedServices ? { ownedServices: input.ownedServices } : {}),
    sessionServices: async (runtimeSessionId, port) =>
      (await sessionServices?.(runtimeSessionId, port)) ?? [],
    sessionAddress: async (runtimeSessionId, url) => {
      const port = Number(url.port)
      if (!sandboxForwards || !port || url.protocol !== 'http:') return undefined
      if (!input.scope || sessionResourceMode(input.scope, runtimeSessionId) !== 'sandbox')
        return undefined
      const forwards = await sandboxForwards.open(runtimeSessionId, port)
      const forward = forwards.find((entry) => entry.guestPort === port)
      if (!forward) return undefined
      const address = new URL(url)
      address.port = String(forward.hostPort)
      return address.href
    },
    ...(input.pickFiles ? { pickFiles: input.pickFiles } : {}),
  })

  // #472 computer-use lanes: session-scoped grants whose consent gate
  // consumes the #471 permission substrate. The default input engine is the
  // real fixed-argv host tooling; tests inject a scripted engine.
  const computerUse = registerComputerUseRuntime({
    authority: input.authority,
    approvalVerifier: input.approvalVerifier,
    ...(input.gateway ? { gateway: input.gateway } : {}),
    ...(input.macPermissions ? { macPermissions: input.macPermissions } : {}),
    ...(input.computerUseEngine ? { engine: input.computerUseEngine } : {}),
  })

  const runningIn = (worktreeId: string): WorktreeRunning => ({
    terminals: (terminal?.terminals() ?? []).filter(
      (entry) => entry.worktreeId === worktreeId && entry.state !== 'exited'
    ).length,
    // A Chat agent has no terminal, and its worktree no lease once another session there closed.
    agents: (projectSession?.localSessions() ?? [])
      .filter((session) => session.worktreeId === worktreeId)
      .flatMap((session) => harness?.lane.list({ runtimeSessionId: session.id }) ?? [])
      .filter((lane) => lane.state === 'ready' || lane.state === 'connecting').length,
    actions: projectActions?.running(worktreeId) ?? 0,
  })
  const worktrees = input.scope
    ? registerWorktreeRuntime({
        authority: input.authority,
        dataDir: input.dataDir,
        scope: input.scope,
        runtimeNodeId: input.scope.runtimeNodeId,
        roots,
        vault,
        ...(worktreeService ? { service: worktreeService } : {}),
        ...(gitRemoteEnv ? { resolveFetchEnv: gitRemoteEnv } : {}),
        gitButlerGuard: gitButler.gitWriteGuard,
        copyEnvFiles: () => readWorktreeCopyEnv(input.dataDir),
        worktreeLocation: () => readWorktreeLocation(input.dataDir),
        running: runningIn,
      })
    : undefined
  worktreeRuntime = worktrees
  if (input.scope && worktreeService && projectActions)
    registerProjectActionsRuntime({
      authority: input.authority,
      scope: input.scope,
      worktrees: worktreeService,
      host: projectActions,
    })
  if (input.scope && worktreeService)
    registerTaskFolderRuntime({
      authority: input.authority,
      scope: input.scope,
      dataDir: input.dataDir,
      worktrees: worktreeService,
      running: runningIn,
    })
  // Locked prepared registrations a failed or aborted prepare left behind (folder gone) are swept
  // on start, one repository after another, not only on the next refill (#336).
  if (worktrees)
    void (async () => {
      for (const record of scopedRepos()) await worktrees.sweepPrepared(record)
    })().catch(() => undefined)
  // Execution providers (adea#327, #328): Local works in the project's own checkout, Worktree in
  // one worktree per session, both through the worktree service above and on this host only.
  const execution =
    input.scope && worktreeService && worktrees
      ? createHostExecutionProviders({
          scope: input.scope,
          worktrees: worktreeService,
          baseDirFor: worktrees.baseDirFor,
          defaultBaseRef: (projectId) =>
            projectSession?.listProjects().find((project) => project.id === projectId)
              ?.defaultBaseRef,
          gitButler,
          copyEnvFiles: () => readWorktreeCopyEnv(input.dataDir),
          // The same #330 service Settings › Machines › Execution reads (tests may inject one).
          prerequisites:
            input.executionPrerequisites ??
            machinePrerequisitesOf(
              prerequisiteService,
              deviceFolderHostId(input.scope.runtimeNodeId)
            ),
          // Docker Sandboxes (#329): `sbx` on this host, gated on the same #330 check.
          sandbox: {
            sbx: createSbxRunner(),
            docker: async (options) =>
              (await prerequisiteService.status(options)).prerequisites.find(
                (item) => item.id === 'docker-sandboxes'
              ),
            store: fileSandboxStore(
              join(input.dataDir, 'dev-runtime', 'sandboxes', 'sessions.json')
            ),
            handoffDir: join(input.dataDir, 'dev-runtime', 'sandboxes', 'handoff'),
            // One Claude Code sign-in per project. Beside the older `claude` folder, never in it:
            // sandboxes made before still write there.
            claudeHome: join(input.dataDir, 'dev-runtime', 'sandboxes', 'claude-projects'),
            // Claude Code's and Codex's sign-in in a sandbox need sbx's approval (Andrew, Dec 11).
            ...(sbxCredentialsFile() ? { credentialsFile: sbxCredentialsFile() } : {}),
            git: (args, cwd) => runGit(args, { cwd, timeoutMs: 120_000 }),
            // A Worktree-sourced sandbox's host worktree goes where Worktree sessions' go.
            worktreeBaseDir: (root) => worktrees.baseDirFor({ id: '', canonicalRoot: root }),
          },
        })
      : undefined
  if (execution?.sandbox && input.scope) {
    sandboxSessions = createSandboxSessions({
      provider: execution.sandbox,
      hostId: deviceFolderHostId(input.scope.runtimeNodeId),
      session: (id) => projectSession?.getSession(id),
      basePath: (worktreeId) => lookupWorktree(worktreeId)?.canonicalRoot,
      sbxExecutable: () => findSbx(),
      source: () => readSandboxSource(input.dataDir),
      kits: () => readSandboxKits(input.dataDir),
      // Sandbox as a project's default (its own mode, else this computer's): its warm sandbox is
      // made ahead of its first session (Andrew, Dec 13).
      sandboxDefaultProject: (projectId) => {
        const target =
          projectId ??
          projectSession
            ?.localSessions()
            .filter((session) => !session.archived)
            .at(-1)?.projectId
        if (!target) return undefined
        const project = projectSession?.listProjects().find((entry) => entry.id === target)
        if (!project || project.lifecycle === 'archived') return undefined
        const mode = project.executionMode ?? readExecutionModePreference(input.dataDir)
        return mode === 'sandbox' ? target : undefined
      },
      hasProject: (projectId) =>
        !projectSession || projectSession.listProjects().some((entry) => entry.id === projectId),
    })
    registerSandboxRuntime({ authority: input.authority, sessions: sandboxSessions })
    // Half-made sandboxes a failed create could not remove (#336 Q15) are removed on start, then
    // the warm sandbox is made when Sandbox is the default of the project worked in last. Then each
    // sandbox its session's archiving or restoring did not reach follows it now.
    const startedSessions = sandboxSessions
    void execution.sandbox
      .reconcile()
      .catch(() => undefined)
      .then(() => startedSessions.releaseWarm())
      .then(() => {
        startedSessions.prewarm()
        return startedSessions.followArchives(
          (projectSession?.localSessions() ?? [])
            .filter((session) => session.executionMode === 'sandbox')
            .map((session) => session.id)
        )
      })
      .catch(() => undefined)
  }

  // Files/search + local git (#399): the providers consume the worktree
  // service's canonical roots through the same narrow resolution seam the
  // terminal uses; without a verified scope (or a worktree context) the
  // operations stay typed-unavailable through the composition fallback.
  const files = input.scope
    ? registerFilesRuntime({
        authority: input.authority,
        scope: input.scope,
        // Adea's own authority directories are never exposed to grants (#622).
        protectedRoots: [
          join(input.dataDir, 'local-content'),
          join(input.dataDir, 'dev-runtime'),
          ...servePrivateRoots,
        ],
        // The bulk file-bytes-v1 stream registers on the gateway when the
        // shell composed one; without it those operations stay
        // typed-unavailable through the composition fallback.
        ...(input.gateway ? { gateway: input.gateway } : {}),
        resolveWorktree: (worktreeId) => {
          const record = lookupWorktree(worktreeId)
          if (!record) return undefined
          const managedSourceAuthorityRoot = worktreeService?.managedSourceAuthorityRoot(
            input.scope!,
            worktreeId
          )
          return {
            ...(managedSourceAuthorityRoot ? { managedSourceAuthorityRoot } : {}),
            canonicalRoot: record.canonicalRoot,
            rootIdentity: record.rootIdentity,
            generation: record.generation,
            lifecycle: record.lifecycle,
          }
        },
      })
    : undefined
  const git = input.scope
    ? registerGitRuntime({
        authority: input.authority,
        scope: input.scope,
        gitButlerGuard: gitButler.gitWriteGuard,
        ...(gitRemoteEnv ? { resolveRemoteEnv: gitRemoteEnv } : {}),
        resolveWorktree: (worktreeId) => {
          const record = lookupWorktree(worktreeId)
          if (!record) return undefined
          return {
            canonicalRoot: record.canonicalRoot,
            rootIdentity: record.rootIdentity,
            generation: record.generation,
            lifecycle: record.lifecycle,
            ...(record.repoId !== undefined ? { repoId: record.repoId } : {}),
          }
        },
        // Watcher-driven status invalidation (#399 residue): one bounded
        // watcher per ready worktree is constructed inside the registrar
        // against the worktree service's live records; its lifecycle events
        // ride the shell event bus (`git.statusInvalidated`), secret-free.
        ...(input.gitStatusWatcher
          ? {
              watcher: {
                ...(input.gitStatusWatcher.openWatcher
                  ? { openWatcher: input.gitStatusWatcher.openWatcher }
                  : {}),
                ...(input.gitStatusWatcher.schedule
                  ? { schedule: input.gitStatusWatcher.schedule }
                  : {}),
              },
            }
          : {}),
        ...(input.publish
          ? { onWatcherEvent: (event) => input.publish?.('git.statusInvalidated', event) }
          : {}),
      })
    : undefined

  // GitHub remote source control (#423): the remote layer on the local git
  // lane. Repositories resolve through the worktree service's registered
  // records (their canonical roots are the only push roots), worktrees stay
  // generation-fenced, and gh is reached through the bounded runner seam —
  // without a verified scope the operations stay typed-unavailable through
  // the composition fallback.
  // The host-owned service re-reads the repository registry per call; index its
  // records and repo ids by the registry file's identity. Injected services keep
  // their direct listRepos path.
  const hostOwnsRepoList = input.worktreeService === undefined
  const hostRepoContexts = createIdentityMemo({
    identity: () => fileIdentity(repoRegistryFile),
    load: () => {
      const list: GithubRepoContext[] = scopedRepos().map((record) => {
        const defaultBranch = record.defaultRef?.replace(/^refs\/heads\//, '')
        return {
          repoId: record.id,
          canonicalRoot: record.canonicalRoot,
          ...(record.remote !== undefined ? { remote: record.remote } : {}),
          ...(defaultBranch ? { defaultBranch } : {}),
        }
      })
      const byId = new Map<string, GithubRepoContext>()
      for (const repo of list) if (!byId.has(repo.repoId)) byId.set(repo.repoId, repo)
      return { list, byId }
    },
  })
  const registeredRepos = (service?: WorktreeService) => (): readonly GithubRepoContext[] => {
    if (hostOwnsRepoList && service === worktreeService) return hostRepoContexts.get().list
    return (service?.listRepos(input.scope!) ?? []).map((repo) => ({
      repoId: repo.id,
      canonicalRoot: repo.canonicalRoot,
      ...(repo.remote !== undefined ? { remote: repo.remote } : {}),
      ...(repo.defaultBranch !== undefined ? { defaultBranch: repo.defaultBranch } : {}),
    }))
  }
  const resolveRegisteredRepo = (
    service: WorktreeService | undefined,
    repoId: string
  ): GithubRepoContext | undefined => {
    if (hostOwnsRepoList && service === worktreeService)
      return hostRepoContexts.get().byId.get(repoId)
    return registeredRepos(service)().find((repo) => repo.repoId === repoId)
  }
  const github = input.scope
    ? registerGithubRuntime({
        authority: input.authority,
        scope: input.scope,
        dataDir: input.dataDir,
        resolveRepo: (repoId) => resolveRegisteredRepo(worktreeService, repoId),
        listRepos: registeredRepos(worktreeService),
        resolveWorktree: (worktreeId) => {
          const record = lookupWorktree(worktreeId)
          if (!record) return undefined
          return {
            canonicalRoot: record.canonicalRoot,
            rootIdentity: record.rootIdentity,
            generation: record.generation,
            lifecycle: record.lifecycle,
            repoId: record.repoId,
          }
        },
        ...(input.runGh ? { runGh: input.runGh } : {}),
        ...(connections ? { resolveGitHosting: connections.resolveGitHosting } : {}),
      })
    : undefined
  // The GitLab mirror of the collaboration contract, through the user's
  // `glab` context; the same registered repositories, classified by remote.
  const gitlab = input.scope
    ? registerGitlabRuntime({
        authority: input.authority,
        scope: input.scope,
        resolveRepo: (repoId) => resolveRegisteredRepo(worktreeService, repoId),
        listRepos: registeredRepos(worktreeService),
        ...(input.runGlab ? { runGlab: input.runGlab } : {}),
        ...(connections ? { resolveGitHosting: connections.resolveGitHosting } : {}),
      })
    : undefined

  // #424: when the component manifest is composed in, the composition
  // constructs and holds the M10 supervision engine over its durable journal
  // (launch/exit records under the data dir). The engine starts nothing on
  // its own — it is deterministic over its adapter seam, and the resources
  // surface consumes it read-only: the snapshot, the journal, and the public
  // stop API (which re-proves launch identity before any signal, TM-004).
  // Without a manifest nothing is constructed and the resources surface
  // keeps its truthful-empty contract.
  let supervisor: Supervisor | undefined
  let supervisionJournal: { list(): readonly SupervisionRecord[] } | undefined
  if (input.componentManifest && input.scope) {
    const records = createRecordStore(
      input.supervisionRecordsDir ?? join(input.dataDir, 'dev-runtime', 'supervision')
    )
    supervisor = createSupervisor({
      manifest: input.componentManifest,
      adapter: input.supervisionAdapter ?? createProcessAdapter({}),
      records,
    })
    supervisionJournal = records
  }

  // #424 runtime resources, usage, activity, and safe cleanup. The listing
  // providers compose the #422 port inventory and the supervision view
  // read-only; the destructive stop path re-checks the envelope
  // resource binding, the live generation, and the plan digest, and then
  // delegates the side effect to the supervision engine's public API.
  let resources: ReturnType<typeof registerResourcesRuntime> | undefined
  let cleanupPolicies: CleanupPolicyAuthority | undefined
  let usage = input.usage
  if (input.scope) {
    // The real seams: the constructed engine (a scripted view overrides it),
    // the bounded `ps` sampler, the read-only retained-data projection over
    // the local stores, and the read-only cleanup facts from the composed
    // worktree service. Every default is truthful: failures of a source
    // leave that source absent, never fabricated.
    const supervisionView = input.supervision ?? supervisor
    const supervisionRecords = input.supervisionRecords ?? supervisionJournal
    const sampleProcesses = input.sampleProcesses ?? createProcessSampler()
    const retainedData =
      input.retainedData ??
      createRetainedDataProjection({
        scope: input.scope,
        screenshots: browserDevices.screenshots,
        templateRecordsPath: join(
          input.dataDir,
          'dev-runtime',
          'worktrees',
          'templates',
          'records.json'
        ),
      })
    const worktreeFacts = (() => {
      if (input.cleanupWorktreeFacts) return input.cleanupWorktreeFacts
      if (!worktreeService) return undefined
      // #424: the two provable cleanup facts the read-only adapter gained.
      // `pr_merged` cites the merge service's durable journal and verifies the
      // recorded ref state; `active_owned_resources` counts the live
      // owned-resource census built from the registries this composition
      // already holds (terminal census, harness run history, browser lane
      // registry, joined through the project-session records). A census or
      // journal failure leaves the fact absent — every cleanup predicate over
      // an absent fact fails closed.
      const liveLaneStates: ReadonlySet<string> = new Set([
        'provisioning',
        'ready',
        'navigating',
        'suspended',
        'recovering',
      ])
      const ownedResourceCensus = async (): Promise<readonly OwnedResourceRef[]> => {
        const owned: OwnedResourceRef[] = []
        // Running terminals by the terminal registrar's live census. A
        // sidecar failure THROWS (a census that cannot observe cannot prove
        // absence), which the facts adapter turns into fail-closed absence.
        if (terminal?.census) {
          for (const entry of await terminal.census()) {
            owned.push({
              id: entry.terminalId,
              kind: 'terminal',
              worktreeId: entry.worktreeId,
              generation: entry.generation,
            })
          }
        }
        // Active harness runs (durable run history), joined to their worktree
        // through the runtime-session record. Terminal-state runs are not
        // attached; `unknown` is a holding state and still counts.
        if (harness && projectSession) {
          for (const run of historySnapshot().runs) {
            if (isTerminalRunState(run.state)) continue
            const session = projectSession.getSession(run.runtimeSessionId)
            if (!session) continue
            owned.push({
              id: run.id,
              kind: 'harness',
              worktreeId: session.worktreeId,
              generation: session.generation,
            })
          }
        }
        // Active browser lanes (the lane registry's live records), joined to
        // their worktree the same way. Closed/closing/crashed lanes hold
        // nothing.
        for (const lane of browserDevices.lanes.list({}).items) {
          if (!liveLaneStates.has(lane.state)) continue
          if (
            lane.scope.accountId !== input.scope!.accountId ||
            lane.scope.workspaceId !== input.scope!.workspaceId ||
            lane.scope.runtimeNodeId !== input.scope!.runtimeNodeId
          )
            continue
          const session = projectSession?.getSession(lane.runtimeSessionId)
          if (!session) continue
          owned.push({
            id: lane.id,
            kind: 'browser',
            worktreeId: session.worktreeId,
            generation: lane.generation,
          })
        }
        return owned
      }
      return createCleanupWorktreeFacts({
        worktrees: {
          getWorktree: (_scope, worktreeId) => lookupWorktree(worktreeId),
          leases: worktreeService.leases,
        },
        scope: input.scope,
        mergeRecordsPath: join(input.dataDir, 'dev-runtime', 'worktrees', 'merge-records.json'),
        census: ownedResourceCensus,
      })
    })()
    cleanupPolicies = createCleanupPolicyAuthority({
      authority: input.authority,
      dataDir: input.dataDir,
      scope: input.scope,
      approvalVerifier: input.approvalVerifier,
      ...(worktreeFacts ? { worktreeFacts } : {}),
    })
    // #424: the usage surface serves the on-device facts the durable records
    // prove (harness session counts and wall-clock durations) plus typed-unavailable rows for everything no
    // provable source exists yet: file-stream bytes (the relay keeps sessions
    // in memory only) and provider-billed usage (no reviewed endpoint and no
    // vault credential — the handoff stays open until terms review lands).
    // The Usage app: ccusage estimates across every agent on the machine, read only after the
    // user turns Usage on. Its 30-day per-agent rows also appear in Agents & usage.
    const ccusageHost = createCcusageHost({
      installer: createCcusageInstaller({
        shippedDir:
          input.ccusageShippedDir ?? join(import.meta.dir, '..', '..', 'resources', 'ccusage'),
        root: join(input.dataDir, 'tools', 'ccusage'),
        bun: process.execPath,
      }),
      statePath: ccusageStatePath(input.dataDir),
      scanDir: join(input.dataDir, 'usage', 'scans'),
      ...(input.usageAccountHomes ? { accountHomes: input.usageAccountHomes } : {}),
      onlinePrices: createOnlinePrices({
        cachePath: join(input.dataDir, 'usage', 'models-dev.json'),
        offline: nonessentialTrafficDisabled(),
      }),
      // Turning Usage off also drops its rows from Agents & usage, including a poll in flight.
      onEnabledChange: (enabled) => {
        if (!enabled) usage?.forget(ccusageHost.adapter.provider)
      },
    })
    registerUsageRuntime({ authority: input.authority, host: ccusageHost })
    const usageAdapters = [
      ...(harness?.history ? [createHarnessUsageAdapter({ runs: harness.history })] : []),
      ccusageHost.adapter,
      createTypedUnavailableUsageAdapter({
        provider: 'device:file-stream',
        source: 'harness_protocol',
        reason:
          'the stream relay keeps its sessions in memory only; file-stream usage needs a durable transfer journal, which does not exist yet',
      }),
      ...(['codex', 'claude'] as const).map((provider) =>
        createTypedUnavailableUsageAdapter({
          provider,
          reason: `no reviewed ${provider} usage endpoint exists; provider-billed usage needs a terms-reviewed fixed endpoint and a vault credential`,
        })
      ),
    ]
    usage = usage ?? createUsageService({ adapters: usageAdapters })
    // Machine-wide resources: settings, the foreign inventory, the
    // user-confirmed foreign stop, and lazy worktree storage measurement.
    const resourcePreferences = createResourcePreferenceStore({ dataDir: input.dataDir })
    const runResourceCommand =
      input.runResourceCommand ??
      (process.platform === 'darwin' || process.platform === 'linux'
        ? withLinuxProcAnswers(createCappedCommandRunner())
        : undefined)
    let ownedPids: (() => ReadonlySet<number>) | undefined
    const machine = runResourceCommand
      ? createMachineInventory({
          run: runResourceCommand,
          preferences: () => resourcePreferences.current(),
          ownedPids: () => ownedPids?.() ?? new Set(),
          worktreeRoots: () =>
            worktreeService
              ?.listWorktrees({ scope: input.scope! })
              .map((worktree) => ({ id: worktree.id, root: worktree.canonicalRoot })) ?? [],
          ...(input.machineStats ? { machineStats: input.machineStats } : {}),
          // A scripted process table has no matching /proc.
          ...(process.platform === 'linux' && !input.runResourceCommand
            ? { footprint: linuxFootprintReader() }
            : {}),
          otherWorkspaceTerminals: () => terminal?.otherScopeTerminals(),
          terminalPids: () => terminal?.livePids() ?? [],
        })
      : undefined
    const foreignStop =
      machine && runResourceCommand
        ? createForeignStopAuthority({
            scope: input.scope,
            inventory: machine,
            observe: createLiveIdentityObserver(runResourceCommand),
            ...(input.foreignSignal ? { signal: input.foreignSignal } : {}),
          })
        : undefined
    const storageScope = input.scope
    const worktreeStorage = worktreeService
      ? createWorktreeStorage({
          worktrees: () =>
            worktreeService
              .listWorktrees({ scope: storageScope })
              .filter((worktree) => worktree.quarantine === undefined)
              .map((worktree) => ({ id: worktree.id, root: worktree.canonicalRoot })),
        })
      : undefined
    // Machine-wide janitor (owner follow-up): macOS-only cleanup of
    // well-known junk and unregistered worktrees. Scan roots default to the
    // register's authorized repository roots (the user's configured project
    // roots); a scripted authority overrides the whole seam in tests. Off
    // darwin nothing is composed and the handlers fail closed.
    const janitor =
      process.platform === 'darwin'
        ? (input.janitor ??
          createJanitorAuthority({
            scope: input.scope,
            gitWorktreeList: (root) =>
              runGitChecked(['worktree', 'list', '--porcelain'], {
                cwd: root,
                timeoutMs: 5_000,
              }).then((result) => result.stdout),
            gitWorktreePrune: pruneJanitorWorktree,
            gitWorktreeLock: (root, path, reason) =>
              runGitChecked(['worktree', 'lock', '--reason', reason, '--', path], {
                cwd: root,
                timeoutMs: 5_000,
              }).then(() => undefined),
            gitWorktreeRepair: (root, path) =>
              runGitChecked(['worktree', 'repair', '--', path], {
                cwd: root,
                timeoutMs: 5_000,
              }).then(() => undefined),
            // Junk exists wherever it was made: besides the user's configured
            // project roots, a bounded read-only search of the home finds the
            // repositories whose worktrees Adea never created.
            searchRoots: () => [
              homedir(),
              // Folders the owner added in Junk & leftovers.
              ...expandSearchFolders(
                resourcePreferences.current().janitorSearchFolders ?? [],
                homedir()
              ),
            ],
            gitWorktreeFacts: readJanitorWorktreeFacts,
            gitIgnoredPaths: readJanitorIgnoredPaths,
            registeredRoots: () => worktreeService?.registeredRoots() ?? [],
            scanRoots:
              input.janitorScanRoots ??
              (() =>
                everyRootBookmark(roots, { scope: input.scope!, kind: 'repository' }).map(
                  (bookmark) => bookmark.canonicalRoot
                )),
          }))
        : undefined
    if (sandboxSessions || (terminal && runResourceCommand)) {
      const scope = input.scope
      sessionServices = async (runtimeSessionId, wanted) => {
        const session = projectSession?.getSession(runtimeSessionId)
        if (!session || session.archived) return []
        const mode = sessionResourceModeOf(session, scope)
        if (mode === 'sandbox')
          return ((await sandboxForwards?.open(runtimeSessionId, wanted)) ?? []).map((forward) => ({
            host: '127.0.0.1',
            port: forward.hostPort,
            ownerId: runtimeSessionId,
            runtimeSessionId,
          }))
        if (mode !== 'host' || !terminal || !runResourceCommand) return []
        const ports = await observeSessionPorts(
          runResourceCommand,
          () => terminal.observeSessionProcesses(runtimeSessionId, session.worktreeId),
          { ipv6Loopback: true }
        )
        return ports.map((port) => ({
          host: port.host,
          port: port.port,
          ownerId: port.processRecordId ?? port.id,
          runtimeSessionId,
        }))
      }
    }
    if (sandboxSessions || (terminal && runResourceCommand)) {
      const scope = input.scope
      resolvePreview = async ({ runtimeSessionId, worktreeId, listenerId }) => {
        const initial = projectSession?.getSession(runtimeSessionId)
        if (!initial || initial.worktreeId !== worktreeId || initial.archived) return undefined
        const mode = sessionResourceModeOf(initial, scope)
        if (mode !== 'host' && mode !== 'sandbox') return undefined
        const current = () => {
          const session = projectSession?.getSession(runtimeSessionId)
          return (
            sessionResourceModeOf(session, scope) === mode &&
            session?.archived === false &&
            session.generation === initial.generation &&
            session.version === initial.version &&
            session.worktreeId === worktreeId
          )
        }
        if (!current()) return undefined
        if (mode === 'sandbox') {
          const target = await sandboxSessions?.resolvePreview(
            runtimeSessionId,
            worktreeId,
            listenerId
          )
          return target && current()
            ? { ...target, current: () => current() && target.current() }
            : undefined
        }
        if (!terminal || !runResourceCommand) return undefined
        const ports = await observeSessionPorts(runResourceCommand, () =>
          terminal.observeSessionProcesses(runtimeSessionId, worktreeId)
        )
        const match = ports.find((port) => port.id === listenerId)
        return match && current() ? { port: match.port, current } : undefined
      }
    }
    if (sandboxSessions) {
      const sandboxes = sandboxSessions
      sandboxForwards = createLocalForwards({
        servers: async (runtimeSessionId) => {
          const worktreeId = projectSession?.getSession(runtimeSessionId)?.worktreeId
          if (!worktreeId) return []
          return sandboxes.previewServers(runtimeSessionId, worktreeId)
        },
      })
    }
    resources = registerResourcesRuntime({
      authority: input.authority,
      scope: input.scope,
      ports: browserDevices.ports,
      sessionPorts: async (sessionId, worktreeId) => {
        const scope = input.scope!
        const session = projectSession?.getSession(sessionId)
        const mode = sessionResourceModeOf(session, scope)
        const refuse = (code: DevError['code'], message: string): never => {
          throw {
            code,
            message,
            retryable: false,
            observedAt: new Date().toISOString(),
          } satisfies DevError
        }
        if (!mode || !session) return refuse('not_found', 'No such Dev session on this machine.')
        if (worktreeId !== undefined && session.worktreeId !== worktreeId)
          return refuse('identity_mismatch', 'The checkout does not belong to this Dev session.')
        if (mode === 'host') {
          if (!terminal || !runResourceCommand || input.ownedServices) return undefined
          const observed = await observeSessionPorts(
            runResourceCommand,
            () => terminal.observeSessionProcesses(sessionId, session.worktreeId),
            { ipv6Loopback: true }
          )
          const current = projectSession?.getSession(sessionId)
          if (
            !current ||
            current.archived ||
            current.generation !== session.generation ||
            current.worktreeId !== session.worktreeId
          )
            return refuse(
              'stale_generation',
              'Refresh the Dev session before inspecting its ports.'
            )
          return observed
        }
        if (mode !== 'sandbox' || !sandboxSessions)
          return refuse('capability_unavailable', 'This session has no port provider here.')
        if (!worktreeId)
          return refuse('identity_mismatch', 'Select the Sandbox checkout to inspect ports.')
        const { sandboxId, generation, ports } = await sandboxSessions.listeningPorts(
          sessionId,
          worktreeId
        )
        const verified = await sandboxSessions.previewListeners(sessionId, worktreeId)
        const current = projectSession?.getSession(sessionId)
        if (
          sessionResourceModeOf(current, scope) !== 'sandbox' ||
          current?.archived !== false ||
          current.version !== session.version ||
          current.generation !== session.generation ||
          current.worktreeId !== worktreeId
        )
          return refuse('stale_generation', 'Refresh the Dev session before inspecting its ports.')
        const selected = new Map(
          verified
            .filter((entry) => entry.generation === generation)
            .map((entry) => [entry.port, entry.id])
        )
        const observedAt = new Date().toISOString()
        return [...new Set([...ports, ...selected.keys()])].map((port) => {
          const id = selected.get(port)
          return {
            id: id ?? `${sandboxId}:${generation}:${port}`,
            scope,
            protocol: 'tcp',
            host: sandboxId,
            port,
            owner: id ? 'adea' : 'unknown',
            runtimeSessionId: sessionId,
            generation,
            state: 'observed',
            observedAt,
          }
        })
      },
      ...(supervisionView ? { supervision: supervisionView } : {}),
      ...(supervisionRecords ? { supervisionRecords } : {}),
      retainedData,
      usage,
      sampleProcesses,
      ...(terminal
        ? {
            terminalProcesses: (sessionId, worktreeId) =>
              sessionResourceMode(input.scope!, sessionId) === 'host'
                ? terminal.observeSessionProcesses(sessionId, worktreeId)
                : Promise.resolve([]),
          }
        : {}),
      preferences: resourcePreferences,
      ...(machine ? { machine } : {}),
      ...(foreignStop ? { foreignStop } : {}),
      ...(worktreeStorage ? { worktreeStorage } : {}),
      ...(janitor ? { janitor } : {}),
    })
    ownedPids = resources.ownedPids
  }

  // Everything without a reachable provider gets an explicit typed refusal,
  // so a registered-but-unimplemented operation can never masquerade as
  // success or as an unknown command.
  // A re-bind (workspace/account switch) or unbind (sign-out) revokes every
  // channel minted under the previous binding: reconnects fail closed and
  // must complete a fresh trusted handshake.
  const stopRevokingOnRebind = input.identity.onBindingChanged(() => {
    input.authority.revokeAllChannels()
  })

  return {
    roots,
    vault,
    grants,
    browserDevices,
    computerUse,
    ...(projectSession ? { projectSession } : {}),
    ...(sandboxSessions ? { prewarmSandbox: () => sandboxSessions?.prewarm() } : {}),
    ...(repos ? { repos } : {}),
    ...(harness ? { harness } : {}),
    ...(attachments ? { attachments } : {}),
    ...(connections ? { connections } : {}),
    worktrees: worktrees ?? {
      commands: [] as DevOperation[],
      registeredCommands: 0,
      prepare: async () => false,
      discardPrepared: async () => undefined,
      sweepPrepared: async () => undefined,
      baseDirFor: () => {
        throw new Error('worktrees need a verified scope')
      },
    },
    ...(execution ? { execution } : {}),
    ...(worktreeService ? { worktreeService } : {}),
    ...(files ? { files } : {}),
    ...(git ? { git } : {}),
    ...(github ? { github } : {}),
    ...(gitlab ? { gitlab } : {}),
    ...(terminal ? { terminal } : {}),
    ...(resources ? { resources } : {}),
    ...(supervisor ? { supervision: supervisor } : {}),
    ...(supervisionJournal ? { supervisionRecords: supervisionJournal } : {}),
    ...(cleanupPolicies ? { cleanupPolicies } : {}),
    ...(usage ? { usage } : {}),
    ...(accountPeerDev ? { accountPeerDev } : {}),
    ...(directPeerDev ? { directPeerDev } : {}),
    registration: completeRuntimeRegistration(input.authority),
    stopActions: async () => projectActions?.dispose(),
    dispose: () => {
      stopRevokingOnRebind()
      void projectActions?.dispose()
      git?.statusWatchers.stopAll()
      directPeerDev?.detach()
      peerRuntime?.dispose()
      peerBridge?.stop()
      accountPeerDev?.detach()
      folderSync?.stop()
      browserDevices.dispose()
      sandboxForwards?.dispose()
      terminal?.dispose()
      machineRoots?.notifier?.dispose()
      machineRoots?.askpass.close()
    },
  }
}

/** Why Remove project ended a run and closed its terminal's streams. */
const PROJECT_REMOVED = 'project removed'
/** Why archiving a session (closing its tab) ended a run and closed its terminal's streams. */
const SESSION_ARCHIVED = 'session archived'

/** One checkout per repository kept ready in the shipped shell, so New session skips
 *  `git worktree add`. Kept here, not in `bun/index.ts`, whose digest the acceptance entry pins. */
const SHIPPED_PREPARED_WORKTREES = 1

function preparedWorktreesFor(
  input: Readonly<{ preparedWorktrees?: number; ccusageShippedDir?: string }>
): number {
  if (input.preparedWorktrees !== undefined) return input.preparedWorktrees
  return input.ccusageShippedDir ? SHIPPED_PREPARED_WORKTREES : 0
}
