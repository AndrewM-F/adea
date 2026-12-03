// A Pi host's model calls, in memory, for the `adea provider` and `adea model` tests.
import type {
  AgentHqModelConnectionsClient,
  ApiModelConnection,
  ApiWorkspaceModelDefaults,
} from '@adea-ai/api-client/model-connections'

/**
 * A Pi host's model calls, in memory: a registered key offers `models`, ready. `refuse` makes
 * every call fail, as an unreachable host does.
 */
export function fakeHostModels(
  options: { models?: readonly string[]; refuse?: boolean; connections?: ApiModelConnection[] } = {}
) {
  const connections: ApiModelConnection[] = options.connections ?? []
  let defaults: ApiWorkspaceModelDefaults | null = null
  const calls: string[] = []
  const guard = (name: string) => {
    calls.push(name)
    if (options.refuse) throw new Error('unavailable')
  }
  const client: AgentHqModelConnectionsClient = {
    async createModelConnection(_workspaceId, input) {
      guard('create')
      const connectionRef = `mconn_${input.idempotencyKey.replace(/[^a-z0-9]/gi, '').slice(-24)}`
      const existing = connections.find((item) => item.connectionRef === connectionRef)
      if (existing) return { connection: existing }
      const connection: ApiModelConnection = {
        connectionRef,
        revision: 1,
        provider: 'openai',
        accountRef: 'openai-key:1',
        authKind: 'api_key',
        fundingSource: 'byo_api',
        status: 'active',
        models: (options.models ?? ['gpt-5.5']).map((providerModel) => ({
          providerModel,
          readiness: { ready: true, reasonCode: 'READY', remedy: null },
        })),
      } as ApiModelConnection
      connections.push(connection)
      return { connection }
    },
    async revokeModelConnection() {
      guard('revoke')
      throw new Error('not used')
    },
    async listModelConnections() {
      guard('list')
      return { availability: 'available', target: null, canManage: true, connections }
    },
    async getWorkspaceModelDefaults() {
      guard('defaults')
      return { availability: 'available', canManage: true, defaults }
    },
    async setWorkspaceModelDefaults(_workspaceId, input) {
      guard('set-defaults')
      if (input.expectedRevision !== (defaults?.revision ?? 0)) throw new Error('revision moved')
      const { expectedRevision, idempotencyKey: _key, ...roles } = input
      defaults = { revision: expectedRevision + 1, ...roles }
      return { availability: 'available', canManage: true, defaults }
    },
    async resolveWorkspaceModelSelection() {
      throw new Error('not used')
    },
    async getModelSelectionFunding() {
      throw new Error('not used')
    },
  }
  return { client, connections, calls, defaults: () => defaults }
}
