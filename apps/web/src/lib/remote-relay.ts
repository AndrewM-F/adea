import type { AgentHqApiClient } from '@adea-ai/api-client'
import {
  chosenMachine,
  memberCanInvoke,
  publishMachineSelection,
  publishOctyHostWriter,
  subscribeMachineChoice,
} from '@adea-ai/workspace-ui/machine-selection'
import { accountSettled } from './offline/account'
import { onServerBack } from './offline/status'
import { remoteClient, remoteUserId } from './remote-client'

/** The browser's access to a workspace's machines. */
export type RemoteWorkspaceAccess = 'connected' | 'needs_approval' | 'no_machine'

type Workspace = Readonly<{ id: string; isPersonal?: boolean; canDelete?: boolean }>
type ConnectMachine = typeof import('@adea-ai/workspace-ui/machine-relay').connectMachine

/** Whether the workspace has a paired machine; when the server does not say, it may. */
async function hasMachine(client: AgentHqApiClient, workspaceId: string): Promise<boolean> {
  try {
    const { nodes } = await client.listRuntimeNodes(workspaceId)
    return nodes.some(({ pairingState }) => pairingState === 'paired')
  } catch {
    return true
  }
}

/** One route per workspace, shared by Chat and Approvals. Changing the choice fences it at once. */
export function createRemoteWorkspaceConnector(input: {
  client(): AgentHqApiClient
  chosenMachine: typeof chosenMachine
  publishMachineSelection: typeof publishMachineSelection
  connect: ConnectMachine
  /** The signed-in person, so a member without `runtime.invoke` runs on their own machine. */
  userId?: () => Promise<string | undefined>
  /** Resolves once this browser holds no other person's keys. */
  ready?: () => Promise<unknown>
}) {
  type Flight = Readonly<{
    deviceId: string | null
    result: Promise<RemoteWorkspaceAccess>
  }>
  const flights = new Map<string, Flight>()

  function invalidate(workspaceId: string) {
    if (!flights.delete(workspaceId)) return
    publishOctyHostWriter(workspaceId, null)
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
      await input.ready?.()
      const client = input.client()
      const canManage = Boolean(workspace.isPersonal || workspace.canDelete)
      const connection = await input.connect({
        client,
        workspaceId: workspace.id,
        chosenDeviceId: deviceId,
        canManage: async () => canManage,
        canInvoke: async () => {
          const userId = await input.userId?.()
          if (!userId) return undefined
          return memberCanInvoke((await client.listWorkspaceMembers(workspace.id)).members, userId)
        },
        current,
      })
      if (!current()) return 'no_machine'
      input.publishMachineSelection(workspace.id, {
        machines: connection.machines,
        choice: connection.choice,
        ...(connection.ownMachineOffered ? { ownMachineOffered: true } : {}),
      })
      // An account that never paired a machine has none that could approve this browser.
      if (!connection.historyOpens)
        return (await hasMachine(client, workspace.id)) ? 'needs_approval' : 'no_machine'
      if (!connection.choice?.machine) return 'no_machine'
      if (canManage) {
        // The standalone hosted conversation does not mount the desktop machine connection.
        // Store the choice through the same authorized workspace endpoint before retargeting.
        publishOctyHostWriter(workspace.id, async (host) => {
          const { writeOctyHost } = await import('@adea-ai/api-client/relay-machines')
          if (!current()) throw new Error('The workspace connection changed.')
          const saved = await writeOctyHost(
            (path, init) => client.relayJson(path, init),
            workspace.id,
            host
          )
          if (!current()) throw new Error('The workspace connection changed.')
          return saved.host
        })
      }
      return 'connected'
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

  /** Drops every route, so each workspace connects again to what its machines are now. */
  const invalidateAll = () => {
    for (const workspaceId of flights.keys()) invalidate(workspaceId)
  }

  return { connect, invalidate, invalidateAll }
}

const remoteConnector = createRemoteWorkspaceConnector({
  client: remoteClient,
  chosenMachine,
  publishMachineSelection,
  userId: remoteUserId,
  ready: accountSettled,
  connect: async (input) =>
    (await import('@adea-ai/workspace-ui/machine-relay')).connectMachine(input),
})
subscribeMachineChoice(remoteConnector.invalidate)

export const connectRemoteWorkspace = remoteConnector.connect
// What a workspace connected to without the server came from what is kept here.
onServerBack(remoteConnector.invalidateAll)
