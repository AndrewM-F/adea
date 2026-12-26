import type { MessagingConnectionsService } from '../messaging-connections.js'
import type { createRelayContent } from '../relay-content'
import type {
  LeadApprovalAnswerRequest,
  LeadApprovalAnswerResult,
  LeadQuestionAnswerRequest,
  LeadQuestionAnswerResult,
  LeadChildMessageRequest,
  LeadChildMessageResult,
  LeadMessageRequest,
  LeadMessageResult,
  LeadSessionEventsPage,
  LeadSessionEventsRequest,
  LeadTurnEventsPage,
  LeadTurnEventsRequest,
} from '../relay-lead'
import type { createRelayLeadTurn } from '../relay-lead-turn'
import {
  localAgentResponse,
  localAgentWorkspace,
  readLocalRoamPilotSessionPage,
  readLocalRoamPilotSessions,
  type LocalAgentPort,
  type SignedInExternalAgentPort,
} from '../local-agent'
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
} from '../model-connections.js'

import type { RoamConnection, RoamHostAction, RoamHostStatus, RoamOps } from '@adea-ai/types/roam'
import type {
  AgentSummary,
  ArtifactSummary,
  ChannelSummary,
  ConversationParticipantRef,
  MessageBodyStatus,
  OpenedMessage,
  ProjectMemberRole,
  ProjectSummary,
  ProjectVisibility,
  TaskFollowUpCommand,
  TaskSummary,
  SealedMessageBody,
  WorkspaceSummary,
  WorkspaceUpdate,
  WorkspaceSearchPage,
} from '@adea-ai/types'
import { SEALED_TEXT_ACCEPT } from '@adea-ai/types'

import {
  runtimeNodeDeviceOnline,
  runtimeNodeInstall,
  runtimeNodeMachine,
  type ApiRuntimeNode,
  type ApiRuntimeNodeConnectionsResponse,
  type ApiRuntimeNodesResponse,
} from '../runtime-connections'
import { createRoamConnection, roamAnswer, type RoamRequestKind } from '../roam'
import { answeredWithin, answerLimitMs } from './answer-deadline'
import { createBusyBackoff, waitUnlessAborted } from './busy-backoff'
import { ApiClientError, MachineNotConnectedError, groupGrantRejections } from './errors'
import { createSealedNames, groupChannelIdFor } from './sealed-names'
import type {
  ApiAccountProfileResponse,
  ApiAccountProfileUpdateInput,
  ApiAccountSummaryResponse,
  ApiAgentCreateInput,
  ApiAgentMemoryInput,
  ApiAgentMemoryResponse,
  ApiAgentModelProfile,
  ApiAgentModelProfileInput,
  ApiAgentModelProfilesResponse,
  ApiSealedAgentMemoryEntry,
  ApiSealedAgentMemoryResponse,
  ApiAgentProfileDraft,
  ApiAgentProfilePreview,
  ApiAgentProfileSaveInput,
  ApiAgentProfileView,
  ApiAgentMemoryReview,
  ApiExternalAgentConnected,
  ApiExternalAgentDeliveryStatus,
  ApiExternalAgentGroup,
  ApiExternalAgentHistoryEntry,
  ApiHeldExternalAgentReply,
  ApiExternalAgentLink,
  ApiAgentPresentationInput,
  ApiAgentProfileInput,
  ApiAgentProjectInput,
  ApiAgentResponse,
  ApiArchivedWorkspacesResponse,
  ApiArtifactCreateInput,
  ApiArtifactPage,
  ApiArtifactResponse,
  ApiChannelPageResponse,
  ApiChannelResponse,
  ApiClientOptions,
  ApiContentRefCreateInput,
  ApiContentRefResponse,
  ApiContentRefUpdateInput,
  ApiDesktopSessionCredential,
  ApiGroupAddressRequest,
  ApiGroupAgentCandidatesResponse,
  ApiGroupGrantRejection,
  ApiGroupSelection,
  ApiGroupSharingScope,
  ApiGroupStandingResponse,
  ApiMarketplaceInstallInput,
  ApiMarketplaceInstallResponse,
  ApiMarketplaceInstallationResponse,
  ApiMarketplaceUninstallResponse,
  ApiMessageCreateInput,
  ApiMessagePage,
  ApiMessageResponse,
  ApiPortableExportDownload,
  ApiPortableImportResult,
  ApiProjectArchiveResponse,
  ApiProjectCreateInput,
  ApiProjectDeleteResponse,
  ApiProjectMemberRemoveResponse,
  ApiProjectMemberResponse,
  ApiProjectMembersResponse,
  ApiProjectResponse,
  ApiProjectRestoreInput,
  ApiProjectUpdateInput,
  ApiProviderKeyCreateInput,
  ApiProviderKeyResponse,
  ApiProviderKeyRotateInput,
  ApiProviderKeysResponse,
  ApiProviderKeyScope,
  ApiMachineKeysSyncResponse,
  ApiReadStateResponse,
  ApiTaskCommand,
  ApiTaskCreateInput,
  ApiTaskResponse,
  ApiTaskUpdateInput,
  ApiWorkspaceArchiveInput,
  ApiWorkspaceArchiveResponse,
  ApiWorkspaceBootstrapResponse,
  ApiWorkspaceClaimResponse,
  ApiWorkspaceCreateResponse,
  ApiWorkspaceDeleteResponse,
  ApiWorkspaceInvitationAcceptResponse,
  ApiWorkspaceInvitationCreateInput,
  ApiWorkspaceInvitationCreateResponse,
  ApiWorkspaceInvitationPreviewResponse,
  ApiWorkspaceInvitationResponse,
  ApiWorkspaceInvitationsResponse,
  ApiWorkspaceLeadResponse,
  ApiWorkspaceMembersResponse,
  ApiWorkspaceReopenResponse,
  ApiWorkspaceResponse,
  ApiWorkspaceUpdateResponse,
} from './types'
import type {
  ApiAddressedTurnCancelResponse,
  ApiAddressedTurnInput,
  ApiAddressedTurnPage,
  ApiAddressedTurnResponse,
} from '../addressed-turns'
import type {
  ApiLeadTurnChildCancelResponse,
  ApiLeadTurnChildrenQuery,
  ApiLeadTurnChildrenResponse,
  ApiLeadTurnChildTargetResponse,
  ApiLeadTurnResponse,
  ApiLeadTurnProgressResponse,
  ApiLeadTurnStatus,
  ApiChannelLeadTurnResponse,
  ApiChannelLeadTurnsResponse,
  ApiAwaitingLeadTurnsResponse,
  ApiFollowedLeadTurnsResponse,
} from '../lead-turns'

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

/** A recorded status, as the timeline shows it. */
export function messageStatusText(status: MessageBodyStatus): string {
  if (status.state === 'completed') return `Child ${status.role} completed.`
  if (status.state === 'failed') return `Child ${status.role} failed.`
  return `Child ${status.role} was cancelled.`
}

/**
 * The server validates paging bounds and answers 400 outside them
 * (`search`: limit 1-50, offset 0-5000; `messages`: limit 1-100). Clamping here
 * turns a footgun into a well-defined request instead of a guaranteed
 * rejection, and keeps the two sides from drifting apart silently.
 */
function boundedInt(value: number | undefined, min: number, max: number, fallback: number) {
  if (value === undefined) return fallback
  if (!Number.isFinite(value)) return fallback
  return Math.min(Math.max(Math.trunc(value), min), max)
}

type RelayLeadTurn = ReturnType<typeof createRelayLeadTurn>
type MachineLeadEvents = Readonly<{
  leadTurnEvents(request: LeadTurnEventsRequest): Promise<LeadTurnEventsPage>
  sessionEvents(request: LeadSessionEventsRequest): Promise<LeadSessionEventsPage>
  messageChild(request: LeadChildMessageRequest): Promise<LeadChildMessageResult>
  messageLead(request: LeadMessageRequest): Promise<LeadMessageResult>
  answerQuestion(request: LeadQuestionAnswerRequest): Promise<LeadQuestionAnswerResult>
  answerApproval(request: LeadApprovalAnswerRequest): Promise<LeadApprovalAnswerResult>
}>
type RelayContent = ReturnType<typeof createRelayContent>

/** The id a session chooses for a record it seals, which the seal is bound to. */
const newRecordId = () => crypto.randomUUID()
type SealedSend = Readonly<{
  messageId: string
  bodySealed: Awaited<ReturnType<RelayContent['seal']>>
}>
const SETTLED_LEAD_STATES = new Set(['completed', 'failed', 'cancelled', 'timed_out'])

/** Whether a turn still has news on its machine: running, or completed but not yet published. */
function machineObserves(turn: ApiLeadTurnStatus) {
  // A prepared turn starts only while its machine answers, which only the machine can say.
  if (turn.state === 'dispatch_pending' || turn.state === 'prepared') return true
  if (!turn.dispatchId) return false
  return (
    !SETTLED_LEAD_STATES.has(turn.state) ||
    (turn.state === 'completed' && !turn.publishedMessageId && !turn.publicationRefusal)
  )
}

/** Unacknowledged sends whose seal a retry reuses; the oldest is forgotten first. */
const MAX_PENDING_SEALS = 256
/**
 * How long one read of a live turn's record serves the machine reads that follow it: longer than
 * the 30 s between two polls of a window nobody is using, so those need no other read either.
 */
const LEAD_TURN_RECORD_MS = 45_000
/** How many live turns' records are kept; the oldest is forgotten first, and only read again. */
const MAX_LEAD_TURN_RECORDS = 32

/** A read that something a person did waits for (stop, start, answer): never held back. */
const URGENT = { priority: 'high' } as const

const roamPilotUnavailable = () =>
  localAgentResponse({ handled: true, status: 503, body: { code: 'workspace_unavailable' } })
const legacyArchiveUnavailable = () =>
  localAgentResponse({ handled: true, status: 503, body: { code: 'archive_unavailable' } })
const invalidLegacyArchiveRequest = () =>
  localAgentResponse({ handled: true, status: 400, body: { code: 'invalid_request' } })

const ROAM_OFF = { error: { code: 'off' } }

export class AgentHqApiClient {
  /** Optional hosted Sim configuration. This uses the same identity as workspace REST calls. */
  simConfiguration(
    signal?: AbortSignal
  ): Promise<{ frameOrigin: string | null; allowLoopbackHttp?: boolean }> {
    return this.request('/sim/config', { signal })
  }

  /**
   * Protocol validation belongs to the spatial caller; credentials stay in this transport. A 401
   * or 403 is a denial, not an outage: it resolves to the denial the caller can show (sign in, or
   * not available for this account). Anything else that fails still rejects.
   */
  async requestSimLaunch(input: unknown, signal: AbortSignal): Promise<unknown> {
    try {
      return await this.request('/sim/launch', {
        method: 'POST',
        signal,
        body: JSON.stringify(input),
        headers: { 'Content-Type': 'application/json' },
      })
    } catch (error) {
      if (!(error instanceof ApiClientError) || (error.status !== 401 && error.status !== 403))
        throw error
      const signedOut = error.status === 401 || error.reason === 'unauthenticated'
      return { status: 'denied', reason: signedOut ? 'unauthenticated' : 'not_entitled' }
    }
  }

  private readonly baseUrl: string
  private readonly client: 'browser' | 'desktop'
  private readonly fetchImpl: typeof fetch
  private readonly getAccessToken?: () => string | undefined
  private readonly getDesktopSession?: () => ApiDesktopSessionCredential | undefined
  private readonly getTemporaryCredential?: () => string | undefined
  private readonly localAgents = new Map<string, LocalAgentPort>()
  private readonly roamConnections = new Map<string, RoamConnection<RoamOps>>()
  private signedInExternalAgents: SignedInExternalAgentPort | undefined
  private signedInMessaging: Pick<LocalAgentPort, 'request'> | undefined
  private signedInRoam: Pick<LocalAgentPort, 'request'> | undefined
  /** The server answered `relay/machines` as a route it does not have; see `readRelayMachines`. */
  private relayMachinesUnsupported = false
  private readonly localAgentListeners = new Set<(workspaceId: string) => void>()
  private readonly machineModels = new Map<string, AgentHqModelConnectionsClient>()
  private readonly thisMachineModels = new Map<
    string,
    Readonly<{ models: AgentHqModelConnectionsClient }>
  >()
  private readonly machineLeadTurns = new Map<string, RelayLeadTurn>()
  private readonly machineLeadTurnListeners = new Set<(workspaceId: string) => void>()
  /** Adea's record of each turn as last read, by workspace and intent; see `readLeadTurnMachine`. */
  private readonly leadTurnRecords = new Map<
    string,
    Readonly<{ leadTurn: ApiLeadTurnStatus; readAt: number }>
  >()
  private readonly busy = createBusyBackoff()
  private readonly machineContent = new Map<string, RelayContent>()
  private readonly machineLeadEvents = new Map<string, MachineLeadEvents>()
  private readonly names = createSealedNames({
    content: (workspaceId) => this.machineContent.get(workspaceId),
    local: (workspaceId) => this.localAgents.has(workspaceId),
    ready: (workspaceId) => this.sealedNamesReady(workspaceId),
  })
  /**
   * The seal of each unacknowledged send, by its idempotency key. A retry after a lost ack sends
   * the same message id and ciphertext, so Adea converges on the first write instead of refusing
   * a fresh nonce under a key it already stored.
   */
  private readonly pendingSeals = new Map<
    string,
    Readonly<{ text: string; sealed: Promise<SealedSend> }>
  >()
  /** The id of each create that failed without a definite answer, by what it asked for. */
  private readonly unansweredCreates = new Map<string, string>()

  constructor(options: ApiClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? '/api').replace(/\/+$/, '')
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
    return { nodes: projectRuntimeNodes(result.nodes) }
  }

  /**
   * The four reads the machine picker polls, in one request (`relay/machines`, adea#292): the
   * stored keyring, the machines (projected as {@link listRuntimeNodes} projects them), the relay's
   * presence and the Octy host choice, each as its own route answers it, unparsed. Null when the
   * server predates the route (404 or 405); the caller then reads the four routes. `nodes` is null
   * where `runtime-nodes` would refuse this member.
   */
  async readRelayMachines(workspaceId: string): Promise<RelayMachinesRead | null> {
    if (this.relayMachinesUnsupported) return null
    const response = await this.send(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/relay/machines`,
      { method: 'GET' }
    )
    // An older server has no such route and answers with something other than JSON (its 404 page,
    // or the app shell): it is not asked again. A JSON 404 is this server refusing the workspace,
    // which the four routes then refuse the same way.
    if (!response.headers.get('content-type')?.includes('json')) {
      if (response.status === 404 || response.status === 405 || response.ok)
        this.relayMachinesUnsupported = true
      if (this.relayMachinesUnsupported) return null
    }
    if (response.status === 404 || response.status === 405) return null
    if (!response.ok) throw await this.failure(response)
    const body = (await response.json()) as {
      keyring?: unknown
      nodes?: unknown
      presence?: unknown
      octyHost?: unknown
    }
    return {
      keyring: body.keyring ?? null,
      nodes: Array.isArray(body.nodes)
        ? projectRuntimeNodes(body.nodes as ApiRuntimeNodesResponse['nodes'])
        : null,
      presence: body.presence ?? null,
      octyHost: body.octyHost ?? null,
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

  /**
   * Revokes one registered execution host: it is unpaired and can no longer reach the workspace.
   * Its relay key is revoked separately, by a machine that manages the workspace's devices.
   */
  async revokeRuntimeNode(
    workspaceId: string,
    runtimeNodeId: string,
    reason: string
  ): Promise<void> {
    await this.request<unknown>(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/runtime-nodes/${encodeURIComponent(runtimeNodeId)}/revoke`,
      { method: 'POST', body: JSON.stringify({ reason }) }
    )
  }

  /**
   * Forgets one machine path: it leaves the workspace's machine list. A path that is still paired
   * is revoked in the same step; the record stays for audit.
   */
  async forgetRuntimeNode(workspaceId: string, runtimeNodeId: string): Promise<void> {
    await this.request<unknown>(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/runtime-nodes/${encodeURIComponent(runtimeNodeId)}/forget`,
      { method: 'POST', body: JSON.stringify({}) }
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

  /**
   * Serves a workspace's conversations from the user's own machine: its channels, messages, read
   * state and lead turns are read and written there, with no account and no network, and the
   * request goes to Adea only for what the machine does not own. Null serves the workspace from
   * Adea again.
   */
  useLocalAgent(workspaceId: string, port: LocalAgentPort | null) {
    const before = this.localAgents.get(workspaceId)
    if (port) this.localAgents.set(workspaceId, port)
    else this.localAgents.delete(workspaceId)
    if (before === (port ?? undefined)) return
    // The drivers registered for the old route (this machine's port, or the relay) no longer
    // answer for the workspace: a desktop that opened device-local while the cloud was slow and
    // then signed in kept this machine's drivers and never connected the relay, so every model
    // read failed ("Couldn't load models"). Drop them; the listeners connect the workspace again
    // on its new route.
    this.machineModels.delete(workspaceId)
    this.machineLeadTurns.delete(workspaceId)
    this.machineContent.delete(workspaceId)
    this.machineLeadEvents.delete(workspaceId)
    for (const listener of Array.from(this.localAgentListeners)) listener(workspaceId)
  }

  /**
   * Calls `listener` with the workspace id each time a workspace starts or stops being served by
   * this machine (signed out, cloud unreachable, signed in again), so the surfaces that connect a
   * workspace's machine connect it again on its new route. Returns the unsubscribe.
   */
  onLocalAgentChange(listener: (workspaceId: string) => void): () => void {
    this.localAgentListeners.add(listener)
    return () => {
      this.localAgentListeners.delete(listener)
    }
  }

  /**
   * The desktop's links to agents that live with a provider, for signed-in workspaces (the
   * workspace's conversations are Adea's; this machine carries the link). Null drops it.
   */
  useSignedInExternalAgents(port: SignedInExternalAgentPort | null) {
    this.signedInExternalAgents = port ?? undefined
  }

  /**
   * The desktop's Roam for signed-in workspaces, whose conversations are Adea's. The shell decides
   * which of them it serves, and a switch turned off reaches it here. Null drops it.
   */
  useSignedInRoam(port: Pick<LocalAgentPort, 'request'> | null) {
    this.signedInRoam = port ?? undefined
  }

  /**
   * The desktop's own chat-app connections, for signed-in workspaces: the bots' tokens and their
   * connections stay on this computer (adea#493). Null drops it.
   */
  useSignedInMessaging(port: Pick<LocalAgentPort, 'request'> | null) {
    this.signedInMessaging = port ?? undefined
  }

  /** Whether an agent that lives with a provider can be linked from here for this workspace. */
  canLinkExternalAgents(workspaceId: string): boolean {
    return this.hasLocalAgent(workspaceId) || this.signedInExternalAgents !== undefined
  }

  /** The signed-in port, for a workspace this machine does not serve; undefined otherwise. */
  private signedInExternal(workspaceId: string): SignedInExternalAgentPort | undefined {
    return this.hasLocalAgent(workspaceId) ? undefined : this.signedInExternalAgents
  }

  private async externalCall<T>(
    workspaceId: string,
    method: string,
    ...args: unknown[]
  ): Promise<T> {
    const port = this.signedInExternalAgents
    if (!port)
      throw new ApiClientError('external_agents_unavailable', 501, 'local_operation_unavailable')
    const answer = await port.call(method, [workspaceId, ...args])
    if (!answer.ok) throw new ApiClientError(answer.code, answer.status, answer.code)
    return answer.value as T
  }

  /** Whether a workspace's conversations are served by this machine. */
  hasLocalAgent(workspaceId: string): boolean {
    return this.localAgents.has(workspaceId)
  }

  /** Whether a machine driver (the relay's, or this machine's own) drives the workspace's turns. */
  hasMachineLeadTurns(workspaceId: string): boolean {
    return this.machineLeadTurns.has(workspaceId)
  }

  /** The port to a workspace's own machine, for the drivers that live beside the routes. */
  localAgentPort(workspaceId: string): LocalAgentPort | undefined {
    return this.localAgents.get(workspaceId)
  }

  /** One workspace's Roam on this machine. Its calls and watches are answered here or not at all:
   * nothing of them is ever sent to Adea. The code is `off` while no machine serves the workspace. */
  roam(workspaceId: string): RoamConnection<RoamOps> {
    const held = this.roamConnections.get(workspaceId)
    if (held) return held
    const connection = createRoamConnection((kind, body) => this.askRoam(workspaceId, kind, body))
    this.roamConnections.set(workspaceId, connection)
    return connection
  }

  /** This computer's Roam itself: whether it runs, and what Settings asks of it. */
  async roamHost(workspaceId: string, action: RoamHostAction): Promise<RoamHostStatus> {
    return roamAnswer(await this.askRoam(workspaceId, 'host', { action })) as RoamHostStatus
  }

  private async askRoam(workspaceId: string, kind: RoamRequestKind, body: object) {
    const roamPort = () => this.localAgentPort(workspaceId) ?? this.signedInRoam
    const port = roamPort()
    if (!port) return ROAM_OFF
    const answer = await port.request({
      method: 'POST',
      path: `/v1/workspaces/${encodeURIComponent(workspaceId)}/roam/${kind}`,
      body,
    })
    // An answer from the port served before must not count for the workspace's new route.
    if (roamPort() !== port) throw new Error('local_agent_changed')
    return answer.handled ? answer.body : ROAM_OFF
  }

  /** @public Discover the opt-in Roam sessions on the registered local workspace port only. */
  readRoamPilotSessions(workspaceId: string): Promise<Response> {
    return this.readRoamPilot(workspaceId, (port) => readLocalRoamPilotSessions(port, workspaceId))
  }

  /** @public Read a discovered native session page using the SDK-validated query. */
  readRoamPilotSessionPage(
    workspaceId: string,
    session: string,
    query: unknown
  ): Promise<Response> {
    return this.readRoamPilot(workspaceId, (port) =>
      readLocalRoamPilotSessionPage(port, workspaceId, session, query)
    )
  }

  private async readRoamPilot(
    workspaceId: string,
    read: (port: Pick<LocalAgentPort, 'request'>) => Promise<Response>
  ): Promise<Response> {
    const port = this.localAgentPort(workspaceId)
    if (!port) return roamPilotUnavailable()
    let changed = false
    const unsubscribe = this.onLocalAgentChange((id) => {
      if (id === workspaceId) changed = true
    })
    const current = () => !changed && this.localAgentPort(workspaceId) === port
    try {
      // A transition while encoding a query must not even dispatch to the old port.
      const response = await read({
        request: async (request) => (current() ? port.request(request) : { handled: false }),
      })
      return current() ? response : roamPilotUnavailable()
    } catch {
      return roamPilotUnavailable()
    } finally {
      unsubscribe()
    }
  }

  /** @public Explicit historical conversation read through this machine, never the live or hosted API. */
  async readLegacyArchive(workspaceId: string, originalPath: string): Promise<Response> {
    let path: string
    try {
      const base = `/v1/workspaces/${encodeURIComponent(workspaceId)}`
      const pathname = originalPath.split('?')[0]!
      const route = pathname.slice(base.length)
      // Keep the original IDs and query bytes. The archive reader is still the authority for
      // record scope, supported query parameters and snapshot integrity.
      if (
        !pathname.startsWith(base + '/') ||
        !/^\/(?:channels(?:\/[^/]+(?:\/messages)?)?|messages\/[^/]+|read-state)$/.test(route) ||
        /[\\#\t\r\n]/.test(originalPath) ||
        new URL(originalPath, 'https://archive.invalid').pathname !== pathname
      ) {
        return invalidLegacyArchiveRequest()
      }
      path = `${base}/legacy-archive${originalPath.slice(base.length)}`
      if (path.length > 4096) return invalidLegacyArchiveRequest()
    } catch {
      return invalidLegacyArchiveRequest()
    }

    const port = this.localAgentPort(workspaceId)
    if (!port) return legacyArchiveUnavailable()
    let changed = false
    const unsubscribe = this.onLocalAgentChange((id) => {
      if (id === workspaceId) changed = true
    })
    try {
      const answer = await port.request({ method: 'GET', path })
      if (changed || this.localAgentPort(workspaceId) !== port || !answer.handled)
        return legacyArchiveUnavailable()
      if (
        answer.status < 400 &&
        (answer.status !== 200 ||
          typeof answer.body !== 'object' ||
          answer.body === null ||
          !('source' in answer.body) ||
          answer.body.source !== 'legacy_archive' ||
          !('value' in answer.body))
      ) {
        return legacyArchiveUnavailable()
      }
      return localAgentResponse(answer)
    } catch {
      return legacyArchiveUnavailable()
    } finally {
      unsubscribe()
    }
  }

  /** This machine's chat connections: its own workspace's, or the signed-in one's. */
  private messagingPort(workspaceId: string) {
    return this.localAgentPort(workspaceId) ?? this.signedInMessaging
  }

  /** Provider credentials travel through the authenticated local port. */
  messagingConnections(workspaceId: string): MessagingConnectionsService | undefined {
    const port = this.messagingPort(workspaceId)
    if (!port) return undefined
    const request = async <T>(agentId: string, method: string, body?: unknown, id?: string) => {
      if (this.messagingPort(workspaceId) !== port) throw new Error('messaging_unavailable')
      const base = `/v1/workspaces/${encodeURIComponent(workspaceId)}/messaging-connections/${encodeURIComponent(agentId)}`
      const answer = await port.request({
        method,
        path: id ? `${base}/${encodeURIComponent(id)}` : base,
        ...(body === undefined ? {} : { body }),
      })
      if (!answer.handled) throw new Error('messaging_unavailable')
      if (answer.status >= 400) {
        const code = (answer.body as { code?: string } | null)?.code
        throw new Error(code ?? 'messaging_unavailable')
      }
      return answer.body as T
    }
    return {
      list: (agentId) => request(agentId, 'GET'),
      connect: (agentId, token) => request(agentId, 'POST', { provider: 'telegram', token }),
      pair: (agentId, credentials) => request(agentId, 'POST', credentials),
      renew: (agentId, id) => request(agentId, 'POST', undefined, id),
      configure: (agentId, id, read, post) => request(agentId, 'PATCH', { read, post }, id),
      revoke: (agentId, id) => request(agentId, 'DELETE', undefined, id),
    }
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
   * This computer's own model connections for a workspace, read while no machine is connected for
   * it (Settings › Machines › Octy on This computer): the relay's machine, once connected, still
   * wins. Null stops reading them.
   */
  useThisMachineModelConnections(
    workspaceId: string,
    models: AgentHqModelConnectionsClient | null
  ): () => void {
    if (!models) {
      this.thisMachineModels.delete(workspaceId)
      return () => undefined
    }
    // Each registration is its own entry, so its release removes only itself: a page that mounts
    // again registers before the page it replaces is cleaned up, and that cleanup must not take the
    // newer registration with it (Settings › Octy › Refresh models then found no machine).
    const entry = { models }
    this.thisMachineModels.set(workspaceId, entry)
    return () => {
      if (this.thisMachineModels.get(workspaceId) === entry)
        this.thisMachineModels.delete(workspaceId)
    }
  }

  /**
   * Drives a workspace's lead turns on its machine over the device relay, once this session's
   * relay is approved; null leaves the session unable to drive them.
   */
  useMachineLeadTurns(workspaceId: string, turns: RelayLeadTurn | null) {
    if (!turns) {
      this.machineLeadTurns.delete(workspaceId)
      return
    }
    this.machineLeadTurns.set(workspaceId, turns)
    for (const listener of Array.from(this.machineLeadTurnListeners)) listener(workspaceId)
  }

  /** Told when a workspace's machine can take lead turns here (again). Returns the unsubscribe. */
  onMachineLeadTurns(listener: (workspaceId: string) => void): () => void {
    this.machineLeadTurnListeners.add(listener)
    return () => {
      this.machineLeadTurnListeners.delete(listener)
    }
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
   * One child job's own runtime events (its chat), read from the workspace's machine after a seq
   * and sealed under the lead turn's prompt message; undefined while this session has no approved
   * machine for the workspace.
   */
  leadSessionEvents(
    workspaceId: string,
    session: Readonly<{ runtimeSessionId: string; messageId: string }>
  ):
    | Readonly<{ events(afterSeq: number, waitMs: number): Promise<LeadSessionEventsPage> }>
    | undefined {
    const lead = this.machineLeadEvents.get(workspaceId)
    if (!lead) return undefined
    return {
      events: (afterSeq, waitMs) => lead.sessionEvents({ ...session, afterSeq, waitMs }),
    }
  }

  /**
   * Sends a person's reply to one running child job of a lead turn, on the workspace's machine;
   * the text is sealed here. Rejects with `MachineNotConnectedError` while this session has no
   * approved machine for the workspace.
   */
  messageLeadChild(
    workspaceId: string,
    request: LeadChildMessageRequest
  ): Promise<LeadChildMessageResult> {
    const lead = this.machineLeadEvents.get(workspaceId)
    if (!lead) return Promise.reject(new MachineNotConnectedError())
    return lead.messageChild(request)
  }

  /**
   * Steers a person's follow-up into a lead turn's run while it works, on the workspace's machine;
   * the text is sealed here. A run that is not in progress refuses (`PI_SESSION_NOT_RUNNING`) and
   * an older machine without the route refuses too, so the caller sends the message as a new turn.
   * Rejects with `MachineNotConnectedError` while this session has no approved machine.
   */
  messageLeadTurn(workspaceId: string, request: LeadMessageRequest): Promise<LeadMessageResult> {
    const lead = this.machineLeadEvents.get(workspaceId)
    if (!lead) return Promise.reject(new MachineNotConnectedError())
    return lead.messageLead(request)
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
    if (message.bodyStatus) return { ...message, bodyText: messageStatusText(message.bodyStatus) }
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
  private async machineLeadTurn(workspaceId: string, intentId: string, init?: RequestInit) {
    const turns = this.leadTurns(workspaceId)
    const { leadTurn } = await this.recordedLeadTurn(workspaceId, intentId, init)
    return { turns, leadTurn }
  }

  private async recordedLeadTurn(
    workspaceId: string,
    intentId: string,
    init?: RequestInit
  ): Promise<ApiLeadTurnResponse> {
    const answer = await this.request<ApiLeadTurnResponse>(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/lead-turns/${encodeURIComponent(intentId)}`,
      init
    )
    this.keepLeadTurnRecord(`${workspaceId}:${intentId}`, answer.leadTurn)
    return answer
  }

  private keepLeadTurnRecord(key: string, leadTurn: ApiLeadTurnStatus) {
    const records = this.leadTurnRecords
    const readAt = Date.now()
    // Only a live turn is read again and again; an ended one keeps nothing here.
    records.delete(key)
    if (leadTurn.dispatchId && !SETTLED_LEAD_STATES.has(leadTurn.state))
      records.set(key, { leadTurn, readAt })
    // Oldest first: what no longer serves a read goes, and so does any past the limit.
    for (const [old, record] of records) {
      if (records.size <= MAX_LEAD_TURN_RECORDS && readAt - record.readAt < LEAD_TURN_RECORD_MS)
        break
      records.delete(old)
    }
  }

  /**
   * One read of a dispatched turn on its machine. It needs only the turn's dispatch, which never
   * changes once recorded, so a record read moments ago (a live turn's status is, every few
   * seconds) serves it without another read. Adea authorizes the read itself either way: when it
   * carries the sealed call to the machine, and when it records the answer. A failed read drops
   * the record, so the next one starts from Adea's.
   */
  private async readLeadTurnMachine<T>(
    workspaceId: string,
    intentId: string,
    read: (turns: RelayLeadTurn, leadTurn: ApiLeadTurnStatus) => Promise<T>
  ): Promise<T> {
    const key = `${workspaceId}:${intentId}`
    const turns = this.leadTurns(workspaceId)
    const known = this.leadTurnRecords.get(key)
    const recent =
      known && Date.now() - known.readAt < LEAD_TURN_RECORD_MS
        ? known.leadTurn
        : (await this.recordedLeadTurn(workspaceId, intentId)).leadTurn
    try {
      return await read(turns, recent)
    } catch (error) {
      this.leadTurnRecords.delete(key)
      throw error
    }
  }

  /** Model connections live on the workspace's machine, beside its provider keys. */
  private models(workspaceId: string): AgentHqModelConnectionsClient {
    const models =
      this.machineModels.get(workspaceId) ?? this.thisMachineModels.get(workspaceId)?.models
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

  /**
   * Provider key metadata from the workspace's machine; never secret material. The `machine` scope
   * is that machine's own keys, which every workspace on it inherits.
   */
  async listProviderKeys(
    workspaceId: string,
    scope: ApiProviderKeyScope = 'workspace'
  ): Promise<ApiProviderKeysResponse> {
    return this.request(controlPlanePath(workspaceId, providerKeysPath(scope)))
  }

  /**
   * Starts the machine's Pi host, which holds the provider keys. A host that still cannot serve
   * fails `pi_device_unavailable` with its `reason`.
   */
  async startPiHost(workspaceId: string): Promise<Readonly<{ status: string }>> {
    return this.postJson(controlPlanePath(workspaceId, 'provider-keys/host/start'), {})
  }

  /**
   * The workspace machine's Pi host as Settings › Machines › Octy shows it: its status
   * (`PiDeviceStatus`) and whether the person lets it run there.
   */
  async piHostSwitch(
    workspaceId: string
  ): Promise<Readonly<{ status: string; enabled: boolean; spendCapUsd?: string }>> {
    return this.request(controlPlanePath(workspaceId, 'provider-keys/host'))
  }

  /**
   * Sets the workspace's spend cap on this machine's Pi host (Settings › Octy › Who pays), one of
   * the presets in dollars; the host restarts with it. Answers the switch after.
   */
  async setPiHostSpendCap(
    workspaceId: string,
    spendCapUsd: string
  ): Promise<Readonly<{ status: string; enabled: boolean; spendCapUsd?: string }>> {
    return this.postJson(controlPlanePath(workspaceId, 'provider-keys/host'), { spendCapUsd })
  }

  /** Turns the machine's Pi host on or off; answers its status after. */
  async setPiHostEnabled(
    workspaceId: string,
    enabled: boolean
  ): Promise<Readonly<{ status: string; enabled: boolean }>> {
    return this.postJson(controlPlanePath(workspaceId, 'provider-keys/host'), { enabled })
  }

  /** The secret travels in the body only, once; the response never carries it. */
  async createProviderKey(
    workspaceId: string,
    input: ApiProviderKeyCreateInput,
    scope: ApiProviderKeyScope = 'workspace'
  ): Promise<ApiProviderKeyResponse> {
    return this.postJson(controlPlanePath(workspaceId, providerKeysPath(scope)), input)
  }

  /** The new secret travels in the body only, once; the response never carries it. */
  async rotateProviderKey(
    workspaceId: string,
    credentialId: string,
    input: ApiProviderKeyRotateInput,
    scope: ApiProviderKeyScope = 'workspace'
  ): Promise<ApiProviderKeyResponse> {
    return this.postJson(
      controlPlanePath(
        workspaceId,
        `${providerKeysPath(scope)}/${encodeURIComponent(credentialId)}/rotate`
      ),
      input
    )
  }

  async revokeProviderKey(
    workspaceId: string,
    credentialId: string,
    input: Readonly<{ idempotencyKey: string }>,
    scope: ApiProviderKeyScope = 'workspace'
  ): Promise<ApiProviderKeyResponse> {
    return this.postJson(
      controlPlanePath(
        workspaceId,
        `${providerKeysPath(scope)}/${encodeURIComponent(credentialId)}/revoke`
      ),
      input
    )
  }

  /**
   * Copies this machine's keys into the workspace's vault, where the workspace has none of its own
   * for the provider. Needs the workspace's Pi host running.
   */
  async syncMachineProviderKeys(workspaceId: string): Promise<ApiMachineKeysSyncResponse> {
    return this.postJson(controlPlanePath(workspaceId, 'provider-keys/machine/sync'), {})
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

  /**
   * Runs a create under the id given, or one chosen here. When no answer says what became of it, the
   * same one asked again uses the same id, so what was saved after all is returned and not made a
   * second time.
   */
  private async createOnce<T>(
    what: string,
    given: string | undefined,
    run: (id: string) => Promise<T>
  ): Promise<T> {
    const id = given ?? this.unansweredCreates.get(what) ?? crypto.randomUUID()
    this.unansweredCreates.delete(what)
    try {
      return await run(id)
    } catch (error) {
      const refused =
        error instanceof ApiClientError &&
        error.status >= 400 &&
        error.status < 500 &&
        error.status !== 408 &&
        error.status !== 429
      if (!refused) this.unansweredCreates.set(what, id)
      throw error
    }
  }

  async createProject(
    workspaceId: string,
    input: ApiProjectCreateInput
  ): Promise<ApiProjectResponse> {
    const path = `/v1/workspaces/${encodeURIComponent(workspaceId)}/projects`
    return this.createOnce(`${path} ${JSON.stringify(input)}`, input.id, (id) =>
      this.request<ApiProjectResponse>(path, {
        body: JSON.stringify({ ...input, id }),
        headers: { 'Content-Type': 'application/json' },
        method: 'POST',
      })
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

  async createAgent(
    workspaceId: string,
    input: ApiAgentCreateInput,
    idempotencyKey?: string
  ): Promise<ApiAgentResponse> {
    const path = `/v1/workspaces/${encodeURIComponent(workspaceId)}/agents`
    return this.createOnce(`${path} ${JSON.stringify(input)}`, idempotencyKey, (key) =>
      this.request<ApiAgentResponse>(path, {
        body: JSON.stringify(input),
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
        method: 'POST',
      })
    )
  }

  /**
   * Whether this workspace keeps draft agents, which an imported setup becomes (#443). A workspace
   * this machine serves keeps them in its own store; an Adea workspace keeps them on Adea, which
   * makes them under the request's Idempotency-Key and turns them on only through `enableAgent`.
   */
  canImportAgentSetup(_workspaceId: string): boolean {
    return true
  }

  /** Turns a draft agent on, against the revision the person reviewed. */
  async enableAgent(
    workspaceId: string,
    agentId: string,
    expectedRevision: number
  ): Promise<ApiAgentResponse> {
    return this.request(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/agents/${encodeURIComponent(agentId)}/enable`,
      {
        body: JSON.stringify({ expectedRevision }),
        headers: { 'Content-Type': 'application/json' },
        method: 'POST',
      }
    )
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

  /** An Agent's profile settings, what they run with now, and what can be chosen (`profileSettings`). */
  async getAgentProfileSettings(
    workspaceId: string,
    agentId: string
  ): Promise<ApiAgentProfileView> {
    return this.request(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/agents/${encodeURIComponent(agentId)}/profile`
    )
  }

  /** What a draft would be saved as and run with; nothing is saved. */
  async previewAgentProfileSettings(
    workspaceId: string,
    agentId: string,
    draft: ApiAgentProfileDraft
  ): Promise<ApiAgentProfilePreview> {
    return this.request(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/agents/${encodeURIComponent(agentId)}/profile/preview`,
      {
        body: JSON.stringify(draft),
        headers: { 'Content-Type': 'application/json' },
        method: 'POST',
      }
    )
  }

  /** Saves the previewed draft against the revision the editor opened; a stale one answers 409. */
  async saveAgentProfileSettings(
    workspaceId: string,
    agentId: string,
    input: ApiAgentProfileSaveInput
  ): Promise<ApiAgentProfileView> {
    return this.request(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/agents/${encodeURIComponent(agentId)}/profile`,
      {
        body: JSON.stringify(input),
        headers: { 'Content-Type': 'application/json' },
        method: 'PUT',
      }
    )
  }

  /** The facts an Agent keeps across its conversations (an Agent with `keepsMemory`). */
  async listAgentMemory(workspaceId: string, agentId: string): Promise<ApiAgentMemoryResponse> {
    const path = this.agentMemoryPath(workspaceId, agentId)
    if (this.localAgents.has(workspaceId)) return this.request(path)
    return this.openedAgentMemory(workspaceId, await this.request(path))
  }

  /** Saves one fact for an Agent; the same key saves it once. Answers the Agent's whole memory. */
  async saveAgentMemory(
    workspaceId: string,
    agentId: string,
    input: ApiAgentMemoryInput,
    idempotencyKey: string
  ): Promise<ApiAgentMemoryResponse> {
    const local = this.localAgents.has(workspaceId)
    const body = local
      ? input
      : await (async () => {
          const id = newRecordId()
          return { id, textSealed: await this.sealAgentMemory(workspaceId, id, input.text) }
        })()
    const answer = await this.request<ApiAgentMemoryResponse | ApiSealedAgentMemoryResponse>(
      this.agentMemoryPath(workspaceId, agentId),
      {
        body: JSON.stringify(body),
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey },
        method: 'POST',
      }
    )
    return local
      ? (answer as ApiAgentMemoryResponse)
      : this.openedAgentMemory(workspaceId, answer as ApiSealedAgentMemoryResponse)
  }

  /**
   * Files what an Agent proposed in one of this person's lead turns, for their review, in a
   * workspace Adea serves: each text is sealed here under the workspace content key. Answers how
   * many were filed; one already filed (or already answered) is not filed again.
   */
  async proposeAgentMemory(
    workspaceId: string,
    agentId: string,
    intentId: string,
    proposals: readonly Readonly<{ key: string; text: string }>[]
  ): Promise<number> {
    const sealed = await Promise.all(
      proposals.map(async ({ key, text }) => {
        const id = newRecordId()
        return { key, id, textSealed: await this.sealAgentMemory(workspaceId, id, text) }
      })
    )
    const answer = await this.postJson<{ filed: number }>(
      this.agentMemoryPath(workspaceId, agentId),
      { intentId, proposals: sealed }
    )
    return answer.filed
  }

  async forgetAgentMemory(
    workspaceId: string,
    agentId: string,
    entryId: string
  ): Promise<ApiAgentMemoryResponse> {
    return this.agentMemoryAnswer(
      workspaceId,
      await this.request(
        `${this.agentMemoryPath(workspaceId, agentId)}/${encodeURIComponent(entryId)}`,
        { method: 'DELETE' }
      )
    )
  }

  /** Edits one fact an Agent keeps, at the revision the person saw. */
  async editAgentMemory(
    workspaceId: string,
    agentId: string,
    entryId: string,
    input: Readonly<{ text: string; expectedRevision: number }>
  ): Promise<ApiAgentMemoryResponse> {
    const body = this.localAgents.has(workspaceId)
      ? input
      : {
          textSealed: await this.sealAgentMemory(workspaceId, entryId, input.text),
          expectedRevision: input.expectedRevision,
        }
    return this.agentMemoryAnswer(
      workspaceId,
      await this.request(
        `${this.agentMemoryPath(workspaceId, agentId)}/${encodeURIComponent(entryId)}`,
        {
          body: JSON.stringify(body),
          headers: { 'Content-Type': 'application/json' },
          method: 'PATCH',
        }
      )
    )
  }

  /** Accepts (as reviewed or edited) or rejects one fact an Agent proposed. */
  async reviewAgentMemory(
    workspaceId: string,
    agentId: string,
    entryId: string,
    input: ApiAgentMemoryReview
  ): Promise<ApiAgentMemoryResponse> {
    const { text, ...rest } = input
    // An edit of a signed-in workspace's proposal is sealed here, like any fact it keeps.
    const body = this.localAgents.has(workspaceId)
      ? input
      : text !== undefined && input.decision === 'accept'
        ? { ...rest, textSealed: await this.sealAgentMemory(workspaceId, entryId, text) }
        : rest
    return this.agentMemoryAnswer(
      workspaceId,
      await this.request(
        `${this.agentMemoryPath(workspaceId, agentId)}/${encodeURIComponent(entryId)}/review`,
        {
          body: JSON.stringify(body),
          headers: { 'Content-Type': 'application/json' },
          method: 'POST',
        }
      )
    )
  }

  /** Forgets every fact and proposal of one Agent, and no other Agent's. */
  async resetAgentMemory(workspaceId: string, agentId: string): Promise<ApiAgentMemoryResponse> {
    return this.agentMemoryAnswer(
      workspaceId,
      await this.request(`${this.agentMemoryPath(workspaceId, agentId)}/reset`, {
        body: JSON.stringify({ scope: 'agent' }),
        headers: { 'Content-Type': 'application/json' },
        method: 'POST',
      })
    )
  }

  private agentMemoryPath(workspaceId: string, agentId: string) {
    return `/v1/workspaces/${encodeURIComponent(workspaceId)}/agents/${encodeURIComponent(agentId)}/memory`
  }

  /** This machine's answer as it is; Adea's, with each sealed text opened here. */
  private agentMemoryAnswer(
    workspaceId: string,
    answer: ApiAgentMemoryResponse | ApiSealedAgentMemoryResponse
  ): Promise<ApiAgentMemoryResponse> | ApiAgentMemoryResponse {
    return this.localAgents.has(workspaceId)
      ? (answer as ApiAgentMemoryResponse)
      : this.openedAgentMemory(workspaceId, answer as ApiSealedAgentMemoryResponse)
  }

  /** Seals a fact's text for Adea, bound to its row; only an approved session can. */
  private async sealAgentMemory(workspaceId: string, entryId: string, text: string) {
    const content = this.machineContent.get(workspaceId)
    if (!content) throw new MachineNotConnectedError()
    return content.sealRecord(entryId, 'agent-memory', text)
  }

  /** Opens each fact Adea keeps sealed; one this session cannot open says so and shows nothing. */
  private async openedAgentMemory(
    workspaceId: string,
    answer: ApiSealedAgentMemoryResponse
  ): Promise<ApiAgentMemoryResponse> {
    const content = this.machineContent.get(workspaceId)
    const open = async ({ textSealed, ...entry }: ApiSealedAgentMemoryEntry) => {
      if (content && textSealed?.messageId === entry.id && textSealed.field === 'agent-memory')
        try {
          return {
            ...entry,
            text: await content.openField(entry.id, 'agent-memory', textSealed),
          }
        } catch {
          // Shown as unreadable below.
        }
      return { ...entry, text: '', unreadable: true }
    }
    return {
      memory: await Promise.all((answer.memory ?? []).map(open)),
      proposals: await Promise.all((answer.proposals ?? []).map(open)),
    }
  }

  /** The workspace's named model and effort choices for its Agents (signed in, #437). */
  async listAgentModelProfiles(workspaceId: string): Promise<readonly ApiAgentModelProfile[]> {
    const { profiles } = await this.request<ApiAgentModelProfilesResponse>(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/model-profiles`
    )
    // An answer without the list is a failed read: the Profile picker says so and keeps Octy.
    if (!Array.isArray(profiles)) throw new Error('The model profile list could not be read')
    return profiles
  }

  async createAgentModelProfile(
    workspaceId: string,
    input: ApiAgentModelProfileInput
  ): Promise<readonly ApiAgentModelProfile[]> {
    const { profiles } = await this.postJson<ApiAgentModelProfilesResponse>(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/model-profiles`,
      input
    )
    return profiles
  }

  /** Saves a profile at the revision the person opened; a stale one answers 409. */
  async updateAgentModelProfile(
    workspaceId: string,
    profileId: string,
    input: ApiAgentModelProfileInput & Readonly<{ expectedRevision: number }>
  ): Promise<readonly ApiAgentModelProfile[]> {
    const { profiles } = await this.request<ApiAgentModelProfilesResponse>(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/model-profiles/${encodeURIComponent(profileId)}`,
      {
        body: JSON.stringify(input),
        headers: { 'Content-Type': 'application/json' },
        method: 'PATCH',
      }
    )
    return profiles
  }

  async deleteAgentModelProfile(
    workspaceId: string,
    profileId: string
  ): Promise<readonly ApiAgentModelProfile[]> {
    const { profiles } = await this.request<ApiAgentModelProfilesResponse>(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/model-profiles/${encodeURIComponent(profileId)}`,
      { method: 'DELETE' }
    )
    return profiles
  }

  /** Picks the profile an Agent runs with, or the workspace default (`null`). */
  async setAgentModelProfile(
    workspaceId: string,
    agentId: string,
    modelProfileId: string | null
  ): Promise<ApiAgentResponse> {
    return this.request(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/agents/${encodeURIComponent(agentId)}/model-profile`,
      {
        body: JSON.stringify({ modelProfileId }),
        headers: { 'Content-Type': 'application/json' },
        method: 'PUT',
      }
    )
  }

  /** Links a provider's agent (a Grok Bot) from this machine; its connector token is shown once. */
  async connectExternalAgent(
    workspaceId: string,
    input: Readonly<{ provider: ApiExternalAgentLink['provider']; label: string }>
  ): Promise<ApiExternalAgentConnected> {
    if (this.signedInExternal(workspaceId)) {
      // The link is this machine's; the agent it made is the workspace's, read from Adea.
      const made = await this.externalCall<
        Readonly<{ agentId: string; token: string; mcpUrl: string; link: ApiExternalAgentLink }>
      >(workspaceId, 'connect', input)
      const { agent } = await this.getAgent(workspaceId, made.agentId)
      return { agent, link: made.link, connector: { url: made.mcpUrl, token: made.token } }
    }
    return this.postJson(`/v1/workspaces/${encodeURIComponent(workspaceId)}/external-agents`, input)
  }

  /** This machine's links in a signed-in workspace; empty where it carries none. */
  async signedInExternalAgentLinks(workspaceId: string): Promise<readonly ApiExternalAgentLink[]> {
    if (!this.signedInExternal(workspaceId)) return []
    return this.externalCall(workspaceId, 'list')
  }

  /**
   * Hands a person's message in a signed-in workspace's chat to the external agent this machine
   * carries, with its text; once per message.
   */
  async deliverExternalAgentMessage(
    workspaceId: string,
    input: Readonly<{
      agentId: string
      channelId: string
      messageId: string
      text: string
      history: readonly ApiExternalAgentHistoryEntry[]
    }>
  ): Promise<ApiExternalAgentDeliveryStatus> {
    return this.externalCall(
      workspaceId,
      'deliver',
      input.agentId,
      input.channelId,
      input.messageId,
      input.text,
      input.history
    )
  }

  /** The same for a group message that asks the agent (#388): once per message and agent. */
  async deliverExternalAgentGroupMessage(
    workspaceId: string,
    input: Readonly<{
      agentId: string
      channelId: string
      messageId: string
      text: string
      history: readonly ApiExternalAgentHistoryEntry[]
      group: ApiExternalAgentGroup
    }>
  ): Promise<ApiExternalAgentDeliveryStatus> {
    return this.externalCall(
      workspaceId,
      'deliverToGroup',
      input.agentId,
      input.channelId,
      input.messageId,
      input.text,
      input.history,
      input.group
    )
  }

  /** Drops a held answer its group no longer takes: the turn ended, or someone left. */
  async dropExternalAgentReply(workspaceId: string, relayReplyId: string): Promise<void> {
    await this.externalCall(workspaceId, 'discard', relayReplyId)
  }

  /** Answers this machine opened for a signed-in workspace, waiting to be posted as the agent. */
  async heldExternalAgentReplies(
    workspaceId: string
  ): Promise<readonly ApiHeldExternalAgentReply[]> {
    if (!this.signedInExternal(workspaceId)) return []
    return this.externalCall(workspaceId, 'held')
  }

  /**
   * Posts a held answer in its chat as the agent, sealed here under the workspace's content key,
   * then lets this machine drop it. A repeat of the same reply id is the same message.
   */
  async postExternalAgentReply(
    workspaceId: string,
    reply: ApiHeldExternalAgentReply
  ): Promise<ApiMessageResponse> {
    const content = this.machineContent.get(workspaceId)
    if (!content) throw new MachineNotConnectedError()
    const sealKey = `${workspaceId}\u0000${reply.channelId}\u0000external-reply:${reply.replyId}`
    const sealed = await this.sealOnce(content, sealKey, 'body', reply.text)
    const response = await this.postJson<ApiMessageResponse>(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(reply.channelId)}/external-replies`,
      {
        agentId: reply.agentId,
        replyId: reply.replyId,
        id: sealed.messageId,
        bodySealed: sealed.bodySealed,
      }
    )
    this.pendingSeals.delete(sealKey)
    await this.externalCall(workspaceId, 'acknowledge', reply.relayReplyId)
    return this.openedResponse(workspaceId, response)
  }

  async externalAgentLink(
    workspaceId: string,
    agentId: string
  ): Promise<Readonly<{ link: ApiExternalAgentLink }>> {
    if (this.signedInExternal(workspaceId))
      return { link: await this.externalCall(workspaceId, 'view', agentId) }
    return this.request(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/external-agents/${encodeURIComponent(agentId)}`
    )
  }

  /** Saves the Grok routine's webhook on this machine and checks the link with a ping. */
  async saveExternalAgentWebhook(
    workspaceId: string,
    agentId: string,
    webhook: Readonly<{ url: string; key: string }>
  ): Promise<Readonly<{ link: ApiExternalAgentLink }>> {
    if (this.signedInExternal(workspaceId))
      return { link: await this.externalCall(workspaceId, 'saveWebhook', agentId, webhook) }
    return this.postJson(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/external-agents/${encodeURIComponent(agentId)}/webhook`,
      webhook
    )
  }

  async pingExternalAgent(
    workspaceId: string,
    agentId: string
  ): Promise<Readonly<{ link: ApiExternalAgentLink }>> {
    if (this.signedInExternal(workspaceId))
      return { link: await this.externalCall(workspaceId, 'ping', agentId) }
    return this.postJson(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/external-agents/${encodeURIComponent(agentId)}/ping`,
      {}
    )
  }

  /** Unlinks: the provider can no longer answer; the chat and its transcript stay. */
  async unlinkExternalAgent(
    workspaceId: string,
    agentId: string
  ): Promise<Readonly<{ link: ApiExternalAgentLink }>> {
    if (this.signedInExternal(workspaceId))
      return { link: await this.externalCall(workspaceId, 'unlink', agentId) }
    return this.request(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/external-agents/${encodeURIComponent(agentId)}`,
      { method: 'DELETE' }
    )
  }

  /** What became of the messages handed to a chat's external agent, newest first. */
  async channelExternalDeliveries(
    workspaceId: string,
    channelId: string
  ): Promise<Readonly<{ deliveries: readonly ApiExternalAgentDeliveryStatus[] }>> {
    if (this.signedInExternal(workspaceId))
      return { deliveries: await this.externalCall(workspaceId, 'deliveries', channelId) }
    return this.request(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(channelId)}/external-deliveries`
    )
  }

  async archiveAgent(workspaceId: string, agentId: string): Promise<Readonly<{ archived: true }>> {
    const answer = await this.request<Readonly<{ archived: true }>>(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/agents/${encodeURIComponent(agentId)}`,
      { method: 'DELETE' }
    )
    // An agent this machine linked to a provider is unlinked too, as on this computer's own
    // workspace: left linked, it would still count towards the person's links with no way to
    // unlink it. Any other agent has no link here and is refused.
    if (this.signedInExternal(workspaceId))
      await this.externalCall(workspaceId, 'unlink', agentId).catch(() => undefined)
    return answer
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

  /** The signed-in account's name and photo. A guest session has none (403). */
  async getAccountProfile(): Promise<ApiAccountProfileResponse> {
    return this.request<ApiAccountProfileResponse>('/v1/account/profile')
  }

  /** Sets or clears the account's name, or clears its photo; answers the whole profile. */
  async updateAccountProfile(
    input: ApiAccountProfileUpdateInput
  ): Promise<ApiAccountProfileResponse> {
    return this.request<ApiAccountProfileResponse>('/v1/account/profile', {
      body: JSON.stringify(input),
      headers: { 'Content-Type': 'application/json' },
      method: 'POST',
    })
  }

  /**
   * Uploads the account's photo: a PNG, JPEG or WebP up to 256 KB and 512 px on a side, sent as
   * the request body with its own type.
   */
  async uploadAccountProfilePhoto(photo: Blob): Promise<ApiAccountProfileResponse> {
    return this.request<ApiAccountProfileResponse>('/v1/account/profile/photo', {
      body: photo,
      headers: { 'Content-Type': photo.type },
      method: 'POST',
    })
  }

  /**
   * The caller's read state. `channelIds` (256 at most) narrows it to those conversations, each
   * with its threads: the ones the caller learned changed. A named conversation missing from the
   * answer is one the caller can no longer read.
   */
  async getReadState(
    workspaceId: string,
    options: Readonly<{ channelIds?: readonly string[] }> = {}
  ): Promise<ApiReadStateResponse> {
    const query = options.channelIds
      ? `?${new URLSearchParams({ channelIds: options.channelIds.join(',') })}`
      : ''
    return this.request(`/v1/workspaces/${encodeURIComponent(workspaceId)}/read-state${query}`)
  }

  async markAllRead(workspaceId: string): Promise<ApiReadStateResponse> {
    return this.request(`/v1/workspaces/${encodeURIComponent(workspaceId)}/read-state`, {
      body: JSON.stringify({ action: 'read_all' }),
      headers: { 'Content-Type': 'application/json' },
      method: 'POST',
    })
  }

  /**
   * This machine answers a mark with the marked conversation alone (`partial`) when asked to; an
   * older host ignores it and answers with every conversation, as Adea does.
   */
  private markAnswer(workspaceId: string): string {
    return this.localAgentPort(workspaceId) ? '?answer=channel' : ''
  }

  async setChannelReadState(
    workspaceId: string,
    channelId: string,
    input: Readonly<{ action: 'read' | 'unread'; lastReadSequence?: number }>
  ): Promise<ApiReadStateResponse> {
    return this.request(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/read-state/channels/${encodeURIComponent(channelId)}${this.markAnswer(workspaceId)}`,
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
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/read-state/threads/${encodeURIComponent(threadRootMessageId)}${this.markAnswer(workspaceId)}`,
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
    const seal = await this.names.sealer(workspaceId)
    if (!seal) return this.taskCommand(workspaceId, undefined, undefined, input, command)
    // The id is new on every try: Adea answers a repeated request with the task it made first.
    const id = newRecordId()
    const sealed = {
      ...input,
      id,
      title: await seal(id, 'task-title', input.title),
      ...(input.objective === undefined
        ? {}
        : { objective: await seal(id, 'task-objective', input.objective) }),
    }
    return this.taskCommand(workspaceId, undefined, undefined, sealed, command)
  }

  async updateTask(
    workspaceId: string,
    taskId: string,
    input: ApiTaskUpdateInput,
    command: ApiTaskCommand
  ): Promise<ApiTaskResponse> {
    const { objective, title, ...rest } = input
    const seal =
      title === undefined && typeof objective !== 'string'
        ? undefined
        : await this.names.sealer(workspaceId)
    const written = seal
      ? {
          ...rest,
          ...(title === undefined ? {} : { title: await seal(taskId, 'task-title', title) }),
          ...(typeof objective === 'string'
            ? { objective: await seal(taskId, 'task-objective', objective) }
            : objective === undefined
              ? {}
              : { objective }),
        }
      : input
    return this.taskCommand(workspaceId, taskId, undefined, written, command, 'PATCH')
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

  /** Schedules, cancels or fires one of a task's one-off follow-ups. */
  async setTaskFollowUp(
    workspaceId: string,
    taskId: string,
    followUp: TaskFollowUpCommand,
    command: ApiTaskCommand
  ): Promise<ApiTaskResponse> {
    const seal = 'title' in followUp ? await this.names.sealer(workspaceId) : undefined
    const written =
      seal && 'title' in followUp
        ? { ...followUp, title: await seal(taskId, 'task-follow-up', followUp.title) }
        : followUp
    return this.taskCommand(workspaceId, taskId, 'follow-up', written, command)
  }

  async listArtifacts(workspaceId: string): Promise<readonly ArtifactSummary[]> {
    return this.request(`/v1/workspaces/${encodeURIComponent(workspaceId)}/artifacts`)
  }

  /**
   * One page of the workspace's artifacts, newest first — the read a panel wants.
   *
   * The unpaged read above answers with the workspace's whole artifact history, which grows with
   * every task execution. This one is bounded by the server's page size and keyset-paged: `next`
   * reads the page older than this one.
   */
  async listArtifactsPage(
    workspaceId: string,
    options: Readonly<{ before?: string; limit?: number }> = {}
  ): Promise<ApiArtifactPage> {
    const query = new URLSearchParams()
    if (options.limit !== undefined) query.set('limit', String(options.limit))
    if (options.before !== undefined) query.set('before', options.before)
    const suffix = query.size ? `?${query}` : ''
    return this.request(`/v1/workspaces/${encodeURIComponent(workspaceId)}/artifacts${suffix}`)
  }

  /**
   * The named artifacts of a workspace, for references a page did not cover: an attachment older
   * than the last page still has to resolve. At most a page's worth of ids per call.
   */
  async listArtifactsByIds(
    workspaceId: string,
    ids: readonly string[]
  ): Promise<readonly ArtifactSummary[]> {
    if (ids.length === 0) return []
    const query = new URLSearchParams({ ids: ids.join(',') })
    const page = await this.request<Readonly<{ artifacts: readonly ArtifactSummary[] }>>(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/artifacts?${query}`
    )
    return page.artifacts
  }

  async createArtifact(
    workspaceId: string,
    input: ApiArtifactCreateInput
  ): Promise<ApiArtifactResponse> {
    const seal = await this.names.sealer(workspaceId)
    const id = newRecordId()
    const written = seal
      ? { ...input, id, filename: await seal(id, 'artifact-name', input.filename) }
      : input
    return this.request(`/v1/workspaces/${encodeURIComponent(workspaceId)}/artifacts`, {
      body: JSON.stringify(written),
      headers: { 'Content-Type': 'application/json' },
      method: 'POST',
    })
  }

  /** The whole channel list in one answer, as older servers serve it. Prefer `listChannelsPage`. */
  async listChannels(workspaceId: string): Promise<readonly ChannelSummary[]> {
    return this.request(`/v1/workspaces/${encodeURIComponent(workspaceId)}/channels`)
  }

  /**
   * One page of the channel list, at most `limit` (256 at most) channels in id order after
   * `after`. A server or local workspace without paging answers the whole list as a bare array,
   * which is returned as the only page.
   */
  async listChannelsPage(
    workspaceId: string,
    options: Readonly<{ after?: string; limit: number }>
  ): Promise<ApiChannelPageResponse> {
    const query = new URLSearchParams({ limit: String(options.limit) })
    if (options.after) query.set('after', options.after)
    const answer = await this.request<ApiChannelPageResponse | readonly ChannelSummary[]>(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/channels?${query}`
    )
    return Array.isArray(answer)
      ? { channels: answer as readonly ChannelSummary[], nextAfter: null }
      : (answer as ApiChannelPageResponse)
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

  /**
   * Starts a new topic with an Agent. `projectId` places it in one of the workspace's active
   * projects; without it the topic starts outside any project.
   */
  async createDirectAgentTopic(
    workspaceId: string,
    input: Readonly<{ agentId: string; idempotencyKey: string; projectId?: string; title: string }>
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
    const { title, ...rest } = input
    const seal = title === undefined ? undefined : await this.names.sealer(workspaceId)
    const written =
      seal && title !== undefined
        ? { ...rest, title: await seal(channelId, 'channel-title', title) }
        : input
    return this.request(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(channelId)}`,
      {
        body: JSON.stringify(written),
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

  /**
   * Add people or Agents to a direct conversation, which turns it into a group in place: the same
   * channel and history. Its current members keep everything they could read; the selection joins
   * from now on. `selection` names whoever should be added (the current members may be included).
   * Requires group-management authority and the version the caller saw.
   */
  async convertToGroup(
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
    // stores it unopened and refuses plain text. An Octy prompt reaches the machine sealed, and
    // the machine opens only a prompt: a group message that addresses an Agent is one too.
    let sent: Record<string, unknown> = body
    const sealKey = `${workspaceId}\u0000${channelId}\u0000${idempotencyKey}`
    if (body.bodyText !== undefined) {
      const content = this.machineContent.get(workspaceId)
      if (!content) throw new MachineNotConnectedError()
      const { bodyText, ...rest } = body
      const field = body.leadTurn || body.groupAddressRequest ? 'prompt' : 'body'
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

  /**
   * A message's prompt sealed again under a fresh id, for one of a group's Agents other than its
   * lead: each Agent asked by one message takes a turn of its own on the machine.
   */
  async sealAgentPrompt(workspaceId: string, messageId: string): Promise<SealedMessageBody> {
    const content = this.machineContent.get(workspaceId)
    if (!content) throw new MachineNotConnectedError()
    const { message } = await this.getMessage(workspaceId, messageId)
    if (!message.bodyText) throw new MachineNotConnectedError()
    return content.seal(crypto.randomUUID(), 'prompt', message.bodyText)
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
    const machine = await this.machineLeadTurn(workspaceId, intentId, URGENT)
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
   * The lead turns across the workspace that wait on the reader (one workspace-scoped read): each
   * conversation's latest dispatched turn when it is `awaiting_input`.
   */
  async getAwaitingLeadTurns(workspaceId: string): Promise<ApiAwaitingLeadTurnsResponse> {
    return this.request(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/lead-turns?state=awaiting_input`
    )
  }

  /**
   * The lead turns across the workspace whose jobs are live (one workspace-scoped read): each
   * conversation's latest dispatched turn when it is running or `awaiting_input`.
   */
  async getActiveLeadTurns(workspaceId: string): Promise<ApiAwaitingLeadTurnsResponse> {
    return this.request(`/v1/workspaces/${encodeURIComponent(workspaceId)}/lead-turns?state=active`)
  }

  /**
   * What an open Tasks view polls, in one request: the active turns with their states, and the
   * latest turn of each of `channelIds` (24 at most).
   */
  async getFollowedLeadTurns(
    workspaceId: string,
    channelIds: readonly string[]
  ): Promise<ApiFollowedLeadTurnsResponse> {
    return this.request(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/lead-turns?state=active&channelIds=${channelIds.map(encodeURIComponent).join(',')}`
    )
  }

  /**
   * Adea's record of the turn; a turn with news on its machine is read there and recorded, and one
   * whose prepare waits for an offline machine says until when (`machineQueue`).
   */
  async getLeadTurnStatus(workspaceId: string, intentId: string): Promise<ApiLeadTurnResponse> {
    const turns = this.machineLeadTurns.get(workspaceId)
    const key = `${workspaceId}:${intentId}`
    const known = this.leadTurnRecords.get(key)
    // A live turn's last recorded status is Adea's record as of that read, so the next poll asks
    // the machine at once: Adea records its answer and returns the turn as it then stands.
    if (turns && known && Date.now() - known.readAt < LEAD_TURN_RECORD_MS) {
      try {
        const answer = await turns.status(intentId, known.leadTurn)
        this.keepLeadTurnRecord(key, answer.leadTurn)
        return answer
      } catch (error) {
        this.leadTurnRecords.delete(key)
        throw error
      }
    }
    const recorded = await this.recordedLeadTurn(workspaceId, intentId)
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
    return this.readLeadTurnMachine(workspaceId, intentId, (turns, leadTurn) =>
      turns.progress(intentId, leadTurn, afterSequence)
    )
  }

  async getLeadTurnChildren(
    workspaceId: string,
    intentId: string,
    page: ApiLeadTurnChildrenQuery = {}
  ): Promise<ApiLeadTurnChildrenResponse> {
    return this.readLeadTurnMachine(workspaceId, intentId, (turns, leadTurn) =>
      turns.children(intentId, leadTurn, page)
    )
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
    const machine = await this.machineLeadTurn(workspaceId, intentId, URGENT)
    return machine.turns.childCancel(intentId, machine.leadTurn, delegationId)
  }

  async cancelLeadTurn(workspaceId: string, intentId: string): Promise<ApiLeadTurnResponse> {
    const machine = await this.machineLeadTurn(workspaceId, intentId, URGENT)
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

  /** How to seal a name in a workspace, or undefined while its names are written readable. */
  nameSealer(workspaceId: string) {
    return this.names.sealer(workspaceId)
  }

  /**
   * Seals the names Adea stored before the workspace began to seal them, those this person may
   * change, and answers how many records it did. Safe to repeat, and from several devices at once.
   */
  sealStoredNames(workspaceId: string): Promise<number> {
    const path = `/v1/workspaces/${encodeURIComponent(workspaceId)}/relay/readable-names`
    return this.names.sealStored(workspaceId, {
      read: (after) =>
        this.request(after === null ? path : `${path}?${new URLSearchParams({ after })}`),
      write: async (records) => {
        const { sealed } = await this.request<Readonly<{ sealed: number }>>(path, {
          body: JSON.stringify({ records }),
          headers: { 'Content-Type': 'application/json' },
          method: 'POST',
        })
        return sealed
      },
    })
  }

  /**
   * Whether every machine of the workspace opens sealed names. A server from before them, or one
   * that carries no relay, has no machine that could, and answers so for good.
   */
  private async sealedNamesReady(workspaceId: string): Promise<boolean> {
    try {
      const answer = await this.request<{ sealedNames?: unknown } | null>(
        `/v1/workspaces/${encodeURIComponent(workspaceId)}/relay/keyring?approvers=1`,
        // A person's write waits for it.
        URGENT
      )
      // Null says Adea cannot tell now; none is a server from before sealed names.
      if (answer?.sealedNames === null)
        throw new ApiClientError('Workspace unavailable', 503, 'workspace_unavailable')
      return answer?.sealedNames === true
    } catch (error) {
      if (
        error instanceof ApiClientError &&
        (error.status === 404 || error.code === 'relay_not_configured')
      )
        return false
      throw error
    }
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
    // An Agent's default conversation is titled by the app, the same for everyone.
    const named = input.kind !== 'direct_agent' || input.mode === 'new_topic'
    const seal = named ? await this.names.sealer(workspaceId) : undefined
    let written: typeof body = body
    if (seal) {
      const channelId =
        input.channelId ??
        (input.kind === 'group'
          ? await groupChannelIdFor(workspaceId, idempotencyKey)
          : newRecordId())
      written = { ...body, channelId, title: await seal(channelId, 'channel-title', input.title) }
    }
    return this.request(`/v1/workspaces/${encodeURIComponent(workspaceId)}/channels`, {
      body: JSON.stringify(written),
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
    return this.url(`/v1/workspaces/${encodeURIComponent(workspaceId)}/events`)
  }

  /**
   * Auth headers for a streaming request. SSE over `fetch` cannot rely on the
   * client's own request path, so the event stream asks the client for the same
   * identity its REST calls use instead of rebuilding it per application.
   */
  eventStreamHeaders(): Record<string, string> {
    return Object.fromEntries(this.authHeaders(new Headers({ Accept: 'text/event-stream' })))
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

  /**
   * An API path under this client's base. The path is appended, never resolved, so a path can
   * never name another origin and take this client's sign-in headers there.
   */
  private url(path: string): string {
    return `${this.baseUrl}/${path.replace(/^\/+/, '')}`
  }

  /** Sends one authenticated request and returns the raw response, whatever its status. */
  private async send(path: string, init: RequestInit = {}, accept?: string) {
    return (await this.askLocalAgent(path, init)) ?? this.sendToAdea(path, init, accept)
  }

  private async sendToAdea(path: string, init: RequestInit, accept: string = SEALED_TEXT_ACCEPT) {
    const headers = this.authHeaders(new Headers(init.headers))
    headers.set('Accept', accept)
    const held = init.priority !== 'high' && /^(?:GET|HEAD)$/i.test(init.method ?? 'GET')
    const wait = held ? this.busy.delay() : 0
    if (wait > 0) await waitUnlessAborted(wait, init.signal)

    const sentAt = this.busy.now()
    const response = await this.fetchImpl(this.url(path), {
      ...init,
      credentials: init.credentials ?? (this.client === 'desktop' ? 'omit' : 'include'),
      headers,
    })
    this.busy.answered(sentAt, response)
    return response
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
    return this.relayResponse(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(envelope),
    })
  }

  /** One raw relay route answer, for a queued command the session collects or withdraws. */
  async relayResponse(path: string, init: RequestInit): Promise<Response> {
    const local = await this.askLocalAgent(path, init)
    if (local) return local
    return answeredWithin(answerLimitMs(init), init.signal, (signal) =>
      this.sendToAdea(path, { ...init, signal })
    )
  }

  protected async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const signal = init.signal
    throwIfAborted(signal)
    const read = async (response: Response): Promise<T> => {
      // A transport may resolve a raced response after cancellation arrived; the
      // caller's cancellation still wins over that answer.
      throwIfAborted(signal)
      if (!response.ok) throw await this.failure(response)
      return this.names.read<T>(path, await response.text())
    }
    // This machine's own answer has no deadline: its work (a run, a sign-in) takes what it takes.
    const local = await this.askLocalAgent(path, init)
    if (local) return read(local)
    return answeredWithin(answerLimitMs(init), signal, async (deadline) =>
      read(await this.sendToAdea(path, { ...init, signal: deadline }))
    )
  }
}

/**
 * The display/proof projection of runtime nodes as Adea lists them. Public keys and trust metadata
 * from the identity API do not enter the inventory cache.
 */
function projectRuntimeNodes(
  nodes: readonly ApiRuntimeNodesResponse['nodes'][number][]
): ApiRuntimeNodesResponse['nodes'] {
  return nodes.map(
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
      trustMetadata,
      machine: reportedMachine,
    }: ApiRuntimeNode & { trustMetadata?: unknown; machine?: unknown }) => {
      const install = runtimeNodeInstall(trustMetadata)
      const machine = runtimeNodeMachine(reportedMachine)
      return {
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
        ...(install ? { install } : {}),
        ...(machine ? { machine } : {}),
      }
    }
  )
}

/** The machine picker's batched read (`relay/machines`); see `readRelayMachines`. */
type RelayMachinesRead = Readonly<{
  keyring: unknown
  nodes: ApiRuntimeNodesResponse['nodes'] | null
  presence: unknown
  octyHost: unknown
}>

function throwIfAborted(signal: AbortSignal | null | undefined): void {
  if (signal?.aborted)
    throw signal.reason ?? new DOMException('The operation was aborted', 'AbortError')
}

function providerKeysPath(scope: ApiProviderKeyScope) {
  return scope === 'machine' ? 'provider-keys/machine' : 'provider-keys'
}

function controlPlanePath(workspaceId: string, path: string) {
  return `/workspaces/${encodeURIComponent(workspaceId)}/${path}`
}

export function createApiClient(options?: ApiClientOptions): AgentHqApiClient {
  return new AgentHqApiClient(options)
}
