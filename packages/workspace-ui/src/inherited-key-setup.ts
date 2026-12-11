// A workspace inherits this machine's provider keys (Settings › Machines › Providers): the desktop
// copies each one into the workspace's vault while the workspace has no key of its own for that
// provider. A copy still needs the workspace's models set up from it, the same setup a key added
// in Providers gets. When a surface that offers models opens, the copy run happens and each copy
// it made or replaced gets that setup once.
import type { AgentHqApiClient, ApiProviderKey } from '@adea-ai/api-client'
import { controlPlaneQueryKeys } from '@adea-ai/data/control-plane'
import { modelConnectionsQueryKeys } from '@adea-ai/data/model-connections'
import type { QueryClient } from '@tanstack/solid-query'

import {
  type ModelSetupPort,
  providerLeadMissing,
  providerSetupNeeded,
  setUpProviderModels,
} from './provider-model-setup'
import { createClientRequestId } from './request-id'
import { markWorkspaceLeadChanged } from './workspace-lead-revision'

/** Copies already set up (or tried) in this window, by workspace, credential and revision. */
const done = new Set<string>()
/** Workspaces whose copy run is under way, so several model surfaces start one run between them. */
const running = new Map<string, Promise<void>>()

/** The model calls setup needs, straight from the client (no mutation hooks). */
export function modelSetupPort(client: AgentHqApiClient, workspaceId: string): ModelSetupPort {
  return {
    inventory: () => client.listModelConnections(workspaceId),
    defaults: () => client.getWorkspaceModelDefaults(workspaceId),
    register: async (input) => (await client.createModelConnection(workspaceId, input)).connection,
    revoke: (connection, idempotencyKey) =>
      client.revokeModelConnection(workspaceId, {
        connectionRef: connection.connectionRef,
        expectedRevision: connection.revision,
        idempotencyKey,
      }),
    saveDefaults: (input) => client.setWorkspaceModelDefaults(workspaceId, input),
    requestId: createClientRequestId,
  }
}

/** The machine keys the workspace holds copies of, active and unchanged. */
export function inheritedCopies(keys: readonly ApiProviderKey[]): ApiProviderKey[] {
  return keys.filter((key) => key.source === 'machine' && key.status === 'active')
}

/**
 * Copies this machine's keys into the workspace and sets up models for each copy that needs it.
 * Quiet: a host that is not running, or a setup that stops, leaves the usual model setup line to
 * say what is missing. Resolves once both are done; true when anything changed.
 */
export function inheritMachineKeys(
  client: AgentHqApiClient,
  queryClient: QueryClient,
  workspaceId: string
): Promise<void> {
  const current = running.get(workspaceId)
  if (current) return current
  const run = inherit(client, queryClient, workspaceId).finally(() => running.delete(workspaceId))
  running.set(workspaceId, run)
  return run
}

async function inherit(client: AgentHqApiClient, queryClient: QueryClient, workspaceId: string) {
  let copies: readonly ApiProviderKey[]
  try {
    const synced = await client.syncMachineProviderKeys(workspaceId)
    // Only copies this run made or replaced: a copy whose setup stopped earlier keeps its row's
    // Set up models action, as a key added in Providers does.
    copies = synced.changed.filter((copy) => copy.status === 'active')
    if (synced.changed.length > 0)
      await queryClient.invalidateQueries({
        queryKey: controlPlaneQueryKeys.providerKeys(workspaceId),
      })
  } catch {
    return
  }
  const pending = copies.filter(
    (copy) => !done.has(`${workspaceId}:${copy.credentialId}:${copy.revision}`)
  )
  if (pending.length === 0) return
  const port = modelSetupPort(client, workspaceId)
  let changed = false
  for (const copy of pending) {
    done.add(`${workspaceId}:${copy.credentialId}:${copy.revision}`)
    try {
      const [inventory, defaults] = await Promise.all([port.inventory(), port.defaults()])
      if (inventory.availability !== 'available' || !inventory.canManage) continue
      if (
        !providerSetupNeeded(copy, inventory.connections, defaults.defaults) &&
        !providerLeadMissing(copy, inventory.connections, defaults.defaults)
      )
        continue
      await setUpProviderModels(port, copy)
      changed = true
    } catch (error) {
      console.warn('ADEA: inherited key model setup did not finish', {
        provider: copy.provider,
        reason: error instanceof Error ? error.message : 'unknown',
      })
    }
  }
  if (!changed) return
  markWorkspaceLeadChanged(workspaceId)
  await queryClient.invalidateQueries({ queryKey: modelConnectionsQueryKeys.all(workspaceId) })
}

/** For tests: forget which copies were set up. */
export function resetInheritedKeySetup() {
  done.clear()
  running.clear()
}
