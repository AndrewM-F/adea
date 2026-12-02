import type { AgentHqApiClient } from '@adea-ai/api-client'
import {
  chosenMachine,
  publishMachineSelection,
  subscribeMachineChoice,
} from '@adea-ai/workspace-ui/machine-selection'
import { remoteClient } from './remote-client'

/** The browser's access to a workspace's machines. */
export type RemoteWorkspaceAccess = 'connected' | 'needs_approval' | 'no_machine'

type Workspace = Readonly<{ id: string; isPersonal?: boolean; canDelete?: boolean }>
type ConnectMachine = typeof import('@adea-ai/workspace-ui/machine-relay').connectMachine

/** One route per workspace, shared by Chat and Approvals. Changing the choice fences it at once. */
export function createRemoteWorkspaceConnector(input: {
  client(): AgentHqApiClient
  chosenMachine: typeof chosenMachine
  publishMachineSelection: typeof publishMachineSelection
  connect: ConnectMachine
}) {
  type Flight = Readonly<{
    deviceId: string | null
    result: Promise<RemoteWorkspaceAccess>
  }>
  const flights = new Map<string, Flight>()

  function invalidate(workspaceId: string) {
    if (!flights.delete(workspaceId)) return
    const client = input.client()
    client.useMachineLeadTurns(workspaceId, null)
    client.useMachineLeadEvents(workspaceId, null)
    client.useMachineModelConnections(workspaceId, null)
  }

  function connect(workspace: Workspace): Promise<RemoteWorkspaceAccess> {
    const deviceId = input.chosenMachine(workspace.id)
    const existing = flights.get(workspace.id)
    if (existing?.deviceId === deviceId) return existing.result
    invalidate(workspace.id)

    const current = () =>
      flights.get(workspace.id) === flight && input.chosenMachine(workspace.id) === deviceId
    const result = Promise.resolve().then(async (): Promise<RemoteWorkspaceAccess> => {
      const connection = await input.connect({
        client: input.client(),
        workspaceId: workspace.id,
        chosenDeviceId: deviceId,
        canManage: async () => Boolean(workspace.isPersonal || workspace.canDelete),
        current,
      })
      if (!current()) return 'no_machine'
      input.publishMachineSelection(workspace.id, {
        machines: connection.machines,
        choice: connection.choice,
      })
      if (!connection.historyOpens) return 'needs_approval'
      return connection.choice?.machine ? 'connected' : 'no_machine'
    })
    const flight: Flight = { deviceId, result }
    flights.set(workspace.id, flight)
    void result.then(
      (access) => {
        if (current() && access !== 'connected') invalidate(workspace.id)
      },
      () => {
        if (current()) invalidate(workspace.id)
      }
    )
    return result
  }

  return { connect, invalidate }
}

const remoteConnector = createRemoteWorkspaceConnector({
  client: remoteClient,
  chosenMachine,
  publishMachineSelection,
  connect: async (input) =>
    (await import('@adea-ai/workspace-ui/machine-relay')).connectMachine(input),
})
subscribeMachineChoice(remoteConnector.invalidate)

export const connectRemoteWorkspace = remoteConnector.connect
