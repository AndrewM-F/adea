import type { AgentHqApiClient } from '@adea-ai/api-client'
import type {
  createRelaySession,
  RelaySessionApprovalState,
} from '@adea-ai/api-client/relay-session'

export type MachineRelaySession = ReturnType<typeof createRelaySession>
type AuthorizedSenderKeyring = Extract<RelaySessionApprovalState, { state: 'approved' }>['keyring']

/**
 * This browser's end of the device relay for one workspace. The relay modules load on first use,
 * so the encryption code stays out of the main bundle.
 */
export async function machineRelaySession(
  client: AgentHqApiClient,
  workspaceId: string
): Promise<MachineRelaySession> {
  const { createRelaySession, indexedDbRelaySessionStore } =
    await import('@adea-ai/api-client/relay-session')
  return createRelaySession({
    request: (path, init) => client.relayJson(path, init),
    workspaceId,
    store: indexedDbRelaySessionStore(workspaceId),
  })
}

/** What the person sees about this browser's relay approval, in plain words. */
export function relayApprovalCopy(state: RelaySessionApprovalState['state'] | 'unknown') {
  switch (state) {
    case 'approved':
      return 'This browser can run Octy on your machines.'
    case 'confirm_primary':
      return 'Your main machine approved this browser. Check that the code below matches the one it shows, then confirm.'
    case 'revoked':
      return 'This browser was removed on your main machine. Ask again to use it.'
    case 'pending':
      return 'Approve this browser on your main machine to run Octy here. Your messages stay end-to-end encrypted.'
    default:
      return 'Checking this browser…'
  }
}

/** The sealed device call to the workspace's main machine, which runs its turns and holds its keys. */
async function primaryMachineCall(input: {
  client: AgentHqApiClient
  workspaceId: string
  session: MachineRelaySession
  keyring: AuthorizedSenderKeyring
}) {
  const { createRelayDeviceCall } = await import('@adea-ai/api-client/relay-device-fetch')
  const { nodes } = await input.client.listRuntimeNodes(input.workspaceId)
  const machine = nodes.find(
    (node) =>
      node.pairingState === 'paired' &&
      node.controlPlaneRuntimeNodeRefId === input.keyring.primaryDeviceId
  )
  if (!machine) return null
  return createRelayDeviceCall({
    session: input.session,
    // Each call uses the newest keyring this browser trusts, so a revocation applies at once.
    keyring: async () => {
      const current = await input.session.approval()
      if (current.state !== 'approved') throw new Error('RELAY_SESSION_NOT_APPROVED')
      return current.keyring
    },
    post: (path, envelope) => input.client.relayEnvelope(path, envelope),
    workspaceId: input.workspaceId,
    runtimeNodeId: machine.id,
    deviceId: machine.controlPlaneRuntimeNodeRefId!,
  })
}

/**
 * A lead turn driven from this browser on the workspace's main machine: the sealed device call,
 * the Control Plane envelopes, and the steps that relay each signed answer to Adea.
 */
export async function machineRelayLeadTurn(input: {
  client: AgentHqApiClient
  workspaceId: string
  session: MachineRelaySession
  keyring: AuthorizedSenderKeyring
}) {
  const [call, { createRelayLeadClient }, { createRelayLeadTurn }] = await Promise.all([
    primaryMachineCall(input),
    import('@adea-ai/api-client/relay-lead'),
    import('@adea-ai/api-client/relay-lead-turn'),
  ])
  if (!call) return null
  return createRelayLeadTurn({
    request: (path, init) => input.client.relayJson(path, init),
    workspaceId: input.workspaceId,
    lead: createRelayLeadClient({ call, workspaceId: input.keyring.workspaceId }),
  })
}

/**
 * Once this browser's relay is approved, reads and changes the workspace's model connections on
 * its main machine, which holds the provider keys. Returns whether the machine now serves them.
 */
export async function connectMachineModels(input: {
  client: AgentHqApiClient
  workspaceId: string
  /** Whether this member may change the workspace's connections and defaults. */
  canManage: () => Promise<boolean>
  session?: MachineRelaySession
}): Promise<boolean> {
  const session = input.session ?? (await machineRelaySession(input.client, input.workspaceId))
  // A browser that never trusted a main machine stays quiet: no key, no request.
  const approval = (await session.pinned()) ? await session.approval() : null
  if (approval?.state !== 'approved') {
    input.client.useMachineModelConnections(input.workspaceId, null)
    return false
  }
  const [call, { createRelayModelConnections }, canManage] = await Promise.all([
    primaryMachineCall({ ...input, session, keyring: approval.keyring }),
    import('@adea-ai/api-client/relay-model-connections'),
    input.canManage(),
  ])
  input.client.useMachineModelConnections(
    input.workspaceId,
    call
      ? createRelayModelConnections({
          call,
          workspaceId: approval.keyring.workspaceId,
          adeaWorkspaceId: input.workspaceId,
          canManage,
        })
      : null
  )
  return call !== null
}
