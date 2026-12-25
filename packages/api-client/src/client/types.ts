import type {
  AccountSummary,
  AgentSummary,
  ArtifactLocation,
  ArtifactSummary,
  ChannelReadStateSummary,
  ChannelSummary,
  ConversationParticipantRef,
  ContentRefSummary,
  OctyProactiveRef,
  OpenedMessage,
  PrincipalRef,
  ProjectMemberSummary,
  ProjectSourceKind,
  ProjectSummary,
  TaskKind,
  TaskSummary,
  WorkspaceInvitationRole,
  WorkspaceInvitationSummary,
  WorkspaceMemberRole,
  WorkspaceMemberSummary,
  WorkspaceSummary,
} from '@adea-ai/types'

export type {
  ApiRuntimeDeviceOnline,
  ApiRuntimeConnection,
  ApiRuntimeNode,
  ApiRuntimeNodeMachine,
  ApiRuntimeNodeConnectionsResponse,
  ApiRuntimeNodesResponse,
  RuntimeConnectionUnknownField,
} from '../runtime-connections'
export {
  runtimeConnectionDiscoveryUnknownDependencies,
  runtimeNodeDeviceOnline,
} from '../runtime-connections'

export type ApiAgentCreateInput = Readonly<{
  avatarRef?: string
  characterRef?: string
  name: string
  presentationMetadata?: Readonly<Record<string, string>>
  profileId: string
  profileVersion: string
  roleSummary?: string
  projectId?: string
  /**
   * Makes the agent as a draft that takes no turns until it is enabled (#443), on this machine or
   * on Adea alike.
   */
  draft?: boolean
}>
export type ApiAgentPresentationInput = Readonly<{
  avatarRef?: string | null
  characterRef?: string | null
  /** The Agent `revision` the editor opened; a superseded revision answers 409. */
  expectedRevision: number
  name?: string
  presentationMetadata?: Readonly<Record<string, string>>
  roleSummary?: string | null
}>
export type ApiAgentProjectInput = Readonly<{
  expectedRevision: number
  projectId: string | null
}>
export type ApiAgentProfileInput = Readonly<{
  expectedRevision: number
  profileId: string
  profileVersion: string
}>
export type ApiAgentResponse = Readonly<{ agent: AgentSummary }>
/**
 * Where an Agent's fact came from, as its owner reads it (#440). `user`: the person wrote it;
 * `message`: saved from a message; `conversation` / `task`: the Agent proposed it there and the
 * person approved it. A pointer (and title) is present only while the source still opens for the
 * Agent; otherwise `available` is false and nothing of the source is kept.
 */
export type ApiAgentMemorySource = Readonly<{
  kind: 'user' | 'message' | 'conversation' | 'task'
  available: boolean
  channelId?: string
  messageId?: string
  taskId?: string
  title?: string
}>
/** One fact an Agent keeps across its conversations, as its owner reads it. */
export type ApiAgentMemoryEntry = Readonly<{
  id: string
  agentId: string
  text: string
  /** The conversation message it was saved from, while that message still opens. */
  sourceMessageId?: string
  createdAt: string
  /** Absent on an older host: every fact there is active and the person's own. */
  status?: 'active' | 'pending'
  revision?: number
  source?: ApiAgentMemorySource
  updatedAt?: string
  /** A signed-in workspace's fact this session could not open (its relay is not approved yet). */
  unreadable?: boolean
}>
/** A fact as Adea stores it for a signed-in workspace: its text sealed for the person's sessions. */
export type ApiSealedAgentMemoryEntry = Omit<ApiAgentMemoryEntry, 'text' | 'unreadable'> &
  Readonly<{
    textSealed: Readonly<{
      workspaceId: string
      messageId: string
      field: 'agent-memory'
      ckv: number
      nonce: string
      ciphertext: string
    }>
  }>
export type ApiSealedAgentMemoryResponse = Readonly<{
  memory: readonly ApiSealedAgentMemoryEntry[]
  proposals?: readonly ApiSealedAgentMemoryEntry[]
}>
/**
 * A named model and effort an Agent can run with in a signed-in workspace (#437). The model is one
 * of the machine's connections; `agentCount` is how many Agents run with it now.
 */
export type ApiAgentModelProfile = Readonly<{
  id: string
  name: string
  connectionRef: string
  providerModel: string
  thinkingLevel: import('../model-connections').ApiModelThinkingLevel | null
  revision: number
  agentCount: number
  updatedAt: string
}>
export type ApiAgentModelProfileInput = Readonly<{
  name: string
  connectionRef: string
  providerModel: string
  thinkingLevel: import('../model-connections').ApiModelThinkingLevel | null
}>
export type ApiAgentModelProfilesResponse = Readonly<{
  profiles: readonly ApiAgentModelProfile[]
}>
export type ApiAgentMemoryResponse = Readonly<{
  memory: readonly ApiAgentMemoryEntry[]
  /** Facts the Agent proposed, waiting for the person's review; never given to a turn. */
  proposals?: readonly ApiAgentMemoryEntry[]
}>

// ─── Agent profile settings (#437) ─────────────────────────────────────────────
// What one agent runs with besides its identity: its own instructions, the skills turned on for it,
// an optional model and effort, and where its turns run. Saved against the revision the editor
// opened, after a preview of the effective settings; a turn runs with the revision it was admitted
// with. Never a permission: tools still ask at admission (standing rules are separate, #448).

/** Where an agent's turns run: the machine chosen in Settings, this machine, or one paired machine. */
export type ApiAgentRunsOn =
  | Readonly<{ kind: 'default' }>
  | Readonly<{ kind: 'this_machine' }>
  | Readonly<{ kind: 'machine'; machineId: string }>
/** A skill turned on for one agent, pinned to the content it had when it was turned on. */
export type ApiAgentSkillPick = Readonly<{ id: string; name: string; digest: string }>
/** An agent's own model; its effort is kept beside it. */
export type ApiAgentModelPick = Readonly<{ connectionRef: string; providerModel: string }>
export type ApiAgentProfileSettings = Readonly<{
  instructions: string | null
  skills: readonly ApiAgentSkillPick[]
  model: ApiAgentModelPick | null
  effort: import('../model-connections').ApiModelThinkingLevel | null
  runsOn: ApiAgentRunsOn
}>
/** What the editor proposes. Skills are named by inventory id; a skill already on keeps its pin
 *  unless it is listed in `renewSkillIds`, which pins the content installed now. */
export type ApiAgentProfileDraft = Readonly<{
  instructions: string | null
  skillIds: readonly string[]
  renewSkillIds?: readonly string[]
  model: ApiAgentModelPick | null
  effort: import('../model-connections').ApiModelThinkingLevel | null
  runsOn: ApiAgentRunsOn
}>
/**
 * A turned-on skill as a turn would get it: `on`; `missing` (no longer installed); `changed` (its
 * files changed since it was turned on, so the new content is not authorized until it is renewed);
 * `invalid` (unreadable or conflicting); `unknown` (the inventory could not be read). Only `on`
 * reaches a turn.
 */
export type ApiAgentSkillState = 'on' | 'missing' | 'changed' | 'invalid' | 'unknown'
/** `unknown` when the machine that would answer could not be asked. */
export type ApiAgentRequirementState = 'ready' | 'unavailable' | 'unknown'
export type ApiAgentProfileEffective = Readonly<{
  instructions: string | null
  model: Readonly<{
    source: 'agent' | 'workspace' | 'host'
    providerModel?: string
    state: ApiAgentRequirementState
  }>
  effort: Readonly<{
    source: 'agent' | 'workspace' | 'host'
    level?: import('../model-connections').ApiModelThinkingLevel
    state: ApiAgentRequirementState
  }>
  runsOn: Readonly<{
    source: 'agent' | 'default'
    kind: 'this_machine' | 'machine'
    machineId?: string
    name: string
    state: ApiAgentRequirementState
  }>
  skills: readonly Readonly<{ id: string; name: string; state: ApiAgentSkillState }>[]
}>
/** The agent's conversations a save reaches (their next turns), and its turns that keep theirs. */
export type ApiAgentProfileAffected = Readonly<{ conversations: number; running: number }>
export type ApiAgentSkillOption = Readonly<{
  id: string
  name: string
  description?: string
  state: 'ready' | 'invalid'
}>
export type ApiAgentModelOption = Readonly<{
  connectionRef: string
  provider: string
  providerModel: string
  ready: boolean
  thinkingLevels: readonly import('../model-connections').ApiModelThinkingLevel[]
}>
export type ApiAgentMachineOption = Readonly<{ id: string; name: string; usable: boolean }>
export type ApiAgentProfileOptions = Readonly<{
  skills: readonly ApiAgentSkillOption[]
  skillsAvailable: boolean
  models: readonly ApiAgentModelOption[]
  modelsAvailable: boolean
  /** The model and effort the agent inherits when it names none. */
  workspaceModel?: Readonly<{
    providerModel: string
    thinkingLevel?: import('../model-connections').ApiModelThinkingLevel
  }>
  machines: readonly ApiAgentMachineOption[]
  /** The machine new turns go to by default, by name. */
  defaultMachine: string
}>
export type ApiAgentProfileView = Readonly<{
  agentId: string
  /** 0 until the first save: the agent runs with the inherited defaults. */
  revision: number
  settings: ApiAgentProfileSettings
  effective: ApiAgentProfileEffective
  affected: ApiAgentProfileAffected
  options: ApiAgentProfileOptions
}>
/** The draft as it would be saved and what it would run with. Saving needs its `previewDigest`. */
export type ApiAgentProfilePreview = Readonly<{
  revision: number
  settings: ApiAgentProfileSettings
  effective: ApiAgentProfileEffective
  affected: ApiAgentProfileAffected
  previewDigest: string
}>
export type ApiAgentProfileSaveInput = Readonly<{
  expectedRevision: number
  draft: ApiAgentProfileDraft
  previewDigest: string
}>
export type ApiAgentMemoryInput = Readonly<{ text: string; sourceMessageId?: string }>
/** The person's review of one proposal, at the revision they saw; `text` is their edit. */
export type ApiAgentMemoryReview = Readonly<{
  decision: 'accept' | 'reject'
  expectedRevision: number
  text?: string
}>
/** An agent that lives with a provider, linked from this machine (#387). */
export type ApiExternalAgentLink = Readonly<{
  agentId: string
  provider: 'grok_bot' | 'openai_dot'
  state: 'pending' | 'ready' | 'revoked'
  webhookSet: boolean
  /** Why the last check could not be delivered, while the link still waits for an answer. */
  checkFailure?: string | null
  capabilities: Readonly<{
    sharedContext: boolean
    progress: boolean
    cancel: boolean
    multipleAgents: boolean
    replyNeedsApproval: boolean
    inbound: 'device_webhook' | 'mcp_events'
  }>
}>
/** Shown once: what the person pastes into the provider's custom connector. */
export type ApiExternalAgentConnected = Readonly<{
  agent: AgentSummary
  link: ApiExternalAgentLink
  connector: Readonly<{ url: string; token: string }>
}>
/** What became of one message handed to an external agent. Sent is never answered. */
export type ApiExternalAgentDeliveryStatus = Readonly<{
  messageId: string | null
  state: 'queued' | 'sent' | 'failed' | 'answered' | 'cancelled'
  failureCode: string | null
  late: boolean
}>
/** An answer this machine opened for a signed-in workspace's chat, waiting to be posted. */
export type ApiHeldExternalAgentReply = Readonly<{
  relayReplyId: string
  agentId: string
  channelId: string
  messageId: string
  replyId: string
  text: string
  /** Answers a group's turn (#388), which may have ended since. */
  group?: boolean
}>
/** One earlier message handed to an external agent with a new one; in a group, `author` said it. */
export type ApiExternalAgentHistoryEntry = Readonly<{
  role: 'person' | 'agent'
  text: string
  author?: string
}>
/** The group a message is handed over from (#388): its name, its agents, and whom it asks. */
export type ApiExternalAgentGroup = Readonly<{
  title: string
  participants: readonly string[]
  addressed: readonly string[]
}>
export type ApiWorkspaceLeadResponse = Readonly<{ lead: AgentSummary | null }>

export type ApiArtifactCreateInput = Readonly<{
  agentId?: string
  availability?: ArtifactSummary['availability']
  checksumSha256: string
  executionRef?: string
  filename: string
  location: ArtifactLocation
  mediaType: string
  provenance?: Readonly<Record<string, unknown>>
  retentionPolicy?: ArtifactSummary['retentionPolicy']
  sensitivity?: ArtifactSummary['sensitivity']
  sizeBytes: number
  sourceArtifactRef: string
  sourcePrincipal: PrincipalRef
  taskId?: string
}>
export type ApiArtifactResponse = Readonly<{ artifact: ArtifactSummary }>

/** One page of a workspace's artifacts, newest first; `next` reads the page before it. */
export type ApiArtifactPage = Readonly<{
  artifacts: readonly ArtifactSummary[]
  next?: string
}>

export type ApiTaskCommand = Readonly<{
  correlationId?: string
  expectedVersion?: number
  idempotencyKey: string
  requestId: string
}>
export type ApiTaskCreateInput = Readonly<{
  agentId?: string
  artifactRefs?: readonly string[]
  controlPlaneExecutionRef?: string
  controlPlaneWorkflowRef?: string
  conversation?: Readonly<{
    channelId?: string
    messageId?: string
    threadRootMessageId?: string
  }>
  dependencyIds?: readonly string[]
  kind?: TaskKind
  objective?: string
  objectiveContentRefId?: string
  priority?: 'low' | 'normal' | 'high' | 'urgent'
  projectId?: string
  title: string
}>
export type ApiTaskUpdateInput = Readonly<{
  controlPlaneExecutionRef?: string | null
  controlPlaneWorkflowRef?: string | null
  kind?: TaskKind
  objective?: string
  objectiveContentRefId?: string
  priority?: 'low' | 'normal' | 'high' | 'urgent'
  title?: string
}>
export type ApiTaskResponse = Readonly<{
  task: TaskSummary
}>
export type ApiContentRefCreateInput = Readonly<{
  availability: Exclude<ContentRefSummary['availability'], 'deleted'>
  contentType: ContentRefSummary['contentType']
  digestSha256: string
  id: string
  keyVersion: number
  messageId?: string
  schemaVersion: number
  sensitivity: ContentRefSummary['sensitivity']
  storagePolicy: ContentRefSummary['storagePolicy']
  synchronizationPolicy: ContentRefSummary['synchronizationPolicy']
  taskId?: string
}>
export type ApiContentRefUpdateInput = Readonly<{
  availability: ContentRefSummary['availability']
  digestSha256: string
  expectedRevision: number
  keyVersion: number
  revision: number
}>
export type ApiContentRefResponse = Readonly<{ contentRef: ContentRefSummary }>
export type ApiReadStateResponse = Readonly<{
  readState: readonly ChannelReadStateSummary[]
  /** Set on a mark's answer that holds the marked conversation alone, not the whole read state. */
  partial?: true
}>
/** Counts-only unread status for every workspace the caller belongs to. */
export type ApiAccountSummaryResponse = AccountSummary
/**
 * The signed-in account's own profile: the name and photo shown for it on every machine. The photo
 * is a small `data:image/...;base64,` URL. Nulls were never set.
 */
export type ApiAccountProfile = Readonly<{
  name: string | null
  photo: string | null
  updatedAt: string | null
}>
export type ApiAccountProfileResponse = Readonly<{ profile: ApiAccountProfile }>
/** A name to set (`null` clears it), and `photo: null` to clear the photo. */
export type ApiAccountProfileUpdateInput = Readonly<{ name?: string | null; photo?: null }>

export type ApiChannelResponse = Readonly<{ channel: ChannelSummary }>
/**
 * One page of the channel list (`GET /channels?limit=n&after=id`), in id order. `nextAfter` is the
 * `after` of the next page, or null on the last one.
 */
export type ApiChannelPageResponse = Readonly<{
  channels: readonly ChannelSummary[]
  nextAfter: string | null
}>
export type {
  ApiAddressedTurn,
  ApiAddressedTurnCancelResponse,
  ApiAddressedTurnInput,
  ApiAddressedTurnPage,
  ApiAddressedTurnResponse,
  ApiAddressedTurnState,
} from '../addressed-turns'
export type {
  ApiLeadTurnChildNativeTarget,
  ApiLeadTurnChildRemoteSessionReference,
  ApiLeadTurnChildRemoteSession,
  ApiLeadTurnChild,
  ApiLeadTurnChildCancelResponse,
  ApiLeadTurnChildrenCursor,
  ApiLeadTurnChildrenQuery,
  ApiLeadTurnChildrenPage,
  ApiLeadTurnChildrenResponse,
  ApiLeadTurnChildTargetResponse,
  ApiHandoffTarget,
  ApiLeadChildAllowance,
  ApiLeadTurnStatus,
  ApiRequestedRoleModelSelections,
  ApiRequestedPayer,
  ApiLeadTurnMachineQueue,
  ApiLeadTurnResponse,
  ApiChannelLeadTurnResponse,
  ApiChannelLeadTurnsResponse,
  ApiAwaitingLeadTurn,
  ApiAwaitingLeadTurnsResponse,
  ApiFollowedLeadTurnsResponse,
  ApiLeadTurnProgress,
  ApiLeadTurnProgressResponse,
  LeadTurnRuntimeState,
  LeadTurnReasonCode,
  LeadTurnUnknownCause,
} from '../lead-turns'
import type { ApiHandoffTarget } from '../lead-turns'

export type ApiMessageResponse = Readonly<{
  message: OpenedMessage
  groupAddressRequest?: ApiGroupAddressRequest
  /** Canonical persistence is not runtime admission or execution. */
  leadTurn?: Readonly<{
    schemaVersion: 'pi-lead-intent/v1'
    intentId: string
    messageId: string
    dispatchKey: string
    state: 'blocked'
    reasonCode: 'ADMISSION_SERVICE_UNAVAILABLE'
    handoffTarget?: ApiHandoffTarget
  }>
}>
export type ApiGroupAddressRequest = Readonly<{
  schemaVersion: 'group-address/v1'
  outcomes: readonly (
    | Readonly<{ agentId: string; status: 'pending' | 'not_lead' | 'admitted'; turnId: string }>
    | Readonly<{ agentId: string; status: 'unavailable' }>
  )[]
  /** "Who pays" the sender picked for the request; a retried admission must carry the same. */
  requestedPayer?: import('../lead-turns').ApiRequestedPayer
}>
export type ApiMessagePage = Readonly<{
  messages: readonly OpenedMessage[]
  /** More messages follow; read them with `afterSequence`. */
  nextAfterSequence?: number
  /** Older messages exist (backward pages only); read them with `beforeSequence`. */
  nextBeforeSequence?: number
}>
export type ApiHandoffTargetRequest = Readonly<{
  /** The exact direct session this admission coordinates. */
  runtimeSessionId: string
  /** The task authority claimed; the server verifies visibility and stamps it. */
  taskId: string
  /** The session generation observed when requesting; newer supersedes. */
  expectedGeneration: number
}>
export type ApiMessageCreateInput = Readonly<{
  /** Explicit workspace lead admission; direct sessions remain ordinary messages. */
  leadTurn?: true
  groupAddressRequest?: Readonly<{
    schemaVersion: 'group-address/v1'
    agentIds: readonly string[]
    /** "Who pays" for the group lead's turn; retained with the request for retries. */
    requestedPayer?: import('../lead-turns').ApiRequestedPayer
  }>
  /** Structured handoff target; prose never carries the binding. */
  handoffTarget?: ApiHandoffTargetRequest
  requestedModelSelections?: import('../lead-turns').ApiRequestedRoleModelSelections
  /** With `leadTurn`: the payer picked before the turn; prepare refuses other disclosed funding. */
  requestedPayer?: import('../lead-turns').ApiRequestedPayer
  artifactIds?: readonly string[]
  bodyContentRefId?: string
  bodyText?: string
  executionRef?: string
  externalSessionRef?: string
  idempotencyKey: string
  mentions?: readonly ConversationParticipantRef[]
  /**
   * Octy's own brief, check-in or suggested task (adea#446): posted from the `octy.*` product
   * sender in the agent's own conversation, with `octyProactiveIdempotencyKey(proactive)` as key.
   */
  proactive?: OctyProactiveRef
  replyToMessageId?: string
  taskId?: string
  threadRootMessageId?: string
}>

export type ApiProjectCreateInput = Readonly<{
  iconKey: string
  /** Optional client-generated UUID; replaying the same create is idempotent. */
  id?: string
  name: string
  sourceKind?: ProjectSourceKind
}>

export type ApiProjectUpdateInput = Readonly<{
  /** A theme accent id or custom `#rrggbb`, or null to inherit the workspace accent. */
  accent?: ProjectSummary['accent']
  iconKey?: string
  name?: string
  sourceKind?: ProjectSourceKind
}>

/**
 * Explicit project-state promotion (archived → active). `expectedVersion` is
 * the integer `ProjectSummary.version` the caller observed and `confirmed` is
 * the owner's opt-in; neither has a default, so an unconfirmed or stale call
 * fails.
 */
export type ApiProjectRestoreInput = Readonly<{
  confirmed: true
  expectedVersion: number
}>

export type ApiProjectResponse = Readonly<{ project: ProjectSummary }>
export type ApiProjectMembersResponse = Readonly<{ members: readonly ProjectMemberSummary[] }>
export type ApiProjectMemberResponse = Readonly<{ member: ProjectMemberSummary }>
export type ApiProjectMemberRemoveResponse = Readonly<{ removed: boolean }>
export type ApiWorkspaceMembersResponse = Readonly<{ members: readonly WorkspaceMemberSummary[] }>
export type ApiWorkspaceInvitationsResponse = Readonly<{
  invitations: readonly WorkspaceInvitationSummary[]
}>
export type ApiWorkspaceInvitationCreateInput = Readonly<{
  email: string
  role: WorkspaceInvitationRole
}>
/**
 * The plaintext token is returned once, here, and never again: the server
 * stores only its digest. `acceptPath` carries the token in the URL fragment,
 * so it is not sent to the server, proxies or referrers when the link opens.
 */
export type ApiWorkspaceInvitationCreateResponse = Readonly<{
  acceptPath: string
  invitation: WorkspaceInvitationSummary
  token: string
}>
export type ApiWorkspaceInvitationResponse = Readonly<{ invitation: WorkspaceInvitationSummary }>
export type ApiWorkspaceInvitationAcceptResponse = Readonly<{
  joined: boolean
  workspaceId: string
}>
/**
 * What an invitee sees before accepting: the workspace, its owner, how many people are in it, and
 * the role they would hold, which for an existing member is the role they already have.
 */
export type ApiWorkspaceInvitationPreviewResponse = Readonly<{
  alreadyMember: boolean
  expiresAt: string
  memberCount: number
  ownerName: string | null
  role: WorkspaceMemberRole
  workspaceName: string
}>
export type ApiProjectArchiveResponse = Readonly<{ archived: true }>
export type ApiProjectDeleteResponse = Readonly<{ deleted: true }>

export type ApiWorkspaceResponse = {
  workspace: WorkspaceSummary
  agents: readonly AgentSummary[]
  tasks: readonly TaskSummary[]
}

export type ApiWorkspaceBootstrapResponse = {
  activeWorkspace: WorkspaceSummary | null
  principal: Readonly<{ displayName?: string; temporary: boolean; userId?: string }>
  sessionRotated: boolean
  temporaryCredential?: string
  workspaces: readonly WorkspaceSummary[]
}

export type ApiWorkspaceCreateResponse = {
  created: boolean
  workspace: WorkspaceSummary
}

export type ApiWorkspaceClaimResponse = Readonly<{ claimed: true }>

export type ApiWorkspaceReopenResponse = Readonly<{ workspace: WorkspaceSummary }>
export type ApiPortableExportDownload = Readonly<{ bytes: number; fileName: string; text: string }>

export type ApiPortableImportResult = Readonly<{
  /**
   * Where each restored body stood in the source when the export was taken. None travelled, so
   * every one but `deleted` is missing here; `offline` ones were pending on an unreachable device.
   * Absent from servers older than portable format version 2.
   */
  bodiesAtExport?: Readonly<Record<'available' | 'deleted' | 'missing' | 'offline', number>>
  contentDigest: string
  counts: Readonly<{
    agents: number
    channels: number
    messages: number
    projects: number
    tasks: number
  }> &
    Readonly<Record<string, number>>
  deferred: readonly Readonly<{ class: string; reason: string; treatment: string }>[]
  /** The bundle's format version. Absent from servers older than portable format version 2. */
  formatVersion?: 1 | 2
  /**
   * Artifacts the bundle describes. Their bytes never travel, so none is restored. Absent from
   * servers older than portable format version 2.
   */
  unrestoredArtifacts?: readonly Readonly<{
    artifactId: string
    availabilityAtExport: string
    checksumSha256: string
    filename: string
    locationKind: string
    mediaType: string
    sizeBytes: number
  }>[]
  workspaceId: string
}>

export type ApiWorkspaceArchiveResponse = Readonly<{ archived: true; workspaceId: string }>
export type ApiWorkspaceArchiveInput = Readonly<{ confirmed: true }>
export type ApiArchivedWorkspacesResponse = Readonly<{ workspaces: readonly WorkspaceSummary[] }>
export type ApiWorkspaceDeleteResponse = Readonly<{
  deleted: true
  workspaceId: string
  workspaces: readonly WorkspaceSummary[]
}>

export type ApiWorkspaceUpdateResponse = Readonly<{ workspace: WorkspaceSummary }>

export type ApiMarketplaceInstallInput = Readonly<{
  pluginId: string
  releaseId: string
  canonicalContentDigest: string
  requestedHarness: string
  /** Stable workspace/user/plugin installation scope owned by Control Plane. */
  installationInstanceId?: string
  workspaceIdentity: Readonly<{ userId: string; workspaceId: string }>
  idempotencyKey: string
}>

export type ApiMarketplaceInstallResponse = Readonly<{
  installationId: string
  installationInstanceId?: string
  pluginId: string
  releaseId: string
  canonicalContentDigest: string
  packageDigest?: string
  state: 'pending-authorization' | 'unavailable' | 'rejected-by-policy' | 'installed' | 'superseded'
  requiredConnectors: readonly string[]
  requiredCredentials: readonly string[]
  message?: string
}>

/** One installation as the Control Plane reports it for get and uninstall. */
export type ApiMarketplaceInstallation = Readonly<{
  installationId: string
  pluginId: string
  releaseId: string
  canonicalContentDigest: string
  catalogId: string
  installationInstanceId?: string
  packageDigest?: string
  requestedHarness: string
  state:
    | 'pending-authorization'
    | 'unavailable'
    | 'rejected-by-policy'
    | 'installed'
    | 'superseded'
    | 'uninstalled'
  installedBy: string
  installedAt: string
  updatedAt: string
  uninstalledBy?: string
  uninstalledAt?: string
}>

export type ApiMarketplaceInstallationResponse = Readonly<{
  installation: ApiMarketplaceInstallation
}>

export type ApiMarketplaceUninstallResponse = Readonly<{
  installation: ApiMarketplaceInstallation
  /** True when the installation was already uninstalled. */
  replayed: boolean
}>

export type ApiDesktopSessionCredential = Readonly<{
  credential: string
  sessionId: string
}>

/**
 * Provider keys: model provider API keys held in the vault of the Pi host on the workspace's
 * machine. Only the desktop app on that machine answers these calls; no cloud route serves them.
 * Metadata only: the secret is write-only, sent once on create or rotate and never returned.
 */
export type ApiProviderKeyStatus = 'active' | 'expired' | 'revoked' | 'secret_required'

export type ApiProviderKey = Readonly<{
  credentialId: string
  provider: string
  connectorRef: string
  status: ApiProviderKeyStatus
  revision: number
  createdAt: string
  rotatedAt?: string
  expiresAt?: string
  revokedAt?: string
  /** A copy of this machine's own key (Settings › Machines › Providers) the workspace inherits. */
  source?: 'machine'
}>

export type ApiProviderKeysResponse = Readonly<{
  canManage: boolean
  connections: readonly ApiProviderKey[]
}>

/** Which keys a call reads or changes: the workspace's own, or this machine's, which all inherit. */
export type ApiProviderKeyScope = 'workspace' | 'machine'

/** What copying this machine's keys into the workspace's vault left there. */
export type ApiMachineKeysSyncResponse = Readonly<{
  /** The machine keys the workspace holds now, unchanged copies. */
  inherited: readonly ApiProviderKey[]
  /** The copies this call added or replaced: their models still need setting up. */
  changed: readonly ApiProviderKey[]
}>

export type ApiProviderKeyResponse = Readonly<{ connection: ApiProviderKey }>

export type ApiProviderKeyCreateInput = Readonly<{
  idempotencyKey: string
  provider: string
  /**
   * Tells a second key of the same provider apart (`work`): a slug, kept in its connector
   * reference. The first key of a provider has none.
   */
  name?: string
  /** Write-only. Sent once to the machine's vault; never stored in Adea or echoed. */
  secret: string
  expiresAt?: string
}>

export type ApiProviderKeyRotateInput = Readonly<{
  idempotencyKey: string
  expectedRevision: number
  /** Write-only. Sent once to the machine's vault; never stored in Adea or echoed. */
  secret: string
}>

export type ApiClientOptions = {
  baseUrl?: string
  client?: 'browser' | 'desktop'
  fetchImpl?: typeof fetch
  getAccessToken?: () => string | undefined
  getDesktopSession?: () => ApiDesktopSessionCredential | undefined
  getTemporaryCredential?: () => string | undefined
}

/**
 * Who a group should hold, by stable identity: user ids and workspace-qualified
 * Agents. It carries no grant, revision or time; the server issues those.
 */
export type ApiGroupSelection = Readonly<{
  agents: readonly Readonly<{ agentId: string; workspaceId: string }>[]
  humans: readonly string[]
}>

/** One member's standing in a group (#1178). Carries no grant id, revision or content. */
export type ApiGroupStandingMember = Readonly<{
  /** When the member's access ends, or null when it does not expire. */
  expiresAt: string | null
  /** Whether the member may read and take turns right now. */
  inForce: boolean
  /** When the member joined. */
  joinedAt: string
  /** The first group sequence the member reads without an explicit share. */
  joinedSequence: number
  participant:
    | Readonly<{ kind: 'user'; userId: string }>
    | Readonly<{ agentId: string; kind: 'agent' }>
  state: 'effective' | 'expired' | 'not_yet_issued' | 'revoked'
}>

export type ApiGroupStandingResponse = Readonly<{
  standing: Readonly<{ channelId: string; members: readonly ApiGroupStandingMember[] }>
}>

/** Which earlier material a share unlocks. One scope never implies the other. */
export type ApiGroupSharingScope = 'earlier_history' | 'earlier_summary'

export type ApiGroupAgentCandidatesResponse = Readonly<{
  candidates: readonly Readonly<{ agentId: string; name: string; workspaceId: string }>[]
  /** Always false: a listing never enlists. Saving the group re-proves source authority. */
  grantsEnlistment: false
  /** `unavailable` means the read was refused or failed, never "no candidates". */
  status: 'available' | 'unavailable'
}>

/**
 * One refusal in a `400 group_grant_rejected` answer: the group-creation reason, and the participant it is
 * about when it is about one (a group-wide reason carries none). Values are read as received; the reader
 * decides which reasons it recognizes.
 */
export type ApiGroupGrantRejection = Readonly<{
  participant?: ConversationParticipantRef
  reason: string
}>
