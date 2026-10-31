import type {
  ApiModelConnectionsResponse,
  ApiModelDefaultsResponse,
  ApiModelDefaultsSetInput,
  ApiModelExecutionTarget,
  ApiModelFundingBinding,
  ApiModelFundingView,
  ApiModelSelection,
  ApiModelSelectionResolveInput,
  ApiModelConnectionCreateInput,
  ApiModelConnectionRevokeInput,
  ApiModelConnectionResponse,
} from '@adea-ai/api-client/model-connections'
import {
  ControlPlaneProxyError,
  commandEnvelope,
  isRecord,
  readEnvelope,
  scopedAdminCredential,
  type AdminCorrelation,
  type ControlPlaneHopDependencies,
} from './control-plane-client'
import {
  installedModelMetadataPort,
  type ModelMetadataMethod,
  type ModelMetadataPort,
} from './model-connections-sdk'
import {
  connectionProjection,
  defaultsProjection,
  projectModelSelectionFunding,
  selectionProjection,
} from '@adea-ai/api-client/model-projections'

export type ModelMetadataDependencies = ControlPlaneHopDependencies &
  Readonly<{
    /** Trusted host composition; browser requests cannot qualify a target. */
    target?: () => ApiModelExecutionTarget | null
    port?: ModelMetadataPort
  }>

const OPERATIONS = {
  createModelConnection: 'model-connections.create',
  revokeModelConnection: 'model-connections.revoke',
  listModelConnections: 'model-connections.list',
  getModelDefaults: 'model-defaults.get',
  setModelDefaults: 'model-defaults.set',
  resolveModelSelection: 'model-selection.resolve',
  getModelSelectionFunding: 'model-selection.funding.get',
} as const

/** All returned objects are allow-listed product projections, never SDK/provider objects. */
export function createWorkspaceModelMetadataAdapter(
  workspaceId: string,
  canManage: boolean,
  correlation: AdminCorrelation,
  dependencies: ModelMetadataDependencies
) {
  const port = dependencies.port ?? installedModelMetadataPort
  const target = dependencies.target?.() ?? null
  const available = port.supported && target !== null

  async function call(method: ModelMetadataMethod, payload: Record<string, unknown>, key?: string) {
    if (!available) throw unavailable()
    const credential = await scopedAdminCredential(
      [key ? 'credential:write' : 'credential:read'],
      dependencies
    )
    const now = dependencies.now?.() ?? Date.now()
    const operation = OPERATIONS[method]
    const body = key
      ? commandEnvelope(credential, correlation, { operation, payload, idempotencyKey: key, now })
      : readEnvelope(credential, correlation, operation, payload, now)
    const response = await port.invoke(method, credential, body, dependencies)
    if (
      !isRecord(response) ||
      response.requestId !== correlation.requestId ||
      !isRecord(response.correlation) ||
      response.correlation.traceId !== correlation.traceId ||
      !isRecord(response.data)
    )
      throw unavailable()
    return {
      data: response.data,
      controlPlaneWorkspaceId: credential.workspaceId,
      now: dependencies.now?.() ?? Date.now(),
    }
  }

  return {
    async create(input: ApiModelConnectionCreateInput): Promise<ApiModelConnectionResponse> {
      const { idempotencyKey, ...payload } = input
      const result = await call('createModelConnection', payload, idempotencyKey)
      const connection = connectionProjection(
        { connection: result.data.connection, models: [] },
        result.controlPlaneWorkspaceId
      )
      if (connection.status !== 'active') throw unavailable()
      return { connection }
    },
    async revoke(input: ApiModelConnectionRevokeInput): Promise<ApiModelConnectionResponse> {
      const { idempotencyKey, ...payload } = input
      const result = await call('revokeModelConnection', payload, idempotencyKey)
      const connection = connectionProjection(
        { connection: result.data.connection, models: [] },
        result.controlPlaneWorkspaceId
      )
      if (connection.connectionRef !== input.connectionRef || connection.status !== 'revoked')
        throw unavailable()
      return { connection }
    },
    async list(): Promise<ApiModelConnectionsResponse> {
      if (!available)
        return { availability: 'unavailable', target: null, connections: [], canManage }
      const result = await call('listModelConnections', { target })
      if (!Array.isArray(result.data.connections) || result.data.connections.length > 128)
        throw unavailable()
      return {
        availability: 'available',
        target,
        canManage,
        connections: result.data.connections.map((entry) =>
          connectionProjection(entry, result.controlPlaneWorkspaceId)
        ),
      }
    },
    async getDefaults(): Promise<ApiModelDefaultsResponse> {
      if (!available) return { availability: 'unavailable', defaults: null, canManage }
      const result = await call('getModelDefaults', {})
      return {
        availability: 'available',
        canManage,
        defaults: defaultsProjection(result.data.defaults, result.controlPlaneWorkspaceId),
      }
    },
    async setDefaults(input: ApiModelDefaultsSetInput): Promise<ApiModelDefaultsResponse> {
      const { idempotencyKey, ...payload } = input
      const result = await call('setModelDefaults', payload, idempotencyKey)
      if (result.data.defaults === null) throw unavailable()
      return {
        availability: 'available',
        canManage,
        defaults: defaultsProjection(result.data.defaults, result.controlPlaneWorkspaceId),
      }
    },
    async resolve(input: ApiModelSelectionResolveInput): Promise<ApiModelSelection> {
      const result = await call('resolveModelSelection', { ...input, target })
      const selection = selectionProjection(
        result.data.selection,
        result.controlPlaneWorkspaceId,
        target!
      )
      if (
        input.override &&
        (selection.connectionRef !== input.override.connectionRef ||
          selection.providerModel !== input.override.providerModel)
      )
        throw unavailable()
      return selection
    },
    async funding(binding: ApiModelFundingBinding): Promise<ApiModelFundingView> {
      const result = await call('getModelSelectionFunding', { ...binding })
      return projectModelSelectionFunding(
        result.data.funding,
        workspaceId,
        result.controlPlaneWorkspaceId,
        binding,
        result.now
      )
    },
  }
}

function unavailable() {
  return new ControlPlaneProxyError('READINESS_UNAVAILABLE', 'Model metadata is unavailable')
}
