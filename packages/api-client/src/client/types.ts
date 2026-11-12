import type {
  AccountSummary,
  AgentSummary,
  ArtifactLocation,
  ArtifactSummary,
  ChannelReadStateSummary,
  ChannelSummary,
  ConversationParticipantRef,
  ContentRefSummary,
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
export type ApiReadStateResponse = Readonly<{ readState: readonly ChannelReadStateSummary[] }>
/** Counts-only unread status for every workspace the caller belongs to. */
export type ApiAccountSummaryResponse = AccountSummary

export type ApiChannelResponse = Readonly<{ channel: ChannelSummary }>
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
  ApiLeadTurnMachineQueue,
  ApiLeadTurnResponse,
  ApiChannelLeadTurnResponse,
  ApiChannelLeadTurnsResponse,
  ApiLeadTurnProgress,
  ApiLeadTurnProgressResponse,
  LeadTurnRuntimeState,
  LeadTurnReasonCode,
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
  groupAddressRequest?: Readonly<{ schemaVersion: 'group-address/v1'; agentIds: readonly string[] }>
  /** Structured handoff target; prose never carries the binding. */
  handoffTarget?: ApiHandoffTargetRequest
  requestedModelSelections?: import('../lead-turns').ApiRequestedRoleModelSelections
  artifactIds?: readonly string[]
  bodyContentRefId?: string
  bodyText?: string
  executionRef?: string
  externalSessionRef?: string
  idempotencyKey: string
  mentions?: readonly ConversationParticipantRef[]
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

export type ApiMarketplaceCatalogResponse = Readonly<{
  catalogId: string
  releaseId: string
  state: 'ready' | 'stale'
  artifacts: Readonly<{
    'catalog.v1.json': string
    'catalog-latest.v1.json': string
    'catalog-summary.v1.json': string
    'categories.v1.json': string
    'compatibility.v1.json': string
    'integrity.json': string
    'sources.lock.json': string
  }>
  installations?: readonly Readonly<{
    pluginId: string
    releaseId: string
    canonicalContentDigest: string
    /** The handle for installation get and uninstall (Control Plane 3.x). */
    installationId?: string
    installationInstanceId?: string
    packageDigest?: string
    state:
      | 'pending-authorization'
      | 'unavailable'
      | 'rejected-by-policy'
      | 'installed'
      | 'superseded'
  }>[]
  /** Present while more installations remain; pass `nextCursor` back as `cursor`. */
  installationsPage?: Readonly<{ nextCursor?: string }>
}>

/** One page of a catalog read's installations (at most 100 each). */
export type ApiMarketplaceCatalogPage = Readonly<{ cursor?: string; limit?: number }>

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

export type ApiMarketplaceInstallPlanInput = Readonly<{
  pluginId: string
  releaseId: string
  instanceId: string
  requestedHarness: string
  workspaceIdentity: Readonly<{ userId: string; workspaceId: string }>
}>

export type ApiMarketplaceInstallPlanResponse = Readonly<{
  planVersion: 2
  pluginId: string
  releaseId: string
  instanceId: string
  strategy: 'native-agent-plugin' | 'component-adapter' | 'unavailable'
  compatibility: 'full' | 'partial' | 'unsupported'
  allowedToActivate: false
  approvalRequired: true
  packageDigest?: string
  [key: string]: unknown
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
 * Workspace catalog (ADR 0013): Skills and agent profiles visible to the
 * workspace through the Control Plane. `owner: 'system'` items are read-only.
 */
export type ApiCatalogLifecycle = 'deprecated' | 'draft' | 'published' | 'revoked' | 'superseded'

export type ApiCatalogVersion = Readonly<{
  versionId: string
  /** Semantic version for a skill; the integer version for a profile. */
  version: string
  revision: number
  lifecycle: ApiCatalogLifecycle
  contentDigest: string
  createdAt: string
  reason?: string
}>

export type ApiCatalogItem = Readonly<{
  id: string
  kind: 'profile' | 'skill'
  displayName: string
  owner: 'system' | 'workspace'
  readOnly: boolean
  createdAt: string
  latestVersion?: ApiCatalogVersion
}>

export type ApiCatalogListResponse = Readonly<{
  /** Whether the caller may publish, deprecate and revoke (owner/admin). */
  canManage: boolean
  items: readonly ApiCatalogItem[]
  nextCursor?: string
}>

export type ApiCatalogLifecycleInput = Readonly<{
  idempotencyKey: string
  reason: string
  /** Both or neither: target one version at a revision instead of every version. */
  versionId?: string
  expectedRevision?: number
}>

export type ApiCatalogLifecycleResponse = Readonly<{
  item: ApiCatalogItem
  changed: readonly ApiCatalogVersion[]
}>

export type ApiSkillPublishInput = Readonly<{
  idempotencyKey: string
  /** Omitted to create a new skill; set to publish a new version of one. */
  skillId?: string
  displayName: string
  manifest: Readonly<Record<string, unknown>>
  content: Readonly<Record<string, unknown>>
}>

export type ApiSkillPublishResponse = Readonly<{
  item: ApiCatalogItem
  version: ApiCatalogVersion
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
}>

export type ApiProviderKeysResponse = Readonly<{
  canManage: boolean
  connections: readonly ApiProviderKey[]
}>

export type ApiProviderKeyResponse = Readonly<{ connection: ApiProviderKey }>

export type ApiProviderKeyCreateInput = Readonly<{
  idempotencyKey: string
  provider: string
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
 * One refusal in a `400 group_grant_rejected` answer: the group-creation reason, and the participant it is
 * about when it is about one (a group-wide reason carries none). Values are read as received; the reader
 * decides which reasons it recognizes.
 */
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

export type ApiGroupGrantRejection = Readonly<{
  participant?: ConversationParticipantRef
  reason: string
}>
