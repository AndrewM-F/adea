import type {
  ApiModelAuthKind,
  ApiModelChoice,
  ApiModelConnection,
  ApiModelCostLatency,
  ApiModelExecutionTarget,
  ApiModelFundingBinding,
  ApiModelFundingSource,
  ApiModelFundingView,
  ApiModelSelection,
  ApiModelThinkingLevel,
  ApiWorkspaceModelDefaults,
} from './model-connections.js'
import { API_MODEL_THINKING_LEVELS } from './model-connections.js'
import { isRecord } from './record.js'

/**
 * Allow-listed product projections of the Control Plane's model metadata. Whoever reads the
 * machine's answer, Adea or a session over the device relay, projects it here, so no SDK or
 * provider object, upstream text or credential ref reaches the product.
 */
export class ModelMetadataUnavailable extends Error {
  constructor(readonly code: ModelReadinessReasonCode = 'READINESS_UNAVAILABLE') {
    super('Model metadata is unavailable')
    this.name = 'ModelMetadataUnavailable'
  }
}

/** The one model target the Pi Durable host serves. */
export const PI_DURABLE_MODEL_TARGET: ApiModelExecutionTarget = Object.freeze({
  harness: 'pi_durable',
  harnessVersion: '1.1.0',
  location: 'local_device',
  providerBinding: 'pi_durable_models',
})

/**
 * Public, secret-free projection of model-selection/v1 readiness. Unknown or malformed
 * assessments fail closed and cannot expose upstream text, credential refs or secret material.
 */
export const MODEL_READINESS_REASON_CODES = Object.freeze([
  'READY',
  'CONNECTION_MISSING',
  'CONNECTION_REVOKED',
  'CREDENTIAL_MISSING',
  'CREDENTIAL_EXPIRED',
  'CREDENTIAL_REVOKED',
  'CREDENTIAL_REVISION_CHANGED',
  'WORKSPACE_GRANT_EXPIRED',
  'WORKSPACE_GRANT_REVOKED',
  'QUOTA_EXHAUSTED',
  'INCOMPATIBLE_HARNESS',
  'INCOMPATIBLE_LOCATION',
  'AUTH_MODE_UNSUPPORTED',
  'PROVIDER_POLICY_DENIED',
  'MODEL_UNAVAILABLE',
  'SELECTION_CHANGED',
  'READINESS_UNAVAILABLE',
] as const)

export type ModelReadinessReasonCode = (typeof MODEL_READINESS_REASON_CODES)[number]
export type ModelReadinessRemedyAction =
  | 'choose_model_connection'
  | 'manage_credentials'
  | 'review_workspace_access'
  | 'review_provider_quota'
  | 'choose_compatible_target'
  | 'choose_supported_auth'
  | 'review_provider_policy'
  | 'choose_available_model'
  | 'refresh_selection'
  | 'retry_readiness'

export type ModelReadiness = Readonly<{
  ready: boolean
  reasonCode: ModelReadinessReasonCode
  remedy: Readonly<{ action: ModelReadinessRemedyAction; message: string }> | null
}>

const REMEDIES = {
  CONNECTION_MISSING: {
    action: 'choose_model_connection',
    message: 'Choose a model connection in workspace settings.',
  },
  CONNECTION_REVOKED: {
    action: 'choose_model_connection',
    message: 'Choose another model connection in workspace settings.',
  },
  CREDENTIAL_MISSING: credentialRemedy(),
  CREDENTIAL_EXPIRED: credentialRemedy(),
  CREDENTIAL_REVOKED: credentialRemedy(),
  CREDENTIAL_REVISION_CHANGED: {
    action: 'refresh_selection',
    message: 'Refresh the model selection to use the current credential revision.',
  },
  WORKSPACE_GRANT_EXPIRED: grantRemedy(),
  WORKSPACE_GRANT_REVOKED: grantRemedy(),
  QUOTA_EXHAUSTED: {
    action: 'review_provider_quota',
    message: 'Check the provider account quota or choose another model connection.',
  },
  INCOMPATIBLE_HARNESS: targetRemedy(),
  INCOMPATIBLE_LOCATION: targetRemedy(),
  AUTH_MODE_UNSUPPORTED: {
    action: 'choose_supported_auth',
    message: 'Choose a model connection with an authentication method supported by this runtime.',
  },
  PROVIDER_POLICY_DENIED: {
    action: 'review_provider_policy',
    message: 'Review workspace provider policy or choose an allowed model connection.',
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
    message: 'Model readiness could not be verified. Try again.',
  },
} as const satisfies Record<Exclude<ModelReadinessReasonCode, 'READY'>, ModelReadiness['remedy']>

/** Accepts only the exact agreed readiness object; all other data is discarded. */
export function modelReadiness(value: unknown): ModelReadiness {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return unavailableReadiness()
  const assessment = value as Record<string, unknown>
  const keys = Object.keys(assessment)
  const reasonCode = assessment.reasonCode
  if (
    keys.length !== 2 ||
    !keys.includes('ready') ||
    !keys.includes('reasonCode') ||
    typeof assessment.ready !== 'boolean' ||
    typeof reasonCode !== 'string' ||
    !MODEL_READINESS_REASON_CODES.includes(reasonCode as ModelReadinessReasonCode) ||
    assessment.ready !== (reasonCode === 'READY')
  )
    return unavailableReadiness()
  if (reasonCode === 'READY') return { ready: true, reasonCode, remedy: null }
  const deniedReason = reasonCode as Exclude<ModelReadinessReasonCode, 'READY'>
  return { ready: false, reasonCode: deniedReason, remedy: { ...REMEDIES[deniedReason] } }
}

function unavailableReadiness(): ModelReadiness {
  return {
    ready: false,
    reasonCode: 'READINESS_UNAVAILABLE',
    remedy: { ...REMEDIES.READINESS_UNAVAILABLE },
  }
}

function credentialRemedy() {
  return {
    action: 'manage_credentials',
    message: 'Choose a model connection with a valid credential in workspace settings.',
  } as const
}

function grantRemedy() {
  return {
    action: 'review_workspace_access',
    message: 'Review model connection access for this workspace in settings.',
  } as const
}

function targetRemedy() {
  return {
    action: 'choose_compatible_target',
    message: 'Choose a model connection compatible with this runtime and location.',
  } as const
}

/**
 * Ranking input only, so a row that does not read as exactly the agreed shape is left out and the
 * model is simply placed after the ranked ones; it never makes the inventory unavailable.
 */
function costLatencyProjection(value: unknown): ApiModelCostLatency | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const row = value as Record<string, unknown>
  const { priceMicrosPerMillionTokens, latencyMs, latencySource, qualityTier } = row
  if (
    typeof priceMicrosPerMillionTokens !== 'number' ||
    !Number.isSafeInteger(priceMicrosPerMillionTokens) ||
    priceMicrosPerMillionTokens < 0 ||
    typeof latencyMs !== 'number' ||
    !Number.isSafeInteger(latencyMs) ||
    latencyMs < 0 ||
    latencyMs > 3_600_000 ||
    (latencySource !== 'measured' && latencySource !== 'default') ||
    typeof qualityTier !== 'number' ||
    !Number.isSafeInteger(qualityTier) ||
    qualityTier < 1 ||
    qualityTier > 5
  )
    return undefined
  return { priceMicrosPerMillionTokens, latencyMs, latencySource, qualityTier }
}

/** A known level, else undefined. */
export function thinkingLevel(value: unknown): ApiModelThinkingLevel | undefined {
  return API_MODEL_THINKING_LEVELS.find((level) => level === value)
}

/**
 * The levels a model offers, lowest first. Anything but a list of distinct known levels is left
 * out, so the model simply offers no effort; it never makes the inventory unavailable.
 */
export function thinkingLevelsProjection(
  value: unknown
): readonly ApiModelThinkingLevel[] | undefined {
  if (!Array.isArray(value) || value.length < 1 || value.length > API_MODEL_THINKING_LEVELS.length)
    return undefined
  const levels = value.map(thinkingLevel)
  if (levels.some((level) => level === undefined) || new Set(levels).size !== levels.length)
    return undefined
  return levels as ApiModelThinkingLevel[]
}

/** The most models of one connection. A provider that resells others' offers hundreds. */
export const MODEL_CONNECTION_MODELS_MAX = 1024

export function connectionProjection(value: unknown, workspaceId: string): ApiModelConnection {
  const entry = record(value)
  const connection = record(entry.connection)
  if (
    connection.workspaceId !== workspaceId ||
    !Array.isArray(entry.models) ||
    entry.models.length > MODEL_CONNECTION_MODELS_MAX
  )
    throw unavailable()
  const status = enumValue(connection.status, ['active', 'revoked'] as const)
  return {
    connectionRef: reference(connection.connectionRef, /^mconn_[a-f0-9]{32}$/u),
    revision: revision(connection.revision),
    provider: reference(connection.provider, /^[a-z][a-z0-9.-]{0,127}$/u),
    accountRef: reference(connection.accountRef),
    authKind: authKind(connection.authKind),
    fundingSource: fundingSource(connection.fundingSource),
    status,
    models: entry.models.map((modelValue) => {
      const model = record(modelValue)
      const readiness = modelReadiness(model.readiness)
      const costLatency = costLatencyProjection(model.costLatency)
      const thinkingLevels = thinkingLevelsProjection(model.thinkingLevels)
      // A connection revocation always dominates an inconsistent provider assessment.
      return {
        providerModel: reference(model.providerModel),
        readiness:
          status === 'revoked'
            ? modelReadiness({ ready: false, reasonCode: 'CONNECTION_REVOKED' })
            : readiness,
        ...(costLatency ? { costLatency } : {}),
        ...(thinkingLevels ? { thinkingLevels } : {}),
      }
    }),
  }
}

export function defaultsProjection(
  value: unknown,
  workspaceId: string
): ApiWorkspaceModelDefaults | null {
  if (value === null) return null
  const defaults = record(value)
  if (defaults.workspaceId !== workspaceId) throw unavailable()
  return {
    revision: revision(defaults.revision),
    ...(defaults.lead === undefined ? {} : { lead: choice(defaults.lead) }),
    ...(defaults.child === undefined ? {} : { child: choice(defaults.child) }),
    ...(defaults.direct === undefined ? {} : { direct: choice(defaults.direct) }),
  }
}

export function selectionProjection(
  value: unknown,
  workspaceId: string,
  target: ApiModelExecutionTarget
): ApiModelSelection {
  const selection = record(value)
  if (
    selection.schemaVersion !== 'model-selection/v1' ||
    selection.workspaceId !== workspaceId ||
    Object.entries(target).some(([key, expected]) => selection[key] !== expected)
  )
    throw unavailable()
  return {
    selectionRef: reference(selection.selectionRef, /^msel_[a-f0-9]{32}$/u),
    selectionRevision: revision(selection.selectionRevision),
    connectionRef: reference(selection.connectionRef, /^mconn_[a-f0-9]{32}$/u),
    provider: reference(selection.provider, /^[a-z][a-z0-9.-]{0,127}$/u),
    providerModel: reference(selection.providerModel),
    ...selectionThinkingLevel(selection.thinkingLevel),
    authKind: authKind(selection.authKind),
    fundingSource: fundingSource(selection.fundingSource),
    target: { ...target },
  }
}

/** Exact execution-bound disclosure; payer comes only from explicit authenticated owner evidence. */
export function projectModelSelectionFunding(
  value: unknown,
  adeaWorkspaceId: string,
  controlPlaneWorkspaceId: string,
  binding: ApiModelFundingBinding,
  now: number
): ApiModelFundingView {
  const funding = record(value)
  if (
    !isModelFundingBinding(binding) ||
    funding.schemaVersion !== 'model-funding-display/v1' ||
    funding.workspaceId !== controlPlaneWorkspaceId ||
    Object.entries(binding).some(([key, expected]) => funding[key] !== expected)
  )
    throw unavailable()
  const base = {
    schemaVersion: 'model-funding-display/v1' as const,
    workspaceId: adeaWorkspaceId,
    ...binding,
  }
  if (funding.state === 'blocked') {
    const readiness = modelReadiness({ ready: false, reasonCode: funding.reasonCode })
    return { ...base, state: 'blocked', reasonCode: readiness.reasonCode }
  }
  if (funding.state !== 'ready') throw unavailable()
  const owner = record(funding.fundingOwner)
  const expiresAt = text(funding.expiresAt, 64)
  const validUntil = Date.parse(expiresAt)
  if (!Number.isFinite(validUntil) || validUntil <= now)
    return { ...base, state: 'blocked', reasonCode: 'READINESS_UNAVAILABLE' }
  // Authorization/evidence refs must exist, but never leave the private projection.
  reference(funding.authorizationRef)
  reference(owner.evidenceRef)
  const source = fundingSource(funding.fundingSource)
  const ownerKind = enumValue(owner.kind, [
    'provider_account',
    'workspace_account',
    'adea_account',
  ] as const)
  // The payer kind must agree with the funding source: bring-your-own cannot be Adea-paid.
  if (source === 'byo_api' && ownerKind === 'adea_account')
    return { ...base, state: 'blocked', reasonCode: 'READINESS_UNAVAILABLE' }
  return {
    ...base,
    state: 'ready',
    provider: reference(funding.provider, /^[a-z][a-z0-9.-]{0,127}$/u),
    providerModel: text(funding.providerModel, 256),
    accountRef: reference(funding.accountRef),
    authKind: authKind(funding.authKind),
    fundingSource: fundingSource(funding.fundingSource),
    fundingOwner: {
      ownerRef: reference(owner.ownerRef),
      kind: enumValue(owner.kind, [
        'provider_account',
        'workspace_account',
        'adea_account',
      ] as const),
      displayName: text(owner.displayName, 128),
      revision: revision(owner.revision),
    },
    authorityRevision: revision(funding.authorityRevision),
    expiresAt,
  }
}

export function isModelFundingBinding(value: unknown): value is ApiModelFundingBinding {
  if (
    !isRecord(value) ||
    Object.keys(value).toSorted().join(',') !==
      'attemptId,executionId,selectionRef,selectionRevision'
  )
    return false
  return (
    typeof value.executionId === 'string' &&
    /^exe_[0-9A-HJKMNP-TV-Z]{26}$/u.test(value.executionId) &&
    typeof value.attemptId === 'string' &&
    /^att_[0-9A-HJKMNP-TV-Z]{26}$/u.test(value.attemptId) &&
    typeof value.selectionRef === 'string' &&
    /^msel_[a-f0-9]{32}$/u.test(value.selectionRef) &&
    Number.isSafeInteger(value.selectionRevision) &&
    Number(value.selectionRevision) > 0
  )
}

function selectionThinkingLevel(value: unknown): { thinkingLevel?: ApiModelThinkingLevel } {
  if (value === undefined) return {}
  const level = thinkingLevel(value)
  if (!level) throw unavailable()
  return { thinkingLevel: level }
}

export function isModelChoice(value: unknown): value is ApiModelChoice {
  return (
    isRecord(value) &&
    ['connectionRef,providerModel', 'connectionRef,providerModel,thinkingLevel'].includes(
      Object.keys(value).toSorted().join(',')
    ) &&
    (value.thinkingLevel === undefined || thinkingLevel(value.thinkingLevel) !== undefined) &&
    typeof value.connectionRef === 'string' &&
    /^mconn_[a-f0-9]{32}$/u.test(value.connectionRef) &&
    typeof value.providerModel === 'string' &&
    /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/u.test(value.providerModel)
  )
}

function choice(value: unknown): ApiModelChoice {
  if (!isModelChoice(value)) throw unavailable()
  return {
    connectionRef: value.connectionRef,
    providerModel: value.providerModel,
    ...(value.thinkingLevel ? { thinkingLevel: value.thinkingLevel } : {}),
  }
}

function record(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw unavailable()
  return value
}
function text(value: unknown, max: number): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > max) throw unavailable()
  return value
}
function reference(value: unknown, pattern = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/u): string {
  const result = text(value, 256)
  if (!pattern.test(result)) throw unavailable()
  return result
}
function revision(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) throw unavailable()
  return value
}
function enumValue<const T extends readonly string[]>(value: unknown, values: T): T[number] {
  if (typeof value !== 'string' || !values.includes(value)) throw unavailable()
  return value as T[number]
}
function authKind(value: unknown): ApiModelAuthKind {
  return enumValue(value, ['api_key', 'provider_subscription', 'local_runtime'] as const)
}
function fundingSource(value: unknown): ApiModelFundingSource {
  return enumValue(value, ['byo_api', 'external_subscription', 'hq_managed'] as const)
}
function unavailable() {
  return new ModelMetadataUnavailable()
}
