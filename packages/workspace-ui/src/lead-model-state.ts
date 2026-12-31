import type {
  ApiModelAuthKind,
  ApiModelChoice,
  ApiModelConnectionsResponse,
  ApiModelCostLatency,
  ApiModelFundingBinding,
  ApiModelFundingSource,
  ApiModelFundingView,
  ApiModelRole,
  ApiModelThinkingLevel,
  ApiWorkspaceModelDefaults,
} from '@adea-ai/api-client/model-connections'
import {
  MODEL_READINESS_REASON_CODES,
  thinkingLevelsProjection,
  type ModelReadinessReasonCode,
  type ModelReadinessRemedyAction,
} from '@adea-ai/api-client/model-projections'
import { defaultEffortLevel } from '@adea-ai/types'

/** Product projections only: these values authorize no inference or spending. */
export { MODEL_READINESS_REASON_CODES, type ModelReadinessReasonCode }
export type ModelReadinessRemedy = Readonly<{
  action: ModelReadinessRemedyAction
  message: string
}>
export type ProjectedModelReadiness = Readonly<{
  ready: boolean
  reasonCode: ModelReadinessReasonCode
  remedy: ModelReadinessRemedy | null
}>
export type SelectableModel = Readonly<{
  choice: ApiModelChoice
  provider: string
  accountRef: string
  authKind: ApiModelAuthKind
  fundingSource: ApiModelFundingSource
  /** Price and speed for ranking, when the machine has them; never guessed when it does not. */
  costLatency?: ApiModelCostLatency
  /** The effort levels the lead's harness can run this model at; absent offers no effort. */
  thinkingLevels?: readonly ApiModelThinkingLevel[]
}>
export type ModelFundingScope = Readonly<{ workspaceId: string }> & ApiModelFundingBinding
export type ModelFundingFreshness = Readonly<{ current: boolean; now: number }>
export type ProjectedModelFunding =
  | Extract<ApiModelFundingView, { state: 'ready' }>
  | Readonly<{
      state: 'blocked'
      reasonCode: Exclude<ModelReadinessReasonCode, 'READY'>
      remedy: ModelReadinessRemedy
    }>

const credentialRemedy = {
  action: 'manage_credentials',
  message: 'Choose a connection with a valid credential in workspace settings.',
} as const
const grantRemedy = {
  action: 'review_workspace_access',
  message: 'Review model connection access for this workspace.',
} as const
const targetRemedy = {
  action: 'choose_compatible_target',
  message: 'Choose a model compatible with this runtime and location.',
} as const
const remedies = {
  CONNECTION_MISSING: {
    action: 'choose_model_connection',
    message: 'Choose a model connection in workspace settings.',
  },
  CONNECTION_REVOKED: {
    action: 'choose_model_connection',
    message: 'Choose another model connection in workspace settings.',
  },
  CREDENTIAL_MISSING: credentialRemedy,
  CREDENTIAL_EXPIRED: credentialRemedy,
  CREDENTIAL_REVOKED: credentialRemedy,
  CREDENTIAL_REVISION_CHANGED: {
    action: 'refresh_selection',
    message: 'Refresh the selection to use the current credential.',
  },
  WORKSPACE_GRANT_EXPIRED: grantRemedy,
  WORKSPACE_GRANT_REVOKED: grantRemedy,
  QUOTA_EXHAUSTED: {
    action: 'review_provider_quota',
    message: 'Review provider quota or choose another connection.',
  },
  INCOMPATIBLE_HARNESS: targetRemedy,
  INCOMPATIBLE_LOCATION: targetRemedy,
  AUTH_MODE_UNSUPPORTED: {
    action: 'choose_supported_auth',
    message: 'Choose authentication supported by this runtime.',
  },
  PROVIDER_POLICY_DENIED: {
    action: 'review_provider_policy',
    message: 'Review workspace provider policy or choose an allowed connection.',
  },
  MODEL_UNAVAILABLE: {
    action: 'choose_available_model',
    message: 'Choose an available model for this connection.',
  },
  SELECTION_CHANGED: {
    action: 'refresh_selection',
    message: 'Refresh the model selection before trying again.',
  },
  READINESS_UNAVAILABLE: {
    action: 'retry_readiness',
    message: 'Model readiness could not be verified. Refresh and try again.',
  },
} as const satisfies Record<Exclude<ModelReadinessReasonCode, 'READY'>, ModelReadinessRemedy>

const readinessReasonCodes: ReadonlySet<string> = new Set(MODEL_READINESS_REASON_CODES)

function reasonCode(value: unknown): ModelReadinessReasonCode {
  return typeof value === 'string' && readinessReasonCodes.has(value)
    ? (value as ModelReadinessReasonCode)
    : 'READINESS_UNAVAILABLE'
}

/** Never render arbitrary upstream remedy copy or provider error text. */
export function modelReadinessRemedy(reason: unknown): ModelReadinessRemedy | null {
  const code = reasonCode(reason)
  return code === 'READY' ? null : { ...remedies[code] }
}

/** Whether a model's readiness qualifies, without allocating its projected remedy copy. */
export function modelReadinessReady(value: unknown): boolean {
  const assessment = record(value)
  return (
    assessment !== null &&
    assessment.ready === true &&
    reasonCode(assessment.reasonCode) === 'READY'
  )
}

export function projectModelReadiness(value: unknown): ProjectedModelReadiness {
  const assessment = record(value)
  const code = reasonCode(assessment?.reasonCode)
  if (
    !assessment ||
    typeof assessment.ready !== 'boolean' ||
    assessment.ready !== (code === 'READY')
  )
    return {
      ready: false,
      reasonCode: 'READINESS_UNAVAILABLE',
      remedy: { ...remedies.READINESS_UNAVAILABLE },
    }
  return {
    ready: assessment.ready,
    reasonCode: code,
    remedy: code === 'READY' ? null : { ...remedies[code] },
  }
}

const sameModelChoice = (left: ApiModelChoice, right: ApiModelChoice) =>
  left.connectionRef === right.connectionRef && left.providerModel === right.providerModel

/**
 * Whether Subtasks (the child role) follow the lead. The control plane funds a child only from a
 * concrete child default (`override ?? defaults.child`), so following is stored as the lead's
 * choice copied into the child role, and a lead change moves it along.
 *
 * `pinned` is the Subtasks model picked on purpose (see `subtasks-model-pin`). While the saved
 * Subtasks default is still that model, Subtasks are pinned even when the lead uses the same model,
 * so a later lead change never overwrites it. Without a matching pin, Subtasks follow when no child
 * default is saved or the saved one is the lead's own model.
 */
export function subtasksFollowLead(
  saved: ApiWorkspaceModelDefaults | null | undefined,
  pinned?: ApiModelChoice | null
): boolean {
  if (!saved?.child) return true
  if (pinned && pinned.providerModel === saved.child.providerModel) return false
  return Boolean(saved.lead && sameModelChoice(saved.child, saved.lead))
}

/**
 * The role choices to save when one role's default changes. The saved choices of the other
 * roles are kept. The lead delegates to children only when a child default exists, so a lead
 * change also moves Subtasks while Subtasks follow the lead (see `subtasksFollowLead`); a pinned
 * Subtasks model is never replaced.
 */
export function modelDefaultsChoices(
  saved: ApiWorkspaceModelDefaults | null | undefined,
  role: ApiModelRole,
  choice: ApiModelChoice,
  pinned?: ApiModelChoice | null
): Partial<Record<ApiModelRole, ApiModelChoice>> {
  return {
    ...(saved?.lead ? { lead: saved.lead } : {}),
    ...(saved?.child ? { child: saved.child } : {}),
    ...(saved?.direct ? { direct: saved.direct } : {}),
    [role]: choice,
    ...(role === 'lead' && subtasksFollowLead(saved, pinned) ? { child: choice } : {}),
  }
}

/** An explicit override replaces only this role; an invalid override cannot fall back. */
export function roleModelChoice(
  defaults: ApiWorkspaceModelDefaults | null | undefined,
  role: ApiModelRole,
  explicitOverride?: ApiModelChoice | null
): ApiModelChoice | null {
  if (!enumValue(role, ['lead', 'child', 'direct'])) return null
  if (explicitOverride !== undefined) return modelChoice(explicitOverride)
  if (!defaults || !revision(defaults.revision, true)) return null
  return modelChoice(defaults[role])
}

/** Eligible models come only from this exact current target's metadata listing. */
export function projectSelectableModels(value: unknown): readonly SelectableModel[] {
  const response = record(value)
  if (
    !response ||
    response.availability !== 'available' ||
    typeof response.canManage !== 'boolean' ||
    !executionTarget(response.target) ||
    !Array.isArray(response.connections)
  )
    return []
  const seenRefs = new Set<unknown>()
  const duplicateRefs = new Set<unknown>()
  for (const entry of response.connections) {
    const ref = record(entry)?.connectionRef
    if (seenRefs.has(ref)) duplicateRefs.add(ref)
    else seenRefs.add(ref)
  }
  const selectable: SelectableModel[] = []
  for (const entry of response.connections) {
    const connection = record(entry)
    if (!connection) continue
    const ref = connection.connectionRef
    if (
      !connectionRef(ref) ||
      duplicateRefs.has(ref) ||
      !revision(connection.revision) ||
      connection.status !== 'active' ||
      !text(connection.provider) ||
      !text(connection.accountRef) ||
      !enumValue(connection.authKind, authKinds) ||
      !enumValue(connection.fundingSource, fundingSources) ||
      !Array.isArray(connection.models)
    )
      continue
    const seenModels = new Set<unknown>()
    const duplicateModels = new Set<unknown>()
    for (const item of connection.models) {
      const providerModel = record(item)?.providerModel
      if (seenModels.has(providerModel)) duplicateModels.add(providerModel)
      else seenModels.add(providerModel)
    }
    const provider = connection.provider
    const accountRef = connection.accountRef
    const authKind = connection.authKind
    const fundingSource = connection.fundingSource
    for (const item of connection.models) {
      const model = record(item)
      if (!model) continue
      const providerModel = model.providerModel
      if (
        !text(providerModel) ||
        duplicateModels.has(providerModel) ||
        !modelReadinessReady(model.readiness)
      )
        continue
      const costLatency = projectCostLatency(model.costLatency)
      const thinkingLevels = thinkingLevelsProjection(model.thinkingLevels)
      selectable.push({
        choice: { connectionRef: ref, providerModel },
        provider,
        accountRef,
        authKind,
        fundingSource,
        ...(costLatency ? { costLatency } : {}),
        ...(thinkingLevels ? { thinkingLevels } : {}),
      })
    }
  }
  return selectable
}

const costLatencyKeys = [
  'priceMicrosPerMillionTokens',
  'latencyMs',
  'latencySource',
  'qualityTier',
] as const
const modelChoiceKeys = ['connectionRef', 'providerModel'] as const
const modelChoiceThinkingKeys = ['connectionRef', 'providerModel', 'thinkingLevel'] as const

/** Ranking input only: a row that is not exactly the agreed shape is left out, never repaired. */
function projectCostLatency(value: unknown): ApiModelCostLatency | undefined {
  const row = record(value)
  if (
    !row ||
    !exactKeys(row, costLatencyKeys) ||
    typeof row.priceMicrosPerMillionTokens !== 'number' ||
    !Number.isSafeInteger(row.priceMicrosPerMillionTokens) ||
    row.priceMicrosPerMillionTokens < 0 ||
    typeof row.latencyMs !== 'number' ||
    !Number.isSafeInteger(row.latencyMs) ||
    row.latencyMs < 0 ||
    row.latencyMs > 3_600_000 ||
    !enumValue(row.latencySource, ['measured', 'default'] as const) ||
    typeof row.qualityTier !== 'number' ||
    !Number.isSafeInteger(row.qualityTier) ||
    row.qualityTier < 1 ||
    row.qualityTier > 5
  )
    return undefined
  return {
    priceMicrosPerMillionTokens: row.priceMicrosPerMillionTokens,
    latencyMs: row.latencyMs,
    latencySource: row.latencySource,
    qualityTier: row.qualityTier,
  }
}

export function projectRoleModel(
  connections: unknown,
  defaults: ApiWorkspaceModelDefaults | null | undefined,
  role: ApiModelRole,
  explicitOverride?: ApiModelChoice | null
): SelectableModel | null {
  const choice = roleModelChoice(defaults, role, explicitOverride)
  if (!choice) return null
  return (
    projectSelectableModels(connections).find(
      (model) =>
        model.choice.connectionRef === choice.connectionRef &&
        model.choice.providerModel === choice.providerModel
    ) ?? null
  )
}

/**
 * The ready model a picked choice runs on now: the choice itself, or, when its connection was
 * replaced (a new key for the provider registers a new connection and revokes the old one), the
 * same model on the provider's one connection that is paid the same way. Null when neither is
 * ready: a pick is never moved to another model, provider or payer.
 */
export function pickedModel(connections: unknown, choice: ApiModelChoice): SelectableModel | null {
  const models = projectSelectableModels(connections)
  const exact = models.find((model) => sameModelChoice(model.choice, choice))
  if (exact) return exact
  const listed = record(connections)?.connections
  const old = (Array.isArray(listed) ? listed : [])
    .map(record)
    .find((entry) => entry?.connectionRef === choice.connectionRef)
  if (old?.status !== 'revoked') return null
  const same = models.filter(
    (model) =>
      model.choice.providerModel === choice.providerModel &&
      model.provider === old.provider &&
      model.fundingSource === old.fundingSource
  )
  return same.length === 1 ? same[0]! : null
}

/** Why a picked model that is not ready here cannot run, for its row in a model menu. */
export function pickedModelProblem(
  connections: Pick<ApiModelConnectionsResponse, 'connections'> | undefined,
  choice: ApiModelChoice
): string {
  if (!connections) return 'Checking models'
  const connection = connections.connections.find(
    (item) => item.connectionRef === choice.connectionRef && item.status === 'active'
  )
  const model = connection?.models.find((item) => item.providerModel === choice.providerModel)
  return (
    (model && projectModelReadiness(model.readiness).remedy?.message) ??
    'This model is no longer offered. Pick another model.'
  )
}

/** Ready funding is an exact, fresh execution view, never an account-to-payer inference. */
export function projectModelFunding(
  value: unknown,
  scope: ModelFundingScope,
  freshness: ModelFundingFreshness
): ProjectedModelFunding {
  const view = record(value)
  if (freshness.current !== true || !Number.isFinite(freshness.now) || freshness.now < 0 || !view)
    return blockedFunding()
  if (
    view.schemaVersion !== 'model-funding-display/v1' ||
    !exactKeys(scope, [
      'workspaceId',
      'executionId',
      'attemptId',
      'selectionRef',
      'selectionRevision',
    ]) ||
    !text(scope.workspaceId) ||
    !text(scope.executionId) ||
    !text(scope.attemptId) ||
    !selectionRef(scope.selectionRef) ||
    !revision(scope.selectionRevision)
  )
    return blockedFunding()
  for (const key of [
    'workspaceId',
    'executionId',
    'attemptId',
    'selectionRef',
    'selectionRevision',
  ] as const)
    if (view[key] !== scope[key]) return blockedFunding('SELECTION_CHANGED')
  if (view.state === 'blocked') {
    if (!exactKeys(view, [...fundingBindingKeys, 'state', 'reasonCode'])) return blockedFunding()
    return blockedFunding(view.reasonCode)
  }
  const owner = record(view.fundingOwner)
  if (
    view.state !== 'ready' ||
    !exactKeys(view, [
      ...fundingBindingKeys,
      'state',
      'provider',
      'providerModel',
      'accountRef',
      'authKind',
      'fundingSource',
      'fundingOwner',
      'authorityRevision',
      'expiresAt',
    ]) ||
    !text(view.provider) ||
    !text(view.providerModel) ||
    !text(view.accountRef) ||
    !enumValue(view.authKind, authKinds) ||
    !enumValue(view.fundingSource, fundingSources) ||
    !revision(view.authorityRevision) ||
    !text(view.expiresAt) ||
    !utcTimestamp(view.expiresAt) ||
    Date.parse(view.expiresAt) <= freshness.now ||
    !owner ||
    !exactKeys(owner, ['ownerRef', 'kind', 'displayName', 'revision']) ||
    !text(owner.ownerRef) ||
    !text(owner.displayName) ||
    !revision(owner.revision) ||
    !enumValue(owner.kind, ['provider_account', 'workspace_account', 'adea_account']) ||
    // The payer kind must agree with the funding source: bring-your-own cannot be Adea-paid.
    (view.fundingSource === 'byo_api' && owner.kind === 'adea_account')
  )
    return blockedFunding()
  return {
    schemaVersion: 'model-funding-display/v1',
    workspaceId: scope.workspaceId,
    executionId: scope.executionId,
    attemptId: scope.attemptId,
    selectionRef: scope.selectionRef,
    selectionRevision: scope.selectionRevision,
    state: 'ready',
    provider: view.provider,
    providerModel: view.providerModel,
    accountRef: view.accountRef,
    authKind: view.authKind,
    fundingSource: view.fundingSource,
    fundingOwner: {
      ownerRef: owner.ownerRef,
      kind: owner.kind,
      displayName: owner.displayName,
      revision: owner.revision,
    },
    authorityRevision: view.authorityRevision,
    expiresAt: view.expiresAt,
  }
}

const authKinds = ['api_key', 'provider_subscription', 'local_runtime'] as const
const fundingSources = ['byo_api', 'external_subscription', 'hq_managed'] as const
const fundingBindingKeys = [
  'schemaVersion',
  'workspaceId',
  'executionId',
  'attemptId',
  'selectionRef',
  'selectionRevision',
] as const

/** A named reason gets its remedy; anything unnamed stays the generic unavailable text. */
export function blockedFundingMessage(value: ProjectedModelFunding | null): string {
  return value?.state === 'blocked' && value.reasonCode !== 'READINESS_UNAVAILABLE'
    ? `Payer blocked. ${value.remedy.message}`
    : 'Payer authorization unavailable'
}

function blockedFunding(
  reason: unknown = 'READINESS_UNAVAILABLE'
): Extract<ProjectedModelFunding, { state: 'blocked' }> {
  const bounded = reasonCode(reason)
  const code = bounded === 'READY' ? 'READINESS_UNAVAILABLE' : bounded
  return { state: 'blocked', reasonCode: code, remedy: { ...remedies[code] } }
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function text(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 512 ||
    value.trim() !== value
  )
    return false
  for (let index = 0; index < value.length;) {
    const code = value.codePointAt(index)!
    if (code <= 31 || (code >= 127 && code <= 159)) return false
    index += code > 0xffff ? 2 : 1
  }
  return true
}

function revision(value: unknown, allowZero = false): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= (allowZero ? 0 : 1)
}

function enumValue<T extends string>(value: unknown, values: readonly T[]): value is T {
  return typeof value === 'string' && values.includes(value as T)
}

function connectionRef(value: unknown): value is string {
  return typeof value === 'string' && /^mconn_[a-f0-9]{32}$/.test(value)
}

function selectionRef(value: unknown): value is string {
  return typeof value === 'string' && /^msel_[a-f0-9]{32}$/.test(value)
}

function utcTimestamp(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value)) return false
  const parsed = Date.parse(value)
  return (
    Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 19) === value.slice(0, 19)
  )
}

function modelChoice(value: unknown): ApiModelChoice | null {
  const choice = record(value)
  // A saved default may name its effort too (Settings › Octy › Agent models); the model is the
  // same either way. Refusing it made "Default" read "None set yet" for a configured lead.
  const keys = choice?.thinkingLevel === undefined ? modelChoiceKeys : modelChoiceThinkingKeys
  if (
    !choice ||
    !exactKeys(choice, keys) ||
    (choice.thinkingLevel !== undefined && !thinkingLevelsProjection([choice.thinkingLevel])) ||
    !connectionRef(choice.connectionRef) ||
    !text(choice.providerModel)
  )
    return null
  return { connectionRef: choice.connectionRef, providerModel: choice.providerModel }
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value)
  if (actual.length !== keys.length) return false
  for (const key of actual) if (!keys.includes(key)) return false
  return true
}

function executionTarget(value: unknown): boolean {
  const target = record(value)
  return Boolean(
    target &&
    exactKeys(target, ['location', 'harness', 'harnessVersion', 'providerBinding']) &&
    text(target.harnessVersion) &&
    enumValue(target.location, ['local_device']) &&
    enumValue(target.harness, ['pi', 'pi_durable', 'acp']) &&
    enumValue(target.providerBinding, ['pi_model_runtime', 'pi_durable_models', 'native_harness'])
  )
}

/**
 * The level a lead turn runs at when none is picked, so the Reasoning pill always names a real one:
 * the workspace default's own level when the turn runs on that model, else Pi's default.
 */
export function leadEffortLevel(
  levels: readonly ApiModelThinkingLevel[] | undefined,
  picked: ApiModelThinkingLevel | undefined,
  workspaceLevel: ApiModelThinkingLevel | undefined
): ApiModelThinkingLevel | undefined {
  if (!levels?.length) return undefined
  if (picked && levels.includes(picked)) return picked
  if (workspaceLevel && levels.includes(workspaceLevel)) return workspaceLevel
  return defaultEffortLevel('pi', levels)
}

/**
 * What "Default" in the lead's model picker runs on: the workspace's configured lead model
 * (Settings › Octy › Agent models) when it is ready here, at a level that model offers. A turn sent
 * on "Default" asks for exactly this model and level, as a picked model does, instead of leaving
 * the machine to choose (Dec 21 walk: Default turns were refused at prepare while the same model
 * picked by hand ran). Null when no default is configured or it is not ready on this target.
 */
export function leadDefaultChoice(
  connections: unknown,
  defaults: ApiWorkspaceModelDefaults | null | undefined
): ApiModelChoice | null {
  const model = projectRoleModel(connections, defaults, 'lead')
  if (!model) return null
  const level = leadEffortLevel(model.thinkingLevels, undefined, defaults?.lead?.thinkingLevel)
  const { choice } = model
  return {
    connectionRef: choice.connectionRef,
    providerModel: choice.providerModel,
    ...(level ? { thinkingLevel: level } : {}),
  }
}
