/**
 * The Adea-side consumer types for control-plane#558 decision-resolution v1.1.
 *
 * This module deliberately contains no resolver or selection policy. The
 * Control Plane selects the launch plan; the composer only submits the request
 * (Auto, or Customize with its pins) and presents the response. Host code
 * supplies the transport and the adapter from the logical harness selection to
 * a local installation. Every runtime is the Local composition on the user's
 * own machine: their desktop or a VPS they run it on.
 */

export const DECISION_RESOLUTION_CONTRACT_VERSION = Object.freeze({ major: 1, minor: 1 })

/** Consumer `Mode`: Auto resolves everything and refuses pins; Customize honors them. */
export type DecisionMode = 'auto' | 'customize'

export type ResolutionSource =
  | 'explicit-pin'
  | 'project-default'
  | 'profile-default'
  | 'policy-default'

export type SandboxResolution = Readonly<{
  mode: 'none' | 'managed'
  effectiveCapabilities: readonly string[]
}>

export type DelegationResolution = Readonly<{
  fanOut: 'none' | 'bounded'
  maxChildren?: number
  promotion: 'review-required' | 'auto-eligible'
}>

/**
 * The delegation a resolution carries: children run as the parent's Control
 * Plane identity, on the parent's runtime, inside the parent's capabilities.
 */
export type ResolvedDelegation = DelegationResolution &
  Readonly<{
    identity: Readonly<{ servicePrincipalId: string; workspaceId: string; projectId?: string }>
    childCeiling: Readonly<{ runtimeDefinitionId: string; capabilityNames: readonly string[] }>
  }>

export type DecisionPins = Readonly<{
  harness?: Readonly<{ harnessId: string }>
  model?: Readonly<{ modelId: string }>
  skills?: Readonly<{ skillVersionIds: readonly string[] }>
  capabilities?: Readonly<{ capabilityNames: readonly string[] }>
  runtime?: Readonly<{ runtimeDefinitionId: string }>
  sandbox?: SandboxResolution
  contextPackage?: Readonly<{
    mode: 'none' | 'existing' | 'author'
    contextPackageId?: string
  }>
  delegation?: DelegationResolution
}>

export type RuntimeHost = 'desktop' | 'vps'

export type AvailableRuntime = Readonly<{
  runtimeDefinitionId: string
  kind: 'local'
  host: RuntimeHost
  transport: 'direct-local'
  harnessIds: readonly string[]
  capabilities: readonly string[]
}>

export type AvailableSkill = Readonly<{
  skillVersionId: string
  requiredCapabilities: readonly string[]
}>

export type ModelAccessEntitlement = 'byok' | 'provisioned' | 'free-tier' | 'none'

export type DecisionResolutionRequest = Readonly<{
  contractVersion: Readonly<{ major: 1; minor: number }>
  caller: Readonly<{ servicePrincipalId: string }>
  requestId: string
  workspaceId: string
  projectId?: string
  correlation: Readonly<{
    traceId: string
    causationCommandId?: string
    parentEventId?: string
  }>
  requestedAt: string
  objective: string
  mode?: DecisionMode
  agentProfile: Readonly<{
    profileId: string
    profileVersionId?: string
  }>
  availableRuntimes: readonly AvailableRuntime[]
  entitlements: Readonly<{
    modelAccess: ModelAccessEntitlement
    grantedCapabilityNames: readonly string[]
  }>
  requiredCapabilities: readonly string[]
  availableSkills?: readonly AvailableSkill[]
  costLatencyPreference: 'cost' | 'balanced' | 'latency'
  projectDefaults: DecisionPins
  profileDefaults: DecisionPins
  explicitPins: DecisionPins
}>

export const DECISION_RESOLUTION_DIAGNOSTICS = Object.freeze([
  'UNSUPPORTED_RUNTIME_PIN',
  'MODEL_ACCESS_NOT_ENTITLED',
  'NO_DEFAULT_MODEL',
  'CAPABILITY_BEYOND_GRANT',
  'HARNESS_UNAVAILABLE_ON_PINNED_RUNTIME',
  'NO_COMPATIBLE_RUNTIME',
  'CONTEXT_PACKAGE_PIN_MISMATCH',
  'AUTO_MODE_EXPLICIT_PIN',
  'SKILL_UNAVAILABLE',
  'SKILL_BEYOND_CAPABILITIES',
  'DELEGATION_BEYOND_POLICY',
  'HARNESS_MAP_MODEL_ABSENT',
  'HARNESS_MAP_MODEL_UNMAPPED',
  'HARNESS_MAP_CONFLICTS_WITH_PIN',
] as const)

export type DecisionResolutionDiagnostic = (typeof DECISION_RESOLUTION_DIAGNOSTICS)[number]

export function isDecisionResolutionDiagnostic(
  value: unknown
): value is DecisionResolutionDiagnostic {
  return (DECISION_RESOLUTION_DIAGNOSTICS as readonly unknown[]).includes(value)
}

/**
 * Fail-closed denial codes (contract v1.2) the Control Plane returns only as a
 * 422 from /v1/decisions/resolve, never inside a resolution's `diagnostics`.
 * Kept apart so a response carrying one is still rejected as malformed.
 */
export const DECISION_RESOLUTION_DENIAL_ONLY_CODES = Object.freeze([
  'REQUIRED_CAPABILITY_NOT_RESOLVED',
  'SANDBOX_PIN_MISMATCH',
] as const)

export type DecisionResolutionDenial =
  | DecisionResolutionDiagnostic
  | (typeof DECISION_RESOLUTION_DENIAL_ONLY_CODES)[number]

export function isDecisionResolutionDenial(value: unknown): value is DecisionResolutionDenial {
  return (
    isDecisionResolutionDiagnostic(value) ||
    (DECISION_RESOLUTION_DENIAL_ONLY_CODES as readonly unknown[]).includes(value)
  )
}

export type ResolvedOutput = Readonly<{
  source: ResolutionSource
  value: unknown
}>

export type DecisionLayerResolution = Readonly<{
  schemaVersion: number
  requestId: string
  workspaceId: string
  contractVersion: Readonly<{ major: 1; minor: number }>
  resolvedAt: string
  mode: DecisionMode
  resolution: Readonly<{
    harness: Readonly<{ harnessId: string }>
    model: Readonly<{ modelId: string } | { withheld: DecisionResolutionDiagnostic }>
    skills: Readonly<{ skillVersionIds: readonly string[] }>
    capabilities: Readonly<{ capabilityNames: readonly string[] }>
    runtime: AvailableRuntime
    sandbox: SandboxResolution
    contextPackage: Readonly<{
      mode: 'none' | 'existing' | 'author'
      contextPackageId?: string
    }>
    delegation: ResolvedDelegation
  }>
  trace: Readonly<Record<string, ResolvedOutput>>
  diagnostics: readonly DecisionResolutionDiagnostic[]
  resolutionDigest: string
}>

export type DecisionLayerClient = Readonly<{
  resolve(request: DecisionResolutionRequest): Promise<unknown>
}>

export type DecisionLayerStatus = 'auth_required' | 'unavailable'

export type DecisionLayerFailure = Readonly<{
  kind: 'failure'
  status: DecisionLayerStatus
  action: 'sign_in' | 'retry'
  message: string
  diagnostics?: readonly DecisionResolutionDenial[]
}>

export type DecisionLayerOutcome =
  | Readonly<{ kind: 'resolved'; resolution: DecisionLayerResolution }>
  | DecisionLayerFailure

export class DecisionLayerProtocolError extends Error {
  readonly status: DecisionLayerStatus = 'unavailable'

  constructor(message: string) {
    super(message)
    this.name = 'DecisionLayerProtocolError'
  }
}

/** The Control Plane denied the request with one typed diagnostic. */
export class DecisionLayerDeniedError extends Error {
  readonly diagnostic: DecisionResolutionDenial

  constructor(diagnostic: DecisionResolutionDenial) {
    super(`The Control Plane denied the launch decision: ${diagnostic}.`)
    this.name = 'DecisionLayerDeniedError'
    this.diagnostic = diagnostic
  }
}

export class DecisionLayerUnavailableError extends Error {
  readonly status: DecisionLayerStatus

  constructor(status: DecisionLayerStatus, message: string) {
    super(message)
    this.name = 'DecisionLayerUnavailableError'
    this.status = status
  }
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new DecisionLayerProtocolError('Decision layer returned a non-object response.')
  return value as Record<string, unknown>
}

function stringValue(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.length === 0)
    throw new DecisionLayerProtocolError(`Decision layer response has an invalid ${path}.`)
  return value
}

function stringArray(value: unknown, path: string): readonly string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string'))
    throw new DecisionLayerProtocolError(`Decision layer response has an invalid ${path}.`)
  return value
}

function runtime(value: unknown, path: string): AvailableRuntime {
  const item = record(value)
  stringValue(item.runtimeDefinitionId, `${path}.runtimeDefinitionId`)
  if (item.kind !== 'local')
    throw new DecisionLayerProtocolError(`Decision layer response has an invalid ${path}.kind.`)
  if (item.host !== 'desktop' && item.host !== 'vps')
    throw new DecisionLayerProtocolError(`Decision layer response has an invalid ${path}.host.`)
  if (item.transport !== 'direct-local')
    throw new DecisionLayerProtocolError(
      `Decision layer response has an invalid ${path}.transport.`
    )
  stringArray(item.harnessIds, `${path}.harnessIds`)
  stringArray(item.capabilities, `${path}.capabilities`)
  return item as AvailableRuntime
}

function diagnostics(value: unknown): readonly DecisionResolutionDiagnostic[] {
  if (!Array.isArray(value))
    throw new DecisionLayerProtocolError('Decision layer response has invalid diagnostics.')
  if (value.some((item) => !isDecisionResolutionDiagnostic(item)))
    throw new DecisionLayerProtocolError('Decision layer response has invalid diagnostics.')
  return value as DecisionResolutionDiagnostic[]
}

/** Validate the pinned CP response before exposing it to launch code. */
export function decodeDecisionLayerResolution(value: unknown): DecisionLayerResolution {
  const item = record(value)
  if (item.schemaVersion !== 1)
    throw new DecisionLayerProtocolError('Unsupported resolution schema.')
  const contract = record(item.contractVersion)
  if (contract.major !== 1 || typeof contract.minor !== 'number')
    throw new DecisionLayerProtocolError('Unsupported decision-resolution contract version.')
  stringValue(item.requestId, 'requestId')
  stringValue(item.workspaceId, 'workspaceId')
  stringValue(item.resolvedAt, 'resolvedAt')
  if (item.mode !== 'auto' && item.mode !== 'customize')
    throw new DecisionLayerProtocolError('Decision layer response has an invalid mode.')
  stringValue(item.resolutionDigest, 'resolutionDigest')
  const output = record(item.resolution)
  const harness = record(output.harness)
  stringValue(harness.harnessId, 'resolution.harness.harnessId')
  const model = record(output.model)
  if (model.modelId !== undefined) stringValue(model.modelId, 'resolution.model.modelId')
  else stringValue(model.withheld, 'resolution.model.withheld')
  const skills = record(output.skills)
  stringArray(skills.skillVersionIds, 'resolution.skills.skillVersionIds')
  const capabilities = record(output.capabilities)
  stringArray(capabilities.capabilityNames, 'resolution.capabilities.capabilityNames')
  runtime(output.runtime, 'resolution.runtime')
  record(output.sandbox)
  record(output.contextPackage)
  const delegation = record(output.delegation)
  stringValue(record(delegation.identity).servicePrincipalId, 'resolution.delegation.identity')
  const ceiling = record(delegation.childCeiling)
  stringValue(ceiling.runtimeDefinitionId, 'resolution.delegation.childCeiling.runtimeDefinitionId')
  stringArray(ceiling.capabilityNames, 'resolution.delegation.childCeiling.capabilityNames')
  diagnostics(item.diagnostics)
  const trace = record(item.trace)
  return {
    ...item,
    contractVersion: { major: 1, minor: contract.minor as number },
    resolution: output as DecisionLayerResolution['resolution'],
    trace: trace as DecisionLayerResolution['trace'],
    diagnostics: diagnostics(item.diagnostics),
  } as DecisionLayerResolution
}

function failureFrom(error: unknown): DecisionLayerFailure {
  if (error instanceof DecisionLayerDeniedError)
    return {
      kind: 'failure',
      status: 'unavailable',
      action: 'retry',
      message: error.message,
      diagnostics: [error.diagnostic],
    }
  if (error instanceof DecisionLayerUnavailableError) {
    return {
      kind: 'failure',
      status: error.status,
      action: error.status === 'auth_required' ? 'sign_in' : 'retry',
      message: error.message,
    }
  }
  return {
    kind: 'failure',
    status: 'unavailable',
    action: 'retry',
    message: error instanceof Error ? error.message : 'Decision layer is unavailable.',
  }
}

/** Submit to CP and expose only a validated response or one typed recovery. */
export async function resolveDecisionLayer(
  client: DecisionLayerClient | undefined,
  request: DecisionResolutionRequest
): Promise<DecisionLayerOutcome> {
  if (!client)
    return {
      kind: 'failure',
      status: 'unavailable',
      action: 'retry',
      message: 'Decision layer is unavailable. Retry after the Control Plane is connected.',
    }
  try {
    const resolution = decodeDecisionLayerResolution(await client.resolve(request))
    if (resolution.diagnostics.length > 0)
      return {
        kind: 'failure',
        status: 'unavailable',
        action: 'retry',
        message:
          'The Control Plane withheld a launch decision. Review the required access and retry.',
        diagnostics: resolution.diagnostics,
      }
    return { kind: 'resolved', resolution }
  } catch (error) {
    return failureFrom(error)
  }
}

/** One Control API exchange; the host owns the route to its Control Plane and the credential. */
export type DecisionLayerTransport = (
  path: '/v1/decisions/resolve',
  envelope: Readonly<Record<string, unknown>>
) => Promise<Readonly<{ status: number; body: unknown }>>

/**
 * The production client: `decision.resolve` on the Control API (control-plane
 * #558). The device's own Local composition and managed cloud serve the same
 * resolver; the host's transport decides which one answers. The envelope
 * carries the request identity and the decision inputs ride as `parameters`.
 */
export function createControlPlaneDecisionLayerClient(options: {
  transport: DecisionLayerTransport
  /** The Control API contract version the host speaks (the envelope's, not the decision's). */
  apiContractVersion: Readonly<{ major: number; minor: number }>
}): DecisionLayerClient {
  return {
    async resolve(request) {
      const {
        contractVersion: _decisionContract,
        caller,
        requestId,
        workspaceId,
        projectId,
        correlation,
        requestedAt,
        ...parameters
      } = request
      const { status, body } = await options.transport('/v1/decisions/resolve', {
        caller,
        contractVersion: options.apiContractVersion,
        requestId,
        workspaceId,
        ...(projectId !== undefined ? { projectId } : {}),
        correlation,
        operation: 'decision.resolve',
        requestedAt,
        parameters,
      })
      if (status === 200) return record(body).data
      const code =
        typeof body === 'object' && body !== null
          ? (body as { error?: { code?: unknown } }).error?.code
          : undefined
      if (status === 422 && isDecisionResolutionDenial(code))
        throw new DecisionLayerDeniedError(code)
      if (status === 401)
        throw new DecisionLayerUnavailableError('auth_required', 'Sign in to the Control Plane.')
      throw new DecisionLayerUnavailableError(
        'unavailable',
        `The Control Plane could not resolve the launch decision (${status}).`
      )
    },
  }
}
