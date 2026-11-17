import type {
  AgentHqModelConnectionsClient,
  ApiModelConnectionCreateInput,
  ApiModelConnectionRevokeInput,
  ApiModelDefaultsSetInput,
} from './model-connections.js'
import {
  connectionProjection,
  defaultsProjection,
  ModelMetadataUnavailable,
  modelReadiness,
  PI_DURABLE_MODEL_TARGET,
  projectModelSelectionFunding,
  selectionProjection,
} from './model-projections.js'
import { RelayLeadError, relayControlCalls, type RelayControlOptions } from './relay-lead.js'

const MODELS = '/v1/model-connections'

/** The machine's answer data; a refusal keeps only its readiness reason. */
async function answer(call: () => Promise<{ data: Record<string, unknown> }>) {
  try {
    return (await call()).data
  } catch (error) {
    if (error instanceof RelayLeadError && error.answer)
      throw new ModelMetadataUnavailable(
        modelReadiness({ ready: false, reasonCode: error.code }).reasonCode
      )
    throw new ModelMetadataUnavailable()
  }
}

/**
 * The workspace's model connections, read and changed on its machine over the device relay. The
 * machine holds the provider keys; this session sees only the product projections of its answers,
 * and Adea carries the sealed envelopes without reading them.
 */
export function createRelayModelConnections(
  options: RelayControlOptions & {
    /** The Adea workspace the projections are for. */
    adeaWorkspaceId: string
    /** Whether this member may change the workspace's connections and defaults. */
    canManage: boolean
  }
): AgentHqModelConnectionsClient {
  const { read, command } = relayControlCalls(options)
  const now = options.now ?? Date.now
  const target = PI_DURABLE_MODEL_TARGET

  function forWorkspace(workspaceId: string) {
    if (workspaceId !== options.adeaWorkspaceId) throw new ModelMetadataUnavailable()
  }

  function change(
    path: string,
    operation: string,
    { idempotencyKey, ...payload }: { idempotencyKey: string } & Record<string, unknown>
  ) {
    return answer(() => command(`${MODELS}/${path}`, operation, payload, idempotencyKey))
  }

  return {
    async createModelConnection(workspaceId, input: ApiModelConnectionCreateInput) {
      forWorkspace(workspaceId)
      const data = await change('create', 'model-connections.create', { ...input })
      const connection = connectionProjection(
        { connection: data.connection, models: [] },
        options.workspaceId
      )
      if (connection.status !== 'active') throw new ModelMetadataUnavailable()
      return { connection }
    },
    async revokeModelConnection(workspaceId, input: ApiModelConnectionRevokeInput) {
      forWorkspace(workspaceId)
      const data = await change('revoke', 'model-connections.revoke', { ...input })
      const connection = connectionProjection(
        { connection: data.connection, models: [] },
        options.workspaceId
      )
      if (connection.connectionRef !== input.connectionRef || connection.status !== 'revoked')
        throw new ModelMetadataUnavailable()
      return { connection }
    },
    async listModelConnections(workspaceId) {
      forWorkspace(workspaceId)
      const data = await answer(() => read(`${MODELS}/list`, 'model-connections.list', { target }))
      if (!Array.isArray(data.connections) || data.connections.length > 128)
        throw new ModelMetadataUnavailable()
      return {
        availability: 'available',
        target,
        canManage: options.canManage,
        connections: data.connections.map((entry) =>
          connectionProjection(entry, options.workspaceId)
        ),
      }
    },
    async getWorkspaceModelDefaults(workspaceId) {
      forWorkspace(workspaceId)
      const data = await answer(() => read(`${MODELS}/defaults/get`, 'model-defaults.get', {}))
      return {
        availability: 'available',
        canManage: options.canManage,
        defaults: defaultsProjection(data.defaults, options.workspaceId),
      }
    },
    async setWorkspaceModelDefaults(workspaceId, input: ApiModelDefaultsSetInput) {
      forWorkspace(workspaceId)
      const data = await change('defaults/set', 'model-defaults.set', { ...input })
      if (data.defaults === null) throw new ModelMetadataUnavailable()
      return {
        availability: 'available',
        canManage: options.canManage,
        defaults: defaultsProjection(data.defaults, options.workspaceId),
      }
    },
    async resolveWorkspaceModelSelection(workspaceId, input) {
      forWorkspace(workspaceId)
      const data = await answer(() =>
        read(`${MODELS}/selection/resolve`, 'model-selection.resolve', { ...input, target })
      )
      const selection = selectionProjection(data.selection, options.workspaceId, target)
      if (
        input.override &&
        (selection.connectionRef !== input.override.connectionRef ||
          selection.providerModel !== input.override.providerModel ||
          selection.thinkingLevel !== input.override.thinkingLevel)
      )
        throw new ModelMetadataUnavailable()
      return { selection }
    },
    async getModelSelectionFunding(workspaceId, binding) {
      forWorkspace(workspaceId)
      const data = await answer(() =>
        read(`${MODELS}/selection/funding/get`, 'model-selection.funding.get', { ...binding })
      )
      return {
        funding: projectModelSelectionFunding(
          data.funding,
          options.adeaWorkspaceId,
          options.workspaceId,
          binding,
          now()
        ),
      }
    },
  }
}
