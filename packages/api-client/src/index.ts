import type { createRelayContent } from './relay-content'
import type {
  LeadApprovalAnswerRequest,
  LeadApprovalAnswerResult,
  LeadQuestionAnswerRequest,
  LeadQuestionAnswerResult,
  LeadTurnEventsPage,
  LeadTurnEventsRequest,
} from './relay-lead'
import type { createRelayLeadTurn } from './relay-lead-turn'
import { localAgentResponse, localAgentWorkspace, type LocalAgentPort } from './local-agent'
import type {
  AgentHqModelConnectionsClient,
  ApiModelConnectionsResponse,
  ApiModelDefaultsResponse,
  ApiModelDefaultsSetInput,
  ApiModelSelectionResolveInput,
  ApiModelSelectionResponse,
  ApiModelFundingBinding,
  ApiModelFundingResponse,
  ApiModelConnectionCreateInput,
  ApiModelConnectionRevokeInput,
  ApiModelConnectionResponse,
} from './model-connections.js'

import type {
  AccountSummary,
  AgentSummary,
  ArtifactLocation,
  ArtifactSummary,
  ChannelReadStateSummary,
  ChannelSummary,
  ConversationParticipantRef,
  ContentRefSummary,
  MessageBodyStatus,
  OpenedMessage,
  PrincipalRef,
  ProjectMemberRole,
  ProjectMemberSummary,
  ProjectSourceKind,
  ProjectSummary,
  ProjectVisibility,
  TaskKind,
  TaskSummary,
  WorkspaceInvitationRole,
  WorkspaceInvitationSummary,
  WorkspaceMemberRole,
  WorkspaceMemberSummary,
  WorkspaceSummary,
  WorkspaceUpdate,
  WorkspaceSearchPage,
} from '@adea-ai/types'

import {
  runtimeNodeDeviceOnline,
  type ApiRuntimeNodeConnectionsResponse,
  type ApiRuntimeNodesResponse,
} from './runtime-connections'
export type {
  ApiRuntimeDeviceOnline,
  ApiRuntimeConnection,
  ApiRuntimeNode,
  ApiRuntimeNodeConnectionsResponse,
  ApiRuntimeNodesResponse,
  RuntimeConnectionUnknownField,
} from './runtime-connections'
export {
  runtimeConnectionDiscoveryUnknownDependencies,
  runtimeNodeDeviceOnline,
} from './runtime-connections'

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
} from './addressed-turns'
import type {
  ApiAddressedTurnCancelResponse,
  ApiAddressedTurnInput,
  ApiAddressedTurnPage,
  ApiAddressedTurnResponse,
} from './addressed-turns'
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
} from './lead-turns'
import type {
  ApiLeadTurnChildCancelResponse,
  ApiLeadTurnChildrenQuery,
  ApiLeadTurnChildrenResponse,
  ApiLeadTurnChildTargetResponse,
  ApiHandoffTarget,
  ApiLeadTurnResponse,
  ApiLeadTurnProgressResponse,
  ApiLeadTurnStatus,
  ApiChannelLeadTurnResponse,
  ApiChannelLeadTurnsResponse,
} from './lead-turns'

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
  requestedModelSelections?: import('./lead-turns').ApiRequestedRoleModelSelections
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

function taskCommandHeaders(command: ApiTaskCommand): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'Idempotency-Key': command.idempotencyKey,
    'X-Request-ID': command.requestId,
    ...(command.correlationId ? { 'X-Correlation-ID': command.correlationId } : {}),
    ...(command.expectedVersion !== undefined
      ? { 'If-Match': String(command.expectedVersion) }
      : {}),
  }
}

export type ApiProjectCreateInput = Readonly<{
  iconKey: string
  /** Optional client-generated UUID; replaying the same create is idempotent. */
  id?: string
  name: string
  sourceKind?: ProjectSourceKind
}>

export type ApiProjectUpdateInput = Readonly<{
  /** A theme accent id, or null to inherit the workspace accent. */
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
  connectorRef: string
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
 * The server validates paging bounds and answers 400 outside them
 * (`search`: limit 1-50, offset 0-5000; `messages`: limit 1-100). Clamping here
 * turns a footgun into a well-defined request instead of a guaranteed
 * rejection, and keeps the two sides from drifting apart silently.
 */
/** A recorded status, as the timeline shows it. */
function statusText(status: MessageBodyStatus): string {
  if (status.state === 'completed') return `Child ${status.role} completed.`
  if (status.state === 'failed') return `Child ${status.role} failed.`
  return `Child ${status.role} was cancelled.`
}

function boundedInt(value: number | undefined, min: number, max: number, fallback: number) {
  if (value === undefined) return fallback
  if (!Number.isFinite(value)) return fallback
  return Math.min(Math.max(Math.trunc(value), min), max)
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

export class ApiClientError extends Error {
  readonly status: number
  readonly code?: string
  /** Names why a `409 turn_conflict` was refused; only present on addressed-turn conflicts. */
  readonly reason?: string
  /** Every refused participant of a `group_grant_rejected` answer; absent on other failures. */
  readonly rejections?: readonly ApiGroupGrantRejection[]

  constructor(
    message: string,
    status: number,
    code?: string,
    reason?: string,
    rejections?: readonly ApiGroupGrantRejection[]
  ) {
    super(message)
    this.name = 'ApiClientError'
    this.status = status
    this.code = code
    this.reason = reason
    this.rejections = rejections
  }
}

function groupGrantRejections(value: unknown): readonly ApiGroupGrantRejection[] | undefined {
  if (!Array.isArray(value)) return undefined
  const parsed: ApiGroupGrantRejection[] = []
  for (const entry of value.slice(0, 100)) {
    if (!entry || typeof entry !== 'object' || typeof entry.reason !== 'string') continue
    const participant = entry.participant as Record<string, unknown> | undefined
    if (participant?.kind === 'user' && typeof participant.userId === 'string')
      parsed.push({
        participant: { kind: 'user', userId: participant.userId },
        reason: entry.reason,
      })
    else if (participant?.kind === 'agent' && typeof participant.agentId === 'string')
      parsed.push({
        participant: { agentId: participant.agentId, kind: 'agent' },
        reason: entry.reason,
      })
    else parsed.push({ reason: entry.reason })
  }
  return parsed
}

/**
 * The workspace's machine is not connected to this session: its relay is not approved yet, or no
 * main machine serves the workspace. Lead turns and model connections run only there, and a chat
 * body is written only sealed under the content key the machine shares.
 */
export class MachineNotConnectedError extends Error {
  readonly code = 'MACHINE_NOT_CONNECTED'
  constructor() {
    super('MACHINE_NOT_CONNECTED')
    this.name = 'MachineNotConnectedError'
  }
}

type RelayLeadTurn = ReturnType<typeof createRelayLeadTurn>
type MachineLeadEvents = Readonly<{
  leadTurnEvents(request: LeadTurnEventsRequest): Promise<LeadTurnEventsPage>
  answerQuestion(request: LeadQuestionAnswerRequest): Promise<LeadQuestionAnswerResult>
  answerApproval(request: LeadApprovalAnswerRequest): Promise<LeadApprovalAnswerResult>
}>
type RelayContent = ReturnType<typeof createRelayContent>
type SealedSend = Readonly<{
  messageId: string
  bodySealed: Awaited<ReturnType<RelayContent['seal']>>
}>
const SETTLED_LEAD_STATES = new Set(['completed', 'failed', 'cancelled', 'timed_out'])

/** Whether a turn still has news on its machine: running, or completed but not yet published. */
function machineObserves(turn: ApiLeadTurnStatus) {
  if (turn.state === 'dispatch_pending') return true
  if (!turn.dispatchId) return false
  return (
    !SETTLED_LEAD_STATES.has(turn.state) || (turn.state === 'completed' && !turn.publishedMessageId)
  )
}

/** Unacknowledged sends whose seal a retry reuses; the oldest is forgotten first. */
const MAX_PENDING_SEALS = 256

export class AgentHqApiClient {
  /** Optional hosted Sim configuration. This uses the same identity as workspace REST calls. */
  simConfiguration(
    signal?: AbortSignal
  ): Promise<{ frameOrigin: string | null; allowLoopbackHttp?: boolean }> {
    return this.request('/sim/config', { signal })
  }

  /** Protocol validation belongs to the spatial caller; credentials stay in this transport. */
  requestSimLaunch(input: unknown, signal: AbortSignal): Promise<unknown> {
    return this.request('/sim/launch', {
      method: 'POST',
      signal,
      body: JSON.stringify(input),
      headers: { 'Content-Type': 'application/json' },
    })
  }

  private readonly baseUrl: string
  private readonly client: 'browser' | 'desktop'
  private readonly fetchImpl: typeof fetch
  private readonly getAccessToken?: () => string | undefined
  private readonly getDesktopSession?: () => ApiDesktopSessionCredential | undefined
  private readonly getTemporaryCredential?: () => string | undefined
  private readonly localAgents = new Map<string, LocalAgentPort>()
  private readonly machineModels = new Map<string, AgentHqModelConnectionsClient>()
  private readonly machineLeadTurns = new Map<string, RelayLeadTurn>()
  private readonly machineContent = new Map<string, RelayContent>()
  private readonly machineLeadEvents = new Map<string, MachineLeadEvents>()
  /**
   * The seal of each unacknowledged send, by its idempotency key. A retry after a lost ack sends
   * the same message id and ciphertext, so Adea converges on the first write instead of refusing
   * a fresh nonce under a key it already stored.
   */
  private readonly pendingSeals = new Map<
    string,
    Readonly<{ text: string; sealed: Promise<SealedSend> }>
  >()

  constructor(options: ApiClientOptions = {}) {
    this.baseUrl = options.baseUrl ?? '/api'
    this.client = options.client ?? 'browser'
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis)
    this.getAccessToken = options.getAccessToken
    this.getDesktopSession = options.getDesktopSession
    this.getTemporaryCredential = options.getTemporaryCredential
  }

  async bootstrapWorkspace(): Promise<ApiWorkspaceBootstrapResponse> {
    return this.request<ApiWorkspaceBootstrapResponse>('/workspaces/bootstrap', { method: 'POST' })
  }

  async listWorkspaces(): Promise<readonly WorkspaceSummary[]> {
    return this.request<readonly WorkspaceSummary[]>('/workspaces')
  }

  async reorderWorkspaces(workspaceIds: readonly string[]): Promise<readonly WorkspaceSummary[]> {
    return this.postJson<readonly WorkspaceSummary[]>('/workspaces/reorder', { workspaceIds })
  }

  async createWorkspace(
    input: Readonly<{
      idempotencyKey: string
      name: string
      scene?: 'home' | 'work'
    }>
  ): Promise<ApiWorkspaceCreateResponse> {
    return this.request<ApiWorkspaceCreateResponse>('/workspaces', {
      body: JSON.stringify({ name: input.name, scene: input.scene }),
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': input.idempotencyKey },
      method: 'POST',
    })
  }

  async getWorkspace(workspaceId: string): Promise<ApiWorkspaceResponse> {
    return this.request<ApiWorkspaceResponse>(`/workspaces/${encodeURIComponent(workspaceId)}`)
  }

  async updateWorkspace(
    workspaceId: string,
    input: WorkspaceUpdate & Readonly<{ expectedVersion: number }>
  ): Promise<ApiWorkspaceUpdateResponse> {
    return this.request<ApiWorkspaceUpdateResponse>(
      `/workspaces/${encodeURIComponent(workspaceId)}`,
      {
        body: JSON.stringify(input),
        headers: { 'Content-Type': 'application/json' },
        method: 'PATCH',
      }
    )
  }

  async reopenWorkspace(workspaceId: string): Promise<ApiWorkspaceReopenResponse> {
    return this.request<ApiWorkspaceReopenResponse>(
      `/workspaces/${encodeURIComponent(workspaceId)}/reopen`,
      { method: 'POST' }
    )
  }

  async listArchivedWorkspaces(): Promise<ApiArchivedWorkspacesResponse> {
    return this.request<ApiArchivedWorkspacesResponse>('/workspaces/archived')
  }

  async archiveWorkspace(
    workspaceId: string,
    input: ApiWorkspaceArchiveInput
  ): Promise<ApiWorkspaceArchiveResponse> {
    return this.request<ApiWorkspaceArchiveResponse>(
      `/workspaces/${encodeURIComponent(workspaceId)}/archive`,
      {
        body: JSON.stringify(input),
        headers: { 'Content-Type': 'application/json' },
        method: 'POST',
      }
    )
  }

  /**
   * Downloads the requester's portable export of one workspace. Refusals surface as
   * `ApiClientError` with `code` `too_large` (over 10,000 records or 8 MiB) or
   * `workspace_unavailable` (no access, whatever the reason).
   */
  async exportWorkspace(workspaceId: string): Promise<ApiPortableExportDownload> {
    const response = await this.send(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/portable-export`
    )
    if (!response.ok) throw await this.failure(response)
    const text = await response.text()
    const named = /filename="([^"]+)"/.exec(response.headers.get('content-disposition') ?? '')
    return {
      bytes: new TextEncoder().encode(text).byteLength,
      fileName: named?.[1] ?? `workspace-${workspaceId}.portable.json`,
      text,
    }
  }

  /**
   * Restores a portable export, given as its file text, as a workspace the caller owns.
   * Refusals surface as `ApiClientError` with `code` `invalid_document`, `digest_mismatch`,
   * `unresolved_users`, `importer_unavailable`, `target_exists`, `too_large` or
   * `verification_failed`.
   */
  async importWorkspace(bundleText: string): Promise<ApiPortableImportResult> {
    return this.request<ApiPortableImportResult>('/v1/portable-imports', {
      body: bundleText,
      headers: { 'Content-Type': 'application/json' },
      method: 'POST',
    })
  }

  async prepareWorkspaceDeletion(
    workspaceId: string,
    confirmation: Readonly<{ confirmationName: string; expectedVersion: number }>
  ): Promise<Readonly<{ workspaceId: string; cleanupPending: true }>> {
    return this.postJson(`/workspaces/${encodeURIComponent(workspaceId)}/delete`, {
      ...confirmation,
      phase: 'prepare',
    })
  }

  async deleteWorkspace(
    workspaceId: string,
    confirmation: Readonly<{ confirmationName: string; expectedVersion: number }>
  ): Promise<ApiWorkspaceDeleteResponse> {
    return this.postJson<ApiWorkspaceDeleteResponse>(
      `/workspaces/${encodeURIComponent(workspaceId)}/delete`,
      confirmation
    )
  }

  async getMarketplaceCatalog(
    workspaceId: string,
    page: ApiMarketplaceCatalogPage = {}
  ): Promise<ApiMarketplaceCatalogResponse> {
    // Streaming proxies forward the Control Plane envelope verbatim, so the
    // payload can arrive wrapped in `data` instead of unwrapped.
    const parsed: unknown = await this.request<unknown>('/marketplace/catalog', {
      body: JSON.stringify({ ...page, workspaceId }),
      headers: { 'Content-Type': 'application/json' },
      method: 'POST',
    })
    if (
      parsed !== null &&
      typeof parsed === 'object' &&
      'data' in parsed &&
      parsed.data !== undefined
    ) {
      return parsed.data as ApiMarketplaceCatalogResponse
    }
    return parsed as ApiMarketplaceCatalogResponse
  }

  async requestMarketplaceInstallPlan(
    workspaceId: string,
    input: ApiMarketplaceInstallPlanInput
  ): Promise<ApiMarketplaceInstallPlanResponse> {
    return this.request<ApiMarketplaceInstallPlanResponse>('/marketplace/install-plan', {
      body: JSON.stringify(input),
      headers: { 'Content-Type': 'application/json' },
      method: 'POST',
    })
  }

  async requestMarketplaceInstall(
    workspaceId: string,
    input: ApiMarketplaceInstallInput
  ): Promise<ApiMarketplaceInstallResponse> {
    return this.request<ApiMarketplaceInstallResponse>('/marketplace/install', {
      body: JSON.stringify(input),
      headers: { 'Content-Type': 'application/json' },
      method: 'POST',
    })
  }

  async getMarketplaceInstallation(
    workspaceId: string,
    installationId: string
  ): Promise<ApiMarketplaceInstallationResponse> {
    return this.request<ApiMarketplaceInstallationResponse>('/marketplace/installations/get', {
      body: JSON.stringify({ installationId, workspaceId }),
      headers: { 'Content-Type': 'application/json' },
      method: 'POST',
    })
  }

  async uninstallMarketplaceInstallation(
    workspaceId: string,
    installationId: string
  ): Promise<ApiMarketplaceUninstallResponse> {
    return this.request<ApiMarketplaceUninstallResponse>('/marketplace/installations/uninstall', {
      body: JSON.stringify({ installationId, workspaceId }),
      headers: { 'Content-Type': 'application/json' },
      method: 'POST',
    })
  }

  async claimTemporaryWorkspace(temporaryCredential: string): Promise<ApiWorkspaceClaimResponse> {
    return this.request<ApiWorkspaceClaimResponse>('/workspaces/claim', {
      headers: { 'X-Adea-Temporary-Session': temporaryCredential },
      method: 'POST',
    })
  }

  async listWorkspaceMembers(workspaceId: string): Promise<ApiWorkspaceMembersResponse> {
    return this.request<ApiWorkspaceMembersResponse>(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/members`
    )
  }

  async listWorkspaceInvitations(workspaceId: string): Promise<ApiWorkspaceInvitationsResponse> {
    return this.request<ApiWorkspaceInvitationsResponse>(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/invitations`
    )
  }

  async createWorkspaceInvitation(
    workspaceId: string,
    input: ApiWorkspaceInvitationCreateInput
  ): Promise<ApiWorkspaceInvitationCreateResponse> {
    return this.request<ApiWorkspaceInvitationCreateResponse>(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/invitations`,
      {
        body: JSON.stringify(input),
        headers: { 'Content-Type': 'application/json' },
        method: 'POST',
      }
    )
  }

  async revokeWorkspaceInvitation(
    workspaceId: string,
    invitationId: string
  ): Promise<ApiWorkspaceInvitationResponse> {
    return this.request<ApiWorkspaceInvitationResponse>(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/invitations/${encodeURIComponent(invitationId)}/revoke`,
      { method: 'POST' }
    )
  }

  /** Display/proof projection of the workspace's registered execution hosts. */
  async listRuntimeNodes(
    workspaceId: string,
    signal?: AbortSignal
  ): Promise<ApiRuntimeNodesResponse> {
    const result = await this.request<ApiRuntimeNodesResponse>(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/runtime-nodes`,
      { signal }
    )
    // Public keys and trust metadata from the identity API do not enter the inventory cache.
    return {
      nodes: result.nodes.map(
        ({
          id,
          controlPlaneRuntimeNodeRefId,
          kind,
          displayName,
          health,
          pairingState,
          lastProofAt,
          lastSeenAt,
          platform,
          softwareVersion,
        }) => ({
          id,
          controlPlaneRuntimeNodeRefId,
          kind,
          deviceOnline: runtimeNodeDeviceOnline(),
          displayName,
          health,
          pairingState,
          lastProofAt,
          lastSeenAt,
          platform,
          softwareVersion,
        })
      ),
    }
  }

  /**
   * Renames one registered execution host for this workspace. The name is a product
   * label: the host keeps its own identity and keys. The host list is re-read after a
   * rename, so this call carries no projection of its own.
   */
  async renameRuntimeNode(
    workspaceId: string,
    runtimeNodeId: string,
    displayName: string
  ): Promise<void> {
    await this.request<unknown>(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/runtime-nodes/${encodeURIComponent(runtimeNodeId)}/rename`,
      { method: 'POST', body: JSON.stringify({ displayName }) }
    )
  }

  /** Normalized discovery for exactly one registered execution host (M11 #37). */
  async listRuntimeNodeConnections(
    workspaceId: string,
    runtimeNodeId: string,
    cursor?: string,
    signal?: AbortSignal
  ): Promise<ApiRuntimeNodeConnectionsResponse> {
    const query = cursor ? `?${new URLSearchParams({ cursor })}` : ''
    return this.request(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/runtime-nodes/${encodeURIComponent(runtimeNodeId)}/connections${query}`,
      { signal }
    )
  }

  /** Workspace Skills in the Control Plane catalog (ADR 0013). */
  async listWorkspaceSkills(workspaceId: string, cursor?: string): Promise<ApiCatalogListResponse> {
    return this.request(controlPlanePath(workspaceId, 'skills', cursor))
  }

  async listWorkspaceAgentProfiles(
    workspaceId: string,
    cursor?: string
  ): Promise<ApiCatalogListResponse> {
    return this.request(controlPlanePath(workspaceId, 'skills/profiles', cursor))
  }

  async publishWorkspaceSkill(
    workspaceId: string,
    input: ApiSkillPublishInput
  ): Promise<ApiSkillPublishResponse> {
    return this.postJson(controlPlanePath(workspaceId, 'skills'), input)
  }

  /** Deprecate or revoke a workspace-owned skill or agent profile. */
  async changeWorkspaceCatalogLifecycle(
    workspaceId: string,
    target: Readonly<{ kind: 'profile' | 'skill'; id: string; action: 'deprecate' | 'revoke' }>,
    input: ApiCatalogLifecycleInput
  ): Promise<ApiCatalogLifecycleResponse> {
    const collection = target.kind === 'profile' ? 'skills/profiles' : 'skills'
    return this.postJson(
      controlPlanePath(
        workspaceId,
        `${collection}/${encodeURIComponent(target.id)}/${target.action}`
      ),
      input
    )
  }

  /**
   * Serves a workspace's conversations from the user's own machine: its channels, messages, read
   * state and lead turns are read and written there, with no account and no network, and the
   * request goes to Adea only for what the machine does not own. Null serves the workspace from
   * Adea again.
   */
  useLocalAgent(workspaceId: string, port: LocalAgentPort | null) {
    if (port) this.localAgents.set(workspaceId, port)
    else this.localAgents.delete(workspaceId)
  }

  /** Whether a workspace's conversations are served by this machine. */
  hasLocalAgent(workspaceId: string): boolean {
    return this.localAgents.has(workspaceId)
  }

  /** The port to a workspace's own machine, for the drivers that live beside the routes. */
  localAgentPort(workspaceId: string): LocalAgentPort | undefined {
    return this.localAgents.get(workspaceId)
  }

  /**
   * Routes a workspace's model metadata to its machine over the device relay, once this session's
   * relay is approved; null leaves the session without them.
   */
  useMachineModelConnections(workspaceId: string, models: AgentHqModelConnectionsClient | null) {
    if (models) this.machineModels.set(workspaceId, models)
    else this.machineModels.delete(workspaceId)
  }

  /**
   * Drives a workspace's lead turns on its machine over the device relay, once this session's
   * relay is approved; null leaves the session unable to drive them.
   */
  useMachineLeadTurns(workspaceId: string, turns: RelayLeadTurn | null) {
    if (turns) this.machineLeadTurns.set(workspaceId, turns)
    else this.machineLeadTurns.delete(workspaceId)
  }

  /**
   * Seals a workspace's Octy prompts for its machine and opens its sealed messages here, once this
   * session's relay is approved; null leaves sealed messages unopened.
   */
  useMachineContent(workspaceId: string, content: RelayContent | null) {
    if (content) this.machineContent.set(workspaceId, content)
    else this.machineContent.delete(workspaceId)
  }

  /**
   * Reads a workspace's lead-turn runtime events from its machine over the device relay, and
   * answers the questions its turns ask there, once this session's relay is approved; null leaves
   * the session without them.
   */
  useMachineLeadEvents(workspaceId: string, lead: MachineLeadEvents | null) {
    if (lead) this.machineLeadEvents.set(workspaceId, lead)
    else this.machineLeadEvents.delete(workspaceId)
  }

  /**
   * One lead turn's runtime events, read from the workspace's machine after a seq; undefined while
   * this session has no approved machine for the workspace.
   */
  leadTurnEvents(
    workspaceId: string,
    turn: Readonly<{ dispatchId: string; messageId: string }>
  ):
    | Readonly<{ events(afterSeq: number, waitMs: number): Promise<LeadTurnEventsPage> }>
    | undefined {
    const lead = this.machineLeadEvents.get(workspaceId)
    if (!lead) return undefined
    return {
      events: (afterSeq, waitMs) => lead.leadTurnEvents({ ...turn, afterSeq, waitMs }),
    }
  }

  /**
   * Answers a question a lead turn asked, on the workspace's machine; the answers are sealed here
   * and never cross Adea readable. Rejects with `MachineNotConnectedError` while this session has
   * no approved machine for the workspace. Retrying an unsettled answer repeats the same command.
   */
  answerLeadQuestion(
    workspaceId: string,
    request: Omit<LeadQuestionAnswerRequest, 'issuedAt'>
  ): Promise<LeadQuestionAnswerResult> {
    const lead = this.machineLeadEvents.get(workspaceId)
    if (!lead) return Promise.reject(new MachineNotConnectedError())
    return lead.answerQuestion(request)
  }

  /**
   * Approves or denies the governed effect a lead turn waits on, on the workspace's machine. Only
   * the workspace owner's approved session decides; the machine verifies that itself and refuses
   * otherwise, so a refusal leaves the effect unapproved. Rejects with `MachineNotConnectedError`
   * while this session has no approved machine for the workspace.
   */
  answerLeadApproval(
    workspaceId: string,
    request: LeadApprovalAnswerRequest
  ): Promise<LeadApprovalAnswerResult> {
    const lead = this.machineLeadEvents.get(workspaceId)
    if (!lead) return Promise.reject(new MachineNotConnectedError())
    return lead.answerApproval(request)
  }

  /**
   * A message as it is displayed: a recorded status in words, and a sealed body opened when this
   * session holds its key. Text the server sends alongside is never shown: a body is only what
   * this device opened.
   */
  private async opened(workspaceId: string, served: OpenedMessage): Promise<OpenedMessage> {
    const { bodyText: _served, ...message } = served
    if (message.bodyStatus) return { ...message, bodyText: statusText(message.bodyStatus) }
    const content = this.machineContent.get(workspaceId)
    if (!message.bodySealed || !content) return message
    try {
      return { ...message, bodyText: await content.open(message.bodySealed) }
    } catch {
      return message
    }
  }

  private async openedResponse(
    workspaceId: string,
    response: ApiMessageResponse
  ): Promise<ApiMessageResponse> {
    return { ...response, message: await this.opened(workspaceId, response.message) }
  }

  /** The machine driver for a workspace's lead turns; only an approved session has one. */
  private leadTurns(workspaceId: string): RelayLeadTurn {
    const turns = this.machineLeadTurns.get(workspaceId)
    if (!turns) throw new MachineNotConnectedError()
    return turns
  }

  /** The machine driver for a turn, with Adea's record of it. */
  private async machineLeadTurn(workspaceId: string, intentId: string) {
    const turns = this.leadTurns(workspaceId)
    const { leadTurn } = await this.recordedLeadTurn(workspaceId, intentId)
    return { turns, leadTurn }
  }

  private recordedLeadTurn(workspaceId: string, intentId: string): Promise<ApiLeadTurnResponse> {
    return this.request(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/lead-turns/${encodeURIComponent(intentId)}`
    )
  }

  /** Model connections live on the workspace's machine, beside its provider keys. */
  private models(workspaceId: string): AgentHqModelConnectionsClient {
    const models = this.machineModels.get(workspaceId)
    if (!models) throw new MachineNotConnectedError()
    return models
  }

  /** Model metadata remains separate from connector credentials and execution admission. */
  async createModelConnection(
    workspaceId: string,
    input: ApiModelConnectionCreateInput
  ): Promise<ApiModelConnectionResponse> {
    return this.models(workspaceId).createModelConnection(workspaceId, input)
  }

  async revokeModelConnection(
    workspaceId: string,
    input: ApiModelConnectionRevokeInput
  ): Promise<ApiModelConnectionResponse> {
    return this.models(workspaceId).revokeModelConnection(workspaceId, input)
  }

  async listModelConnections(workspaceId: string): Promise<ApiModelConnectionsResponse> {
    return this.models(workspaceId).listModelConnections(workspaceId)
  }

  async getWorkspaceModelDefaults(workspaceId: string): Promise<ApiModelDefaultsResponse> {
    return this.models(workspaceId).getWorkspaceModelDefaults(workspaceId)
  }

  async setWorkspaceModelDefaults(
    workspaceId: string,
    input: ApiModelDefaultsSetInput
  ): Promise<ApiModelDefaultsResponse> {
    return this.models(workspaceId).setWorkspaceModelDefaults(workspaceId, input)
  }

  async resolveWorkspaceModelSelection(
    workspaceId: string,
    input: ApiModelSelectionResolveInput
  ): Promise<ApiModelSelectionResponse> {
    return this.models(workspaceId).resolveWorkspaceModelSelection(workspaceId, input)
  }

  async getModelSelectionFunding(
    workspaceId: string,
    input: ApiModelFundingBinding
  ): Promise<ApiModelFundingResponse> {
    return this.models(workspaceId).getModelSelectionFunding(workspaceId, input)
  }

  /** Provider key metadata from the workspace's machine; never secret material. */
  async listProviderKeys(workspaceId: string): Promise<ApiProviderKeysResponse> {
    return this.request(controlPlanePath(workspaceId, 'provider-keys'))
  }

  /** The secret travels in the body only, once; the response never carries it. */
  async createProviderKey(
    workspaceId: string,
    input: ApiProviderKeyCreateInput
  ): Promise<ApiProviderKeyResponse> {
    return this.postJson(controlPlanePath(workspaceId, 'provider-keys'), input)
  }

  /** The new secret travels in the body only, once; the response never carries it. */
  async rotateProviderKey(
    workspaceId: string,
    credentialId: string,
    input: ApiProviderKeyRotateInput
  ): Promise<ApiProviderKeyResponse> {
    return this.postJson(
      controlPlanePath(workspaceId, `provider-keys/${encodeURIComponent(credentialId)}/rotate`),
      input
    )
  }

  async revokeProviderKey(
    workspaceId: string,
    credentialId: string,
    input: Readonly<{ idempotencyKey: string }>
  ): Promise<ApiProviderKeyResponse> {
    return this.postJson(
      controlPlanePath(workspaceId, `provider-keys/${encodeURIComponent(credentialId)}/revoke`),
      input
    )
  }

  /**
   * Asks this machine's Control Plane to resolve a launch decision (`decision.resolve`). The
   * desktop shell answers it locally; no other surface serves it. The answer is the raw status and
   * body, never a throw, because a denial (422 and its diagnostic code) is an expected answer the
   * Decision layer client reads itself.
   */
  async resolveDecision(
    workspaceId: string,
    envelope: Readonly<Record<string, unknown>>
  ): Promise<Readonly<{ status: number; body: unknown }>> {
    const response = await this.send(controlPlanePath(workspaceId, 'decisions/resolve'), {
      body: JSON.stringify(envelope),
      headers: { 'Content-Type': 'application/json' },
      method: 'POST',
    })
    return { status: response.status, body: await response.json().catch(() => null) }
  }

  /** Read what an invitation grants without accepting it; the token travels in the body only. */
  async previewWorkspaceInvitation(token: string): Promise<ApiWorkspaceInvitationPreviewResponse> {
    return this.request<ApiWorkspaceInvitationPreviewResponse>('/workspace-invitations/preview', {
      body: JSON.stringify({ token }),
      headers: { 'Content-Type': 'application/json' },
      method: 'POST',
    })
  }

  /** Accept an invitation as the signed-in account; the token travels in the body only. */
  async acceptWorkspaceInvitation(token: string): Promise<ApiWorkspaceInvitationAcceptResponse> {
    return this.request<ApiWorkspaceInvitationAcceptResponse>('/workspace-invitations/accept', {
      body: JSON.stringify({ token }),
      headers: { 'Content-Type': 'application/json' },
      method: 'POST',
    })
  }

  async setProjectVisibility(
    workspaceId: string,
    projectId: string,
    visibility: ProjectVisibility
  ): Promise<ApiProjectResponse> {
    return this.request<ApiProjectResponse>(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/projects/${encodeURIComponent(projectId)}/visibility`,
      {
        body: JSON.stringify({ visibility }),
        headers: { 'Content-Type': 'application/json' },
        method: 'PATCH',
      }
    )
  }

  async listProjectMembers(
    workspaceId: string,
    projectId: string
  ): Promise<ApiProjectMembersResponse> {
    return this.request<ApiProjectMembersResponse>(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/projects/${encodeURIComponent(projectId)}/members`
    )
  }

  async setProjectMember(
    workspaceId: string,
    projectId: string,
    userId: string,
    role: ProjectMemberRole
  ): Promise<ApiProjectMemberResponse> {
    return this.request<ApiProjectMemberResponse>(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/projects/${encodeURIComponent(projectId)}/members/${encodeURIComponent(userId)}`,
      {
        body: JSON.stringify({ role }),
        headers: { 'Content-Type': 'application/json' },
        method: 'PUT',
      }
    )
  }

  async removeProjectMember(
    workspaceId: string,
    projectId: string,
    userId: string
  ): Promise<ApiProjectMemberRemoveResponse> {
    return this.request<ApiProjectMemberRemoveResponse>(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/projects/${encodeURIComponent(projectId)}/members/${encodeURIComponent(userId)}`,
      { method: 'DELETE' }
    )
  }

  async listProjects(workspaceId: string): Promise<readonly ProjectSummary[]> {
    return this.request<readonly ProjectSummary[]>(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/projects`
    )
  }

  /**
   * The archived projects this caller may read, for the explicit restore flow. The server lists
   * archived rows beside active ones on request; only the archived ones are returned here.
   */
  async listArchivedProjects(workspaceId: string): Promise<readonly ProjectSummary[]> {
    const projects = await this.request<readonly ProjectSummary[]>(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/projects?includeArchived=true`
    )
    return projects.filter((project) => project.lifecycleState === 'archived')
  }

  async getProject(workspaceId: string, projectId: string): Promise<ApiProjectResponse> {
    return this.request<ApiProjectResponse>(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/projects/${encodeURIComponent(projectId)}`
    )
  }

  async createProject(
    workspaceId: string,
    input: ApiProjectCreateInput
  ): Promise<ApiProjectResponse> {
    return this.request<ApiProjectResponse>(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/projects`,
      {
        body: JSON.stringify(input),
        headers: { 'Content-Type': 'application/json' },
        method: 'POST',
      }
    )
  }

  async updateProject(
    workspaceId: string,
    projectId: string,
    input: ApiProjectUpdateInput
  ): Promise<ApiProjectResponse> {
    return this.request<ApiProjectResponse>(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/projects/${encodeURIComponent(projectId)}`,
      {
        body: JSON.stringify(input),
        headers: { 'Content-Type': 'application/json' },
        method: 'PATCH',
      }
    )
  }

  async archiveProject(workspaceId: string, projectId: string): Promise<ApiProjectArchiveResponse> {
    return this.request<ApiProjectArchiveResponse>(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/projects/${encodeURIComponent(projectId)}`,
      { method: 'DELETE' }
    )
  }

  /** Explicitly promote an archived project back to active at the observed revision. */
  async restoreProject(
    workspaceId: string,
    projectId: string,
    input: ApiProjectRestoreInput
  ): Promise<ApiProjectResponse> {
    return this.postJson<ApiProjectResponse>(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/projects/${encodeURIComponent(projectId)}/restore`,
      input
    )
  }

  /** Soft-delete a project: it leaves every listing and its id cannot be reused. */
  async deleteProject(workspaceId: string, projectId: string): Promise<ApiProjectDeleteResponse> {
    return this.request<ApiProjectDeleteResponse>(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/projects/${encodeURIComponent(projectId)}/delete`,
      { method: 'POST' }
    )
  }

  async reorderProjects(
    workspaceId: string,
    projectIds: readonly string[]
  ): Promise<readonly ProjectSummary[]> {
    return this.request<readonly ProjectSummary[]>(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/projects/reorder`,
      {
        body: JSON.stringify({ projectIds }),
        headers: { 'Content-Type': 'application/json' },
        method: 'POST',
      }
    )
  }

  async listAgents(workspaceId: string): Promise<readonly AgentSummary[]> {
    return this.request(`/v1/workspaces/${encodeURIComponent(workspaceId)}/agents`)
  }

  async getWorkspaceLead(workspaceId: string): Promise<ApiWorkspaceLeadResponse> {
    return this.request(`/v1/workspaces/${encodeURIComponent(workspaceId)}/agents/lead`)
  }

  async ensureWorkspaceLead(workspaceId: string): Promise<ApiWorkspaceLeadResponse> {
    return this.request(`/v1/workspaces/${encodeURIComponent(workspaceId)}/agents/lead`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
  }

  async getAgent(workspaceId: string, agentId: string): Promise<ApiAgentResponse> {
    return this.request(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/agents/${encodeURIComponent(agentId)}`
    )
  }

  async createAgent(workspaceId: string, input: ApiAgentCreateInput): Promise<ApiAgentResponse> {
    return this.request(`/v1/workspaces/${encodeURIComponent(workspaceId)}/agents`, {
      body: JSON.stringify(input),
      headers: { 'Content-Type': 'application/json' },
      method: 'POST',
    })
  }

  async assignAgentToProject(
    workspaceId: string,
    agentId: string,
    input: ApiAgentProjectInput
  ): Promise<ApiAgentResponse> {
    return this.request(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/agents/${encodeURIComponent(agentId)}/project`,
      {
        body: JSON.stringify({
          expectedRevision: input.expectedRevision,
          projectId: input.projectId,
        }),
        headers: { 'Content-Type': 'application/json' },
        method: 'POST',
      }
    )
  }

  async updateAgentPresentation(
    workspaceId: string,
    agentId: string,
    input: ApiAgentPresentationInput
  ): Promise<ApiAgentResponse> {
    return this.request(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/agents/${encodeURIComponent(agentId)}/presentation`,
      {
        body: JSON.stringify(input),
        headers: { 'Content-Type': 'application/json' },
        method: 'PATCH',
      }
    )
  }

  async changeAgentProfile(
    workspaceId: string,
    agentId: string,
    input: ApiAgentProfileInput
  ): Promise<ApiAgentResponse> {
    return this.request(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/agents/${encodeURIComponent(agentId)}/profile`,
      {
        body: JSON.stringify(input),
        headers: { 'Content-Type': 'application/json' },
        method: 'POST',
      }
    )
  }

  async archiveAgent(workspaceId: string, agentId: string): Promise<Readonly<{ archived: true }>> {
    return this.request(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/agents/${encodeURIComponent(agentId)}`,
      { method: 'DELETE' }
    )
  }

  async listTasks(workspaceId: string): Promise<readonly TaskSummary[]> {
    return this.request(`/v1/workspaces/${encodeURIComponent(workspaceId)}/tasks`)
  }

  async createContentRef(
    workspaceId: string,
    input: ApiContentRefCreateInput
  ): Promise<ApiContentRefResponse> {
    return this.request(`/v1/workspaces/${encodeURIComponent(workspaceId)}/content-refs`, {
      body: JSON.stringify(input),
      headers: { 'Content-Type': 'application/json' },
      method: 'POST',
    })
  }

  async getContentRef(workspaceId: string, contentId: string): Promise<ApiContentRefResponse> {
    return this.request(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/content-refs/${encodeURIComponent(contentId)}`
    )
  }

  async updateContentRef(
    workspaceId: string,
    contentId: string,
    input: ApiContentRefUpdateInput
  ): Promise<ApiContentRefResponse> {
    return this.request(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/content-refs/${encodeURIComponent(contentId)}`,
      {
        body: JSON.stringify(input),
        headers: { 'Content-Type': 'application/json' },
        method: 'PATCH',
      }
    )
  }

  /** Unread channel and mention counts for every workspace the caller belongs to. */
  async accountSummary(): Promise<ApiAccountSummaryResponse> {
    return this.request<ApiAccountSummaryResponse>('/v1/account/summary')
  }

  async getReadState(workspaceId: string): Promise<ApiReadStateResponse> {
    return this.request(`/v1/workspaces/${encodeURIComponent(workspaceId)}/read-state`)
  }

  async markAllRead(workspaceId: string): Promise<ApiReadStateResponse> {
    return this.request(`/v1/workspaces/${encodeURIComponent(workspaceId)}/read-state`, {
      body: JSON.stringify({ action: 'read_all' }),
      headers: { 'Content-Type': 'application/json' },
      method: 'POST',
    })
  }

  async setChannelReadState(
    workspaceId: string,
    channelId: string,
    input: Readonly<{ action: 'read' | 'unread'; lastReadSequence?: number }>
  ): Promise<ApiReadStateResponse> {
    return this.request(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/read-state/channels/${encodeURIComponent(channelId)}`,
      {
        body: JSON.stringify(input),
        headers: { 'Content-Type': 'application/json' },
        method: 'POST',
      }
    )
  }

  async setThreadReadState(
    workspaceId: string,
    channelId: string,
    threadRootMessageId: string,
    input: Readonly<{ action: 'read' | 'unread'; lastReadSequence?: number }>
  ): Promise<ApiReadStateResponse> {
    return this.request(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/read-state/threads/${encodeURIComponent(threadRootMessageId)}`,
      {
        body: JSON.stringify({ ...input, channelId }),
        headers: { 'Content-Type': 'application/json' },
        method: 'POST',
      }
    )
  }

  async searchWorkspace(
    workspaceId: string,
    query: string,
    options: Readonly<{
      limit?: number
      offset?: number
      signal?: AbortSignal
    }> = {}
  ): Promise<WorkspaceSearchPage> {
    const parameters = new URLSearchParams({ q: query })
    // Clamped to the bounds the route accepts, rather than forwarded and 400'd.
    parameters.set('limit', String(boundedInt(options.limit, 1, 50, 30)))
    parameters.set('offset', String(boundedInt(options.offset, 0, 5_000, 0)))
    return this.request(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/search?${parameters.toString()}`,
      options.signal ? { signal: options.signal } : {}
    )
  }

  async getTask(workspaceId: string, taskId: string): Promise<ApiTaskResponse> {
    return this.request(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/tasks/${encodeURIComponent(taskId)}`
    )
  }

  async createTask(
    workspaceId: string,
    input: ApiTaskCreateInput,
    command: ApiTaskCommand
  ): Promise<ApiTaskResponse> {
    return this.taskCommand(workspaceId, undefined, undefined, input, command)
  }

  async updateTask(
    workspaceId: string,
    taskId: string,
    input: ApiTaskUpdateInput,
    command: ApiTaskCommand
  ): Promise<ApiTaskResponse> {
    return this.taskCommand(workspaceId, taskId, undefined, input, command, 'PATCH')
  }

  async assignTask(
    workspaceId: string,
    taskId: string,
    agentId: string | null,
    command: ApiTaskCommand
  ): Promise<ApiTaskResponse> {
    return this.taskCommand(workspaceId, taskId, 'assign', { agentId }, command)
  }

  async moveTaskToProject(
    workspaceId: string,
    taskId: string,
    projectId: string | null,
    command: ApiTaskCommand
  ): Promise<ApiTaskResponse> {
    return this.taskCommand(workspaceId, taskId, 'project', { projectId }, command)
  }

  async queueTask(workspaceId: string, taskId: string, command: ApiTaskCommand) {
    return this.taskCommand(workspaceId, taskId, 'queue', {}, command)
  }

  async startTask(workspaceId: string, taskId: string, command: ApiTaskCommand) {
    return this.taskCommand(workspaceId, taskId, 'start', {}, command)
  }

  async reviewTask(workspaceId: string, taskId: string, command: ApiTaskCommand) {
    return this.taskCommand(workspaceId, taskId, 'review', {}, command)
  }

  async completeTask(workspaceId: string, taskId: string, command: ApiTaskCommand) {
    return this.taskCommand(workspaceId, taskId, 'complete', {}, command)
  }

  async cancelTask(workspaceId: string, taskId: string, command: ApiTaskCommand) {
    return this.taskCommand(workspaceId, taskId, 'cancel', {}, command)
  }

  async archiveTask(workspaceId: string, taskId: string, command: ApiTaskCommand) {
    return this.taskCommand(workspaceId, taskId, 'archive', {}, command)
  }

  async listArtifacts(workspaceId: string): Promise<readonly ArtifactSummary[]> {
    return this.request(`/v1/workspaces/${encodeURIComponent(workspaceId)}/artifacts`)
  }

  async getArtifact(workspaceId: string, artifactId: string): Promise<ApiArtifactResponse> {
    return this.request(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/artifacts/${encodeURIComponent(artifactId)}`
    )
  }

  async createArtifact(
    workspaceId: string,
    input: ApiArtifactCreateInput
  ): Promise<ApiArtifactResponse> {
    return this.request(`/v1/workspaces/${encodeURIComponent(workspaceId)}/artifacts`, {
      body: JSON.stringify(input),
      headers: { 'Content-Type': 'application/json' },
      method: 'POST',
    })
  }

  async setArtifactAvailability(
    workspaceId: string,
    artifactId: string,
    availability: ArtifactSummary['availability'],
    expectedVersion: number
  ): Promise<ApiArtifactResponse> {
    return this.request(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/artifacts/${encodeURIComponent(artifactId)}`,
      {
        body: JSON.stringify({ availability }),
        headers: { 'Content-Type': 'application/json', 'If-Match': String(expectedVersion) },
        method: 'PATCH',
      }
    )
  }

  async deleteArtifact(
    workspaceId: string,
    artifactId: string,
    expectedVersion: number
  ): Promise<ApiArtifactResponse> {
    return this.request(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/artifacts/${encodeURIComponent(artifactId)}`,
      { headers: { 'If-Match': String(expectedVersion) }, method: 'DELETE' }
    )
  }

  async listChannels(workspaceId: string): Promise<readonly ChannelSummary[]> {
    return this.request(`/v1/workspaces/${encodeURIComponent(workspaceId)}/channels`)
  }

  async getChannel(workspaceId: string, channelId: string): Promise<ApiChannelResponse> {
    return this.request(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(channelId)}`
    )
  }

  async createProjectChannel(
    workspaceId: string,
    input: Readonly<{ idempotencyKey: string; projectId: string; taskId?: string; title: string }>
  ): Promise<ApiChannelResponse> {
    return this.createChannel(workspaceId, { ...input, kind: 'project' })
  }

  async createDirectAgentChannel(
    workspaceId: string,
    agentId: string
  ): Promise<ApiChannelResponse> {
    return this.createChannel(workspaceId, {
      agentId,
      idempotencyKey: `direct-agent:${agentId}`,
      kind: 'direct_agent',
      title: 'Direct conversation',
    })
  }

  async createGroupChannel(
    workspaceId: string,
    input: Readonly<{
      channelId?: string
      idempotencyKey: string
      /** Who else is in the group, by qualified identity. The server issues every grant. */
      selection?: ApiGroupSelection
      title: string
    }>
  ): Promise<ApiChannelResponse> {
    return this.createChannel(workspaceId, { ...input, kind: 'group' })
  }

  async createDirectAgentTopic(
    workspaceId: string,
    input: Readonly<{ agentId: string; idempotencyKey: string; title: string }>
  ): Promise<ApiChannelResponse> {
    return this.createChannel(workspaceId, { ...input, kind: 'direct_agent', mode: 'new_topic' })
  }

  async updateChannel(
    workspaceId: string,
    channelId: string,
    input: Readonly<{
      taskId?: string | null
      title?: string
      visibility?: 'workspace' | 'participants'
    }>,
    expectedVersion: number
  ): Promise<ApiChannelResponse> {
    return this.request(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(channelId)}`,
      {
        body: JSON.stringify(input),
        headers: { 'Content-Type': 'application/json', 'If-Match': String(expectedVersion) },
        method: 'PATCH',
      }
    )
  }

  async setChannelParticipants(
    workspaceId: string,
    channelId: string,
    participants: readonly ConversationParticipantRef[],
    expectedVersion: number
  ): Promise<ApiChannelResponse> {
    return this.request(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(channelId)}/participants`,
      {
        body: JSON.stringify({ participants }),
        headers: { 'Content-Type': 'application/json', 'If-Match': String(expectedVersion) },
        method: 'POST',
      }
    )
  }

  /**
   * Replace a group's whole roster from a selection of qualified identities.
   * The server issues the grants and proves each member's standing; the
   * client never sends a grant, and a group refuses unqualified participants.
   */
  async setGroupSelection(
    workspaceId: string,
    channelId: string,
    selection: ApiGroupSelection,
    expectedVersion: number
  ): Promise<ApiChannelResponse> {
    return this.request(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(channelId)}/participants`,
      {
        body: JSON.stringify({ selection }),
        headers: { 'Content-Type': 'application/json', 'If-Match': String(expectedVersion) },
        method: 'POST',
      }
    )
  }

  /** Read each member's standing in a group: grant state, join point and access end. */
  async getGroupStanding(
    workspaceId: string,
    channelId: string
  ): Promise<ApiGroupStandingResponse> {
    return this.request(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(channelId)}/standing`
    )
  }

  /**
   * Revoke a member's participation, or with `scope` one of their shares. Effective for the next
   * read, turn and publication; jobs they own keep running and late results are held. Requires
   * group-management authority. `revoked: false` means it was already revoked.
   */
  async revokeGroupGrant(
    workspaceId: string,
    channelId: string,
    participant: ConversationParticipantRef,
    scope?: ApiGroupSharingScope
  ): Promise<{ revoked: boolean }> {
    return this.request(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(channelId)}/revocations`,
      {
        body: JSON.stringify(scope ? { participant, scope } : { participant }),
        headers: { 'Content-Type': 'application/json' },
        method: 'POST',
      }
    )
  }

  /**
   * Share earlier history or an earlier summary with one current member. `expiresInMs` is required:
   * a window of 1 ms to one year, or null for no expiry. The server stamps every instant.
   */
  async shareGroupHistory(
    workspaceId: string,
    channelId: string,
    share: Readonly<{
      expiresInMs: number | null
      participant: ConversationParticipantRef
      scope: ApiGroupSharingScope
    }>
  ): Promise<{ shared: true }> {
    return this.request(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(channelId)}/shares`,
      {
        body: JSON.stringify(share),
        headers: { 'Content-Type': 'application/json' },
        method: 'POST',
      }
    )
  }

  /** List the foreign Agents this workspace's groups may consider, from the named source workspaces. */
  async listGroupAgentCandidates(
    workspaceId: string,
    sourceWorkspaceIds: readonly string[]
  ): Promise<ApiGroupAgentCandidatesResponse> {
    const query = new URLSearchParams()
    for (const id of sourceWorkspaceIds) query.append('sourceWorkspaceId', id)
    return this.request(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/group-agent-candidates?${query}`
    )
  }

  async archiveChannel(
    workspaceId: string,
    channelId: string,
    expectedVersion: number
  ): Promise<ApiChannelResponse> {
    return this.request(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(channelId)}`,
      { headers: { 'If-Match': String(expectedVersion) }, method: 'DELETE' }
    )
  }

  async listMessages(
    workspaceId: string,
    channelId: string,
    options: Readonly<{
      afterSequence?: number
      /** The page immediately before this sequence (exclusive), returned ascending. */
      beforeSequence?: number
      limit?: number
      /** The newest page, returned ascending. */
      tail?: boolean
      threadRootMessageId?: string
    }> = {}
  ): Promise<ApiMessagePage> {
    const query = new URLSearchParams()
    if (options.afterSequence !== undefined)
      query.set('afterSequence', String(options.afterSequence))
    if (options.beforeSequence !== undefined)
      query.set('beforeSequence', String(options.beforeSequence))
    if (options.tail) query.set('tail', 'true')
    query.set('limit', String(boundedInt(options.limit, 1, 100, 50)))
    if (options.threadRootMessageId) query.set('threadRootMessageId', options.threadRootMessageId)
    const suffix = query.size ? `?${query}` : ''
    const page = await this.request<ApiMessagePage>(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(channelId)}/messages${suffix}`
    )
    return {
      ...page,
      messages: await Promise.all(
        page.messages.map((message) => this.opened(workspaceId, message))
      ),
    }
  }

  async createMessage(
    workspaceId: string,
    channelId: string,
    input: ApiMessageCreateInput
  ): Promise<ApiMessageResponse> {
    const { idempotencyKey, ...body } = input
    // A body is sealed here, for a message id chosen here, under the workspace content key; Adea
    // stores it unopened and refuses plain text. An Octy prompt reaches the machine sealed.
    let sent: Record<string, unknown> = body
    const sealKey = `${workspaceId}\u0000${channelId}\u0000${idempotencyKey}`
    if (body.bodyText !== undefined) {
      const content = this.machineContent.get(workspaceId)
      if (!content) throw new MachineNotConnectedError()
      const { bodyText, ...rest } = body
      const field = body.leadTurn ? 'prompt' : 'body'
      sent = { ...rest, ...(await this.sealOnce(content, sealKey, field, bodyText)) }
    }
    const response = await this.request<ApiMessageResponse>(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(channelId)}/messages`,
      {
        body: JSON.stringify(sent),
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey },
        method: 'POST',
      }
    )
    this.pendingSeals.delete(sealKey)
    return this.openedResponse(workspaceId, response)
  }

  /** One seal per idempotency key and text until Adea acknowledges the send. */
  private sealOnce(
    content: RelayContent,
    key: string,
    field: 'body' | 'prompt',
    text: string
  ): Promise<SealedSend> {
    const pending = this.pendingSeals.get(key)
    if (pending && pending.text === `${field}:${text}`) return pending.sealed
    const messageId = crypto.randomUUID()
    const sealed = content.seal(messageId, field, text).then((bodySealed) => ({
      messageId,
      bodySealed,
    }))
    // A failed seal is not reused; the next attempt seals again.
    sealed.catch(() => this.pendingSeals.delete(key))
    this.pendingSeals.delete(key)
    this.pendingSeals.set(key, { text: `${field}:${text}`, sealed })
    if (this.pendingSeals.size > MAX_PENDING_SEALS) {
      this.pendingSeals.delete(this.pendingSeals.keys().next().value as string)
    }
    return sealed
  }

  /** The sender's retained explicit group-address request; no execution authority is implied. */
  async getGroupAddressRequest(
    workspaceId: string,
    channelId: string,
    messageId: string
  ): Promise<{
    groupAddressRequest: ApiGroupAddressRequest | null
  }> {
    return this.request(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(channelId)}/turns?requestMessageId=${encodeURIComponent(messageId)}`
    )
  }

  /** Address an Agent from a human message. Safe to repeat: the same request converges on one turn. */
  async addressTurn(
    workspaceId: string,
    channelId: string,
    input: ApiAddressedTurnInput
  ): Promise<ApiAddressedTurnResponse> {
    return this.request(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(channelId)}/turns`,
      {
        body: JSON.stringify(input),
        headers: { 'Content-Type': 'application/json' },
        method: 'POST',
      }
    )
  }

  /** Reconnect and replay read: the channel's turns in committed order. */
  async listAddressedTurns(
    workspaceId: string,
    channelId: string,
    options: Readonly<{ after?: string; limit?: number }> = {}
  ): Promise<ApiAddressedTurnPage> {
    const query = new URLSearchParams()
    if (options.after) query.set('after', options.after)
    if (options.limit !== undefined)
      query.set('limit', String(boundedInt(options.limit, 1, 200, 100)))
    const suffix = query.size ? `?${query}` : ''
    return this.request(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(channelId)}/turns${suffix}`
    )
  }

  async cancelAddressedTurn(
    workspaceId: string,
    channelId: string,
    turnId: string
  ): Promise<ApiAddressedTurnCancelResponse> {
    return this.request(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(channelId)}/turns/${encodeURIComponent(turnId)}/cancel`,
      { body: '{}', headers: { 'Content-Type': 'application/json' }, method: 'POST' }
    )
  }

  async dispatchLeadTurn(workspaceId: string, intentId: string): Promise<ApiLeadTurnResponse> {
    const machine = await this.machineLeadTurn(workspaceId, intentId)
    return machine.turns.start(intentId, machine.leadTurn)
  }

  async prepareLeadTurn(workspaceId: string, intentId: string): Promise<ApiLeadTurnResponse> {
    return this.leadTurns(workspaceId).prepare(intentId)
  }

  async getChannelLeadTurn(
    workspaceId: string,
    channelId: string,
    targetSessionId?: string
  ): Promise<ApiChannelLeadTurnResponse> {
    const query =
      targetSessionId === undefined ? '' : `?targetSessionId=${encodeURIComponent(targetSessionId)}`
    return this.request(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(channelId)}/lead-turn${query}`
    )
  }

  /** A channel's most recent lead turns, newest first: at most `limit`, and 20 by default. */
  async getChannelLeadTurns(
    workspaceId: string,
    channelId: string,
    options: Readonly<{ limit?: number }> = {}
  ): Promise<ApiChannelLeadTurnsResponse> {
    const query = options.limit === undefined ? '' : `?limit=${options.limit}`
    return this.request(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(channelId)}/lead-turns${query}`
    )
  }

  /**
   * Adea's record of the turn; a turn with news on its machine is read there and recorded, and one
   * whose prepare waits for an offline machine says until when (`machineQueue`).
   */
  async getLeadTurnStatus(workspaceId: string, intentId: string): Promise<ApiLeadTurnResponse> {
    const recorded = await this.recordedLeadTurn(workspaceId, intentId)
    const turns = this.machineLeadTurns.get(workspaceId)
    // A prepare queued for an offline machine is collected here, after a reload too.
    return turns && (machineObserves(recorded.leadTurn) || (await turns.queued(intentId)))
      ? turns.status(intentId, recorded.leadTurn)
      : recorded
  }

  async getLeadTurnProgress(
    workspaceId: string,
    intentId: string,
    afterSequence = 0
  ): Promise<ApiLeadTurnProgressResponse> {
    if (!Number.isSafeInteger(afterSequence) || afterSequence < 0)
      throw new Error('Invalid lead progress cursor')
    const machine = await this.machineLeadTurn(workspaceId, intentId)
    return machine.turns.progress(intentId, machine.leadTurn, afterSequence)
  }

  async getLeadTurnChildren(
    workspaceId: string,
    intentId: string,
    page: ApiLeadTurnChildrenQuery = {}
  ): Promise<ApiLeadTurnChildrenResponse> {
    const machine = await this.machineLeadTurn(workspaceId, intentId)
    return machine.turns.children(intentId, machine.leadTurn, page)
  }

  /** Read one selected child's sampled native metadata. This grants no native controls. */
  async getLeadTurnChildTarget(
    workspaceId: string,
    intentId: string,
    delegationId: string
  ): Promise<ApiLeadTurnChildTargetResponse> {
    if (!/^dlg_[0-9A-HJKMNP-TV-Z]{26}$/.test(delegationId))
      throw new Error('Invalid child delegation')
    const machine = await this.machineLeadTurn(workspaceId, intentId)
    return machine.turns.childTarget(intentId, machine.leadTurn, delegationId)
  }

  /** Delivers the turn's finished children from the machine to the canonical Adea timeline. */
  async publishLeadTurnChildren(
    workspaceId: string,
    intentId: string
  ): Promise<Readonly<{ published: number }>> {
    const machine = await this.machineLeadTurn(workspaceId, intentId)
    return machine.turns.publishChildren(intentId, machine.leadTurn)
  }

  /** Cancels one child of the lead turn. The lead and every sibling keep running. */
  async cancelLeadTurnChild(
    workspaceId: string,
    intentId: string,
    delegationId: string
  ): Promise<ApiLeadTurnChildCancelResponse> {
    if (!/^dlg_[0-9A-HJKMNP-TV-Z]{26}$/.test(delegationId))
      throw new Error('Invalid child delegation')
    const machine = await this.machineLeadTurn(workspaceId, intentId)
    return machine.turns.childCancel(intentId, machine.leadTurn, delegationId)
  }

  async cancelLeadTurn(workspaceId: string, intentId: string): Promise<ApiLeadTurnResponse> {
    const machine = await this.machineLeadTurn(workspaceId, intentId)
    return machine.turns.cancel(intentId, machine.leadTurn)
  }

  async getMessage(workspaceId: string, messageId: string): Promise<ApiMessageResponse> {
    return this.openedResponse(
      workspaceId,
      await this.request<ApiMessageResponse>(
        `/v1/workspaces/${encodeURIComponent(workspaceId)}/messages/${encodeURIComponent(messageId)}`
      )
    )
  }

  async editMessage(
    workspaceId: string,
    messageId: string,
    input: Readonly<{ bodyContentRefId?: string | null; bodyText?: string | null }>,
    expectedVersion: number
  ): Promise<ApiMessageResponse> {
    // An edited body is sealed for the message it changes, like a new one.
    let sent: Record<string, unknown> = input
    if (input.bodyText) {
      const content = this.machineContent.get(workspaceId)
      if (!content) throw new MachineNotConnectedError()
      sent = { bodySealed: await content.seal(messageId, 'body', input.bodyText) }
    }
    return this.openedResponse(
      workspaceId,
      await this.request<ApiMessageResponse>(
        `/v1/workspaces/${encodeURIComponent(workspaceId)}/messages/${encodeURIComponent(messageId)}`,
        {
          body: JSON.stringify(sent),
          headers: { 'Content-Type': 'application/json', 'If-Match': String(expectedVersion) },
          method: 'PATCH',
        }
      )
    )
  }

  async deleteMessage(
    workspaceId: string,
    messageId: string,
    expectedVersion: number
  ): Promise<ApiMessageResponse> {
    return this.request(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/messages/${encodeURIComponent(messageId)}`,
      { headers: { 'If-Match': String(expectedVersion) }, method: 'DELETE' }
    )
  }

  private async createChannel(
    workspaceId: string,
    input: Readonly<{
      agentId?: string
      channelId?: string
      idempotencyKey: string
      kind: 'project' | 'direct_agent' | 'group'
      mode?: 'new_topic'
      projectId?: string
      selection?: ApiGroupSelection
      taskId?: string
      title: string
    }>
  ): Promise<ApiChannelResponse> {
    const { idempotencyKey, ...body } = input
    return this.request(`/v1/workspaces/${encodeURIComponent(workspaceId)}/channels`, {
      body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey },
      method: 'POST',
    })
  }

  async setTaskDependencies(
    workspaceId: string,
    taskId: string,
    dependencyIds: readonly string[],
    command: ApiTaskCommand
  ) {
    return this.taskCommand(workspaceId, taskId, 'dependencies', { dependencyIds }, command)
  }

  async setTaskArtifactReferences(
    workspaceId: string,
    taskId: string,
    artifactRefs: readonly string[],
    command: ApiTaskCommand
  ) {
    return this.taskCommand(workspaceId, taskId, 'artifacts', { artifactRefs }, command)
  }

  async setTaskConversationReferences(
    workspaceId: string,
    taskId: string,
    conversation: Readonly<{
      channelId?: string | null
      messageId?: string | null
      threadRootMessageId?: string | null
    }>,
    command: ApiTaskCommand
  ) {
    return this.taskCommand(workspaceId, taskId, 'conversation', conversation, command)
  }

  private async taskCommand(
    workspaceId: string,
    taskId: string | undefined,
    action: string | undefined,
    payload: unknown,
    command: ApiTaskCommand,
    method = 'POST'
  ): Promise<ApiTaskResponse> {
    const path = [
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/tasks`,
      taskId ? encodeURIComponent(taskId) : undefined,
      action,
    ]
      .filter(Boolean)
      .join('/')
    return this.request(path, {
      body: JSON.stringify(payload),
      headers: taskCommandHeaders(command),
      method,
    })
  }

  /** Durable workspace event stream URL for one workspace. */
  workspaceEventStreamUrl(workspaceId: string): string {
    return `${this.baseUrl}/v1/workspaces/${workspaceId}/events`
  }

  /**
   * Auth headers for a streaming request. SSE over `fetch` cannot rely on the
   * client's own request path, so the event stream asks the client for the same
   * identity its REST calls use instead of rebuilding it per application.
   */
  eventStreamHeaders(): Record<string, string> {
    const headers: Record<string, string> = { Accept: 'text/event-stream' }
    if (this.client === 'desktop') headers['X-Adea-Client'] = 'desktop'
    const desktopSession = this.getDesktopSession?.()
    const accessToken = this.getAccessToken?.()
    const temporaryCredential = this.getTemporaryCredential?.()
    if (desktopSession) {
      headers.Authorization = `Desktop ${desktopSession.credential}`
      headers['X-Adea-Desktop-Session'] = desktopSession.sessionId
    } else if (accessToken) headers.Authorization = `Bearer ${accessToken}`
    else if (temporaryCredential) headers.Authorization = `Temporary ${temporaryCredential}`
    return headers
  }

  private postJson<T>(path: string, body: unknown): Promise<T> {
    return this.request<T>(path, {
      body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json' },
      method: 'POST',
    })
  }

  /** The sign-in headers of this client, as every Adea API request carries them. */
  private authHeaders(headers = new Headers()): Headers {
    if (this.client === 'desktop') headers.set('X-Adea-Client', 'desktop')
    const desktopSession = this.getDesktopSession?.()
    const token = this.getAccessToken?.()
    const temporaryCredential = this.getTemporaryCredential?.()
    if (desktopSession) {
      headers.set('Authorization', `Desktop ${desktopSession.credential}`)
      headers.set('X-Adea-Desktop-Session', desktopSession.sessionId)
    } else if (token) headers.set('Authorization', `Bearer ${token}`)
    else if (temporaryCredential) headers.set('Authorization', `Temporary ${temporaryCredential}`)
    return headers
  }

  /**
   * What device sync needs to call Adea's sync route as this signed-in client: its fetch, API
   * base and sign-in headers. The headers go to Adea only, never to the object store.
   */
  syncTransport(): Readonly<{
    fetch: typeof fetch
    baseUrl: string
    authHeaders: () => HeadersInit
  }> {
    return {
      fetch: this.fetchImpl,
      baseUrl: this.baseUrl,
      authHeaders: () => this.authHeaders(),
    }
  }

  /** The machine's answer to a workspace request it owns, or undefined to send it to Adea. */
  private async askLocalAgent(path: string, init: RequestInit): Promise<Response | undefined> {
    if (this.localAgents.size === 0) return undefined
    const workspaceId = localAgentWorkspace(path)
    const port = workspaceId ? this.localAgents.get(workspaceId) : undefined
    if (!port) return undefined
    let body: unknown
    if (typeof init.body === 'string' && init.body.length > 0) {
      try {
        body = JSON.parse(init.body)
      } catch {
        return undefined
      }
    } else if (init.body !== undefined && init.body !== null) {
      return undefined
    }
    const headers: Record<string, string> = {}
    new Headers(init.headers).forEach((value, key) => {
      headers[key] = value
    })
    const answer = await port.request({
      method: (init.method ?? 'GET').toUpperCase(),
      path,
      headers,
      ...(body !== undefined ? { body } : {}),
    })
    return answer.handled ? localAgentResponse(answer) : undefined
  }

  /** Sends one authenticated request and returns the raw response, whatever its status. */
  private async send(path: string, init: RequestInit = {}, accept = 'application/json') {
    const local = await this.askLocalAgent(path, init)
    if (local) return local
    const headers = this.authHeaders(new Headers(init.headers))
    headers.set('Accept', accept)

    const requestUrl = /^https?:\/\//i.test(this.baseUrl)
      ? new URL(path.replace(/^\//, ''), `${this.baseUrl.replace(/\/$/, '')}/`).toString()
      : `${this.baseUrl.replace(/\/$/, '')}/${path.replace(/^\//, '')}`
    return this.fetchImpl(requestUrl, {
      ...init,
      credentials: init.credentials ?? (this.client === 'desktop' ? 'omit' : 'include'),
      headers,
    })
  }

  /**
   * Reads a failure body into an `ApiClientError`. The portable routes name the failure in
   * `error`; every other route names it in `code`.
   */
  private async failure(response: Response): Promise<ApiClientError> {
    let code: string | undefined
    let message: string | undefined
    let reason: string | undefined
    let rejections: readonly ApiGroupGrantRejection[] | undefined
    try {
      const payload = (await response.json()) as {
        code?: string
        error?: string
        message?: string
        reason?: unknown
        rejections?: unknown
      }
      code = payload.code ?? payload.error
      message = payload.message
      reason = typeof payload.reason === 'string' ? payload.reason : undefined
      if (code === 'group_grant_rejected') rejections = groupGrantRejections(payload.rejections)
    } catch {
      // A non-JSON failure body keeps the status text.
    }
    return new ApiClientError(
      message ?? response.statusText,
      response.status,
      code,
      reason,
      rejections
    )
  }

  /**
   * The signed-in transport the device relay modules use: `relayJson` for Adea's relay routes, and
   * `relayEnvelope` to post one opaque sealed envelope and read the machine's raw answer, whose
   * status carries a relay code, and `relayResponse` to read or withdraw a queued command. Neither ever sees a sealed payload's contents.
   */
  relayJson<T>(path: string, init: RequestInit): Promise<T> {
    return this.request<T>(path, init)
  }

  relayEnvelope(path: string, envelope: unknown): Promise<Response> {
    return this.send(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(envelope),
    })
  }

  /** One raw relay route answer, for a queued command the session collects or withdraws. */
  relayResponse(path: string, init: RequestInit): Promise<Response> {
    return this.send(path, init)
  }

  protected async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const response = await this.send(path, init)
    if (!response.ok) throw await this.failure(response)
    return (await response.json()) as T
  }
}

function controlPlanePath(workspaceId: string, path: string, cursor?: string) {
  return `/workspaces/${encodeURIComponent(workspaceId)}/${path}${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`
}

export function createApiClient(options?: ApiClientOptions): AgentHqApiClient {
  return new AgentHqApiClient(options)
}
