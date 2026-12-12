import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { AgentHqModelConnectionsClient } from '@adea-ai/api-client/model-connections'
import { settledData, useWorkspaceBootstrapQuery } from '@adea-ai/data'
import { createMemo, onCleanup } from 'solid-js'
import { createMachineConnection } from './machine-connection'
import type { SelfRelaySessionService } from './platform'

/**
 * Connects the workspace's machine for a Settings page that reads it (Your machines, Octy).
 * Settings also opens from Dev view, Usage and Home, which never mount the Agent view that
 * connects it: a signed-in workspace has no local agent port, so without this its model reads
 * failed with "this workspace's machine isn't connected" and its account machines never listed.
 * It draws nothing.
 *
 * With `thisMachineModels` (Octy on This computer), the models are also read from this computer's
 * own Pi host while no machine is connected over the relay (it is not approved yet, it chose
 * another machine that is offline, or the account is still loading), so they load whenever this
 * computer's runtime is up. A machine the relay connects still wins.
 */
export function WorkspaceMachineLink(props: {
  client: AgentHqApiClient
  workspaceId: string
  selfRelaySession?: SelfRelaySessionService
  thisMachineModels?: AgentHqModelConnectionsClient
}) {
  const bootstrap = useWorkspaceBootstrapQuery(props.client)
  // Registered while the link is built, before the page beside it reads its models (an effect
  // would only apply after those reads had already failed).
  createMemo(() => {
    const workspaceId = props.workspaceId
    const models = props.thisMachineModels
    if (!models) return
    // The release removes only this registration: a remounted page registers its own first.
    onCleanup(props.client.useThisMachineModelConnections(workspaceId, models))
  })
  createMachineConnection({
    client: props.client,
    workspaceId: () => props.workspaceId,
    userId: () => settledData(bootstrap)?.principal.userId,
    ...(props.selfRelaySession ? { selfRelaySession: props.selfRelaySession } : {}),
  })
  return null
}
