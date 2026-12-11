import type { AgentHqApiClient } from '@adea-ai/api-client'
import { settledData, useWorkspaceBootstrapQuery } from '@adea-ai/data'
import { createMachineConnection } from './machine-connection'
import type { SelfRelaySessionService } from './platform'

/**
 * Connects the workspace's machine for a Settings page that reads it (Your machines, Octy).
 * Settings also opens from Dev view, Usage and Home, which never mount the Agent view that
 * connects it: a signed-in workspace has no local agent port, so without this its model reads
 * failed with "this workspace's machine isn't connected" and its account machines never listed.
 * It draws nothing.
 */
export function WorkspaceMachineLink(props: {
  client: AgentHqApiClient
  workspaceId: string
  selfRelaySession?: SelfRelaySessionService
}) {
  const bootstrap = useWorkspaceBootstrapQuery(props.client)
  createMachineConnection({
    client: props.client,
    workspaceId: () => props.workspaceId,
    userId: () => settledData(bootstrap)?.principal.userId,
    ...(props.selfRelaySession ? { selfRelaySession: props.selfRelaySession } : {}),
  })
  return null
}
