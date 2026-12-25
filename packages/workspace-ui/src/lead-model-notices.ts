import type { ApiProviderKey } from '@adea-ai/api-client'
import type {
  ApiModelConnection,
  ApiWorkspaceModelDefaults,
} from '@adea-ai/api-client/model-connections'
import { providerName } from '@adea-ai/types/model-providers'
import { providerSetupNeeded } from './provider-model-setup'
import { connectedKeys } from './providers-model'

/**
 * What the Agent models pane says about a provider whose models cannot be picked yet, read from the
 * same provider keys and model inventory the Providers pane uses:
 *
 * - `key_found`: a provider key is saved on the machine, but its models are not set up (no active
 *   connection, or one left behind by a replaced key). Review leads to its Set up models.
 * - `awaiting_models`: a connection is registered and active but the machine listed no models for
 *   it yet. Refreshing reads the inventory again.
 */
export type ProviderModelNotice =
  | Readonly<{
      kind: 'key_found'
      provider: string
      credentialId: string
      /** Copied from this computer's keys, so it is set up under Machines › Providers. */
      inherited?: boolean
      text: string
    }>
  | Readonly<{ kind: 'awaiting_models'; provider: string; text: string }>

export function providerModelNotice(input: {
  keys: readonly ApiProviderKey[] | undefined
  connections: readonly ApiModelConnection[] | undefined
  defaults: ApiWorkspaceModelDefaults | null | undefined
}): ProviderModelNotice | undefined {
  const connections = input.connections
  if (!connections) return undefined
  const found = connectedKeys(input.keys ?? []).find(
    (key) => key.status === 'active' && providerSetupNeeded(key, connections, input.defaults)
  )
  if (found) {
    const name = providerName(found.provider)
    return {
      kind: 'key_found',
      provider: found.provider,
      credentialId: found.credentialId,
      ...(found.source === 'machine' ? { inherited: true } : {}),
      text: `${name} key found. Review it to use its models.`,
    }
  }
  const empty = connections.find(
    (connection) => connection.status === 'active' && connection.models.length === 0
  )
  if (empty)
    return {
      kind: 'awaiting_models',
      provider: empty.provider,
      text: `${providerName(empty.provider)} connected. Refresh to pick its models.`,
    }
  return undefined
}
