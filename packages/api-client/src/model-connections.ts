export type ApiModelRole = 'lead' | 'child' | 'direct'
export type ApiModelAuthKind = 'api_key' | 'provider_subscription' | 'local_runtime'
export type ApiModelFundingSource = 'byo_api' | 'external_subscription' | 'hq_managed'
export type ApiModelExecutionTarget = Readonly<{
  location: 'local_device'
  harness: 'pi' | 'pi_durable' | 'acp'
  harnessVersion: string
  providerBinding: 'pi_model_runtime' | 'pi_durable_models' | 'native_harness'
}>
/** How hard a model thinks before it answers (Pi's thinking level), lowest first. */
export const API_MODEL_THINKING_LEVELS = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const
export type ApiModelThinkingLevel = (typeof API_MODEL_THINKING_LEVELS)[number]
/** A model, and the thinking level chosen with it; no level runs at the harness default. */
export type ApiModelChoice = Readonly<{
  connectionRef: string
  providerModel: string
  thinkingLevel?: ApiModelThinkingLevel
}>
export type ApiModelReadiness = Readonly<{
  ready: boolean
  reasonCode: string
  remedy: Readonly<{ action: string; message: string }> | null
}>
/**
 * What a model costs and how fast it answers, from the machine's inventory (#558). Ranking input
 * only: it never admits a model. Absent for a model the machine has no price for.
 */
export type ApiModelCostLatency = Readonly<{
  /** Blended list price, millionths of a US dollar per million tokens. */
  priceMicrosPerMillionTokens: number
  /** Expected response time in milliseconds. */
  latencyMs: number
  /** Measured on the machine from its recent requests, or the price table's default. */
  latencySource: 'measured' | 'default'
  /** 1 to 5, higher is better. */
  qualityTier: number
}>
/** Workspace metadata only. Credential revisions and grant capabilities stay server-side. */
export type ApiModelConnection = Readonly<{
  connectionRef: string
  revision: number
  provider: string
  accountRef: string
  authKind: ApiModelAuthKind
  fundingSource: ApiModelFundingSource
  status: 'active' | 'revoked'
  models: readonly Readonly<{
    providerModel: string
    readiness: ApiModelReadiness
    costLatency?: ApiModelCostLatency
    /** The levels the harness can run this model at; absent means no effort choice. */
    thinkingLevels?: readonly ApiModelThinkingLevel[]
  }>[]
}>
export type ApiWorkspaceModelDefaults = Readonly<{
  revision: number
  lead?: ApiModelChoice
  child?: ApiModelChoice
  direct?: ApiModelChoice
}>
export type ApiModelConnectionsResponse = Readonly<{
  availability: 'available' | 'unavailable'
  target: ApiModelExecutionTarget | null
  connections: readonly ApiModelConnection[]
  canManage: boolean
}>
export type ApiModelDefaultsResponse = Readonly<{
  availability: 'available' | 'unavailable'
  defaults: ApiWorkspaceModelDefaults | null
  canManage: boolean
}>
export type ApiModelDefaultsSetInput = Readonly<{
  expectedRevision: number
  lead?: ApiModelChoice
  child?: ApiModelChoice
  direct?: ApiModelChoice
  idempotencyKey: string
}>
/** Registers an existing canonical vault credential; never writes credential material. */
export type ApiModelConnectionCreateInput = Readonly<{
  credentialRef: string
  credentialRevision: number
  idempotencyKey: string
}>
export type ApiModelConnectionRevokeInput = Readonly<{
  connectionRef: string
  expectedRevision: number
  idempotencyKey: string
}>
/** Mutation metadata has no assessed models; refresh inventory for readiness. */
export type ApiModelConnectionResponse = Readonly<{ connection: ApiModelConnection }>
/** A preparation receipt, never execution or spending authority. */
export type ApiModelSelection = Readonly<{
  selectionRef: string
  selectionRevision: number
  connectionRef: string
  provider: string
  providerModel: string
  thinkingLevel?: ApiModelThinkingLevel
  authKind: ApiModelAuthKind
  fundingSource: ApiModelFundingSource
  target: ApiModelExecutionTarget
}>
export type ApiModelSelectionResolveInput = Readonly<{
  role: ApiModelRole
  override?: ApiModelChoice
}>
export type ApiModelSelectionResponse = Readonly<{ selection: ApiModelSelection }>
export type ApiModelFundingBinding = Readonly<{
  executionId: string
  attemptId: string
  selectionRef: string
  selectionRevision: number
}>
export type ApiModelFundingView = Readonly<{
  schemaVersion: 'model-funding-display/v1'
  workspaceId: string
}> &
  ApiModelFundingBinding &
  (
    | Readonly<{
        state: 'ready'
        provider: string
        providerModel: string
        accountRef: string
        authKind: ApiModelAuthKind
        fundingSource: ApiModelFundingSource
        fundingOwner: Readonly<{
          ownerRef: string
          kind: 'provider_account' | 'workspace_account' | 'adea_account'
          displayName: string
          revision: number
        }>
        authorityRevision: number
        expiresAt: string
      }>
    | Readonly<{ state: 'blocked'; reasonCode: string }>
  )
export type ApiModelFundingResponse = Readonly<{ funding: ApiModelFundingView }>
export type ApiModelSelectionFundingBinding = ApiModelFundingBinding
export type ApiModelSelectionFundingView = ApiModelFundingView

/** Structural port: the machine's model connections over the relay, and AgentHqApiClient. */
export interface AgentHqModelConnectionsClient {
  createModelConnection(
    workspaceId: string,
    input: ApiModelConnectionCreateInput
  ): Promise<ApiModelConnectionResponse>
  revokeModelConnection(
    workspaceId: string,
    input: ApiModelConnectionRevokeInput
  ): Promise<ApiModelConnectionResponse>
  listModelConnections(workspaceId: string): Promise<ApiModelConnectionsResponse>
  getWorkspaceModelDefaults(workspaceId: string): Promise<ApiModelDefaultsResponse>
  setWorkspaceModelDefaults(
    workspaceId: string,
    input: ApiModelDefaultsSetInput
  ): Promise<ApiModelDefaultsResponse>
  resolveWorkspaceModelSelection(
    workspaceId: string,
    input: ApiModelSelectionResolveInput
  ): Promise<ApiModelSelectionResponse>
  getModelSelectionFunding(
    workspaceId: string,
    input: ApiModelFundingBinding
  ): Promise<ApiModelFundingResponse>
}
