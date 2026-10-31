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
 * Once this browser's relay is approved, runs the workspace on its main machine: lead turns and
 * their children are driven there and recorded on Adea, Octy's prompts and answers cross Adea
 * sealed, and model connections are read and changed there, where the provider keys live. Returns whether the machine now serves them.
 */
export async function connectMachine(input: {
  client: AgentHqApiClient
  workspaceId: string
  /** Whether this member may change the workspace's connections and defaults. */
  canManage: () => Promise<boolean>
  session?: MachineRelaySession
}): Promise<boolean> {
  const disconnect = () => {
    input.client.useMachineModelConnections(input.workspaceId, null)
    input.client.useMachineLeadTurns(input.workspaceId, null)
    input.client.useMachineLeadEvents(input.workspaceId, null)
    input.client.useMachineContent(input.workspaceId, null)
    return false
  }
  const session = input.session ?? (await machineRelaySession(input.client, input.workspaceId))
  // A browser that never trusted a main machine stays quiet: no key, no request.
  const approval = (await session.pinned()) ? await session.approval() : null
  if (approval?.state !== 'approved') return disconnect()
  const { keyId } = await session.identity()
  // A member approved to read history only opens sealed messages; it never commands a machine.
  if (approval.keyring.entries.find((entry) => entry.senderKeyId === keyId)?.scope === 'content') {
    const { createRelayContent } = await import('@adea-ai/api-client/relay-content')
    input.client.useMachineModelConnections(input.workspaceId, null)
    input.client.useMachineLeadTurns(input.workspaceId, null)
    input.client.useMachineContent(
      input.workspaceId,
      createRelayContent({ session, workspaceId: approval.keyring.workspaceId })
    )
    return true
  }
  const [
    call,
    { createRelayModelConnections },
    { createRelayLeadClient },
    { createRelayLeadTurn },
    { createRelayContent },
    canManage,
  ] = await Promise.all([
    primaryMachineCall({ ...input, session, keyring: approval.keyring }),
    import('@adea-ai/api-client/relay-model-connections'),
    import('@adea-ai/api-client/relay-lead'),
    import('@adea-ai/api-client/relay-lead-turn'),
    import('@adea-ai/api-client/relay-content'),
    input.canManage(),
  ])
  if (!call) return disconnect()
  const workspaceId = approval.keyring.workspaceId
  input.client.useMachineModelConnections(
    input.workspaceId,
    createRelayModelConnections({
      call,
      workspaceId,
      adeaWorkspaceId: input.workspaceId,
      canManage,
    })
  )
  // Octy prompts are sealed for the machine, and sealed messages and turn events open here.
  const content = createRelayContent({ session, workspaceId })
  const lead = createRelayLeadClient({ call, workspaceId, content })
  input.client.useMachineLeadTurns(
    input.workspaceId,
    createRelayLeadTurn({
      request: (path, init) => input.client.relayJson(path, init),
      workspaceId: input.workspaceId,
      lead,
    })
  )
  // The same client reads a turn's events and answers its questions, sealed here.
  input.client.useMachineLeadEvents(input.workspaceId, lead)
  input.client.useMachineContent(input.workspaceId, content)
  return true
}
