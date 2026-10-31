import {
  parsePiDeviceRelayPresence,
  type PiDeviceRelayPresence,
} from '@adea-ai/types/pi-device-relay'

/**
 * The person's machines that can run Octy, and which one runs the next turn. Each machine runs its
 * own Octy with its own keys; nothing is pooled. The primary device runs a workspace's turns unless
 * the person chose another machine. A machine that is offline stays the choice and says so: Adea
 * never moves a turn to another machine by itself.
 */

/** How one machine stands for running a turn now. */
export type RelayMachineState =
  /** Holds its relay socket now. */
  | 'online'
  /** Enrolled and approved, but not connected; work for it waits or is refused, never moved. */
  | 'offline'
  /** Unpaired, or its key was revoked on the primary device. It cannot be chosen. */
  | 'revoked'
  /** Paired, but the primary device has not approved its key yet. It cannot be chosen. */
  | 'not_approved'

export type RelayMachine = Readonly<{
  /** Adea's runtime node id, which routes the sealed envelope. */
  runtimeNodeId: string
  /** The machine's relay device id, as the keyring and each turn record name it. */
  deviceId: string
  name: string
  primary: boolean
  state: RelayMachineState
  /** When the relay last saw the machine connect or disconnect; null when never. */
  lastSeenAt: string | null
}>

/** The parts of a runtime node this needs. */
type RuntimeNodeInput = Readonly<{
  id: string
  controlPlaneRuntimeNodeRefId: string | null
  displayName: string
  pairingState: string
}>

/** The parts of the trusted keyring this needs; the session has already verified it. */
type KeyringInput = Readonly<{
  primaryDeviceId: string
  entries: readonly Readonly<{ kind: string; deviceId?: string; revokedAt?: string }>[]
}>

/** Whether a machine can be chosen to run a turn. */
export function relayMachineSelectable(machine: RelayMachine): boolean {
  return machine.state === 'online' || machine.state === 'offline'
}

/**
 * The workspace's machines, primary first: each paired runtime node with a relay device id, its
 * approval in the keyring the session trusts, and its presence from the relay.
 */
export function relayMachines(
  input: Readonly<{
    nodes: readonly RuntimeNodeInput[]
    keyring: KeyringInput
    presence: readonly PiDeviceRelayPresence[]
    now?: Date
  }>
): RelayMachine[] {
  const at = (input.now ?? new Date()).getTime()
  const machines: RelayMachine[] = []
  for (const node of input.nodes) {
    const deviceId = node.controlPlaneRuntimeNodeRefId
    if (!deviceId) continue
    const entry = input.keyring.entries.find(
      (candidate) => candidate.kind === 'device' && candidate.deviceId === deviceId
    )
    const revoked =
      node.pairingState !== 'paired' ||
      (entry?.revokedAt !== undefined && Date.parse(entry.revokedAt) <= at)
    const seen = input.presence.find((presence) => presence.deviceId === deviceId)
    machines.push({
      runtimeNodeId: node.id,
      deviceId,
      name: node.displayName,
      primary: deviceId === input.keyring.primaryDeviceId,
      state: revoked ? 'revoked' : !entry ? 'not_approved' : seen?.online ? 'online' : 'offline',
      lastSeenAt: seen?.lastSeenAt ?? null,
    })
  }
  return machines.toSorted(
    (left, right) =>
      Number(right.primary) - Number(left.primary) || left.name.localeCompare(right.name)
  )
}

/** Which machine runs the next turn, and why. */
export type RelayMachineChoice =
  | Readonly<{ machine: RelayMachine; reason: 'primary' | 'chosen' }>
  /** The person chose a machine that cannot run turns now (revoked, unapproved or gone). */
  | Readonly<{ machine: null; reason: 'chosen_unavailable'; chosenDeviceId: string }>
  /** No primary device is enrolled and approved yet. */
  | Readonly<{ machine: null; reason: 'no_machine' }>

/**
 * The primary device, unless the person chose another machine. An offline choice stays the choice.
 * A choice that can no longer run turns is reported, not replaced: the person picks again.
 */
export function chooseRelayMachine(
  machines: readonly RelayMachine[],
  chosenDeviceId: string | null
): RelayMachineChoice {
  if (chosenDeviceId !== null) {
    const chosen = machines.find((machine) => machine.deviceId === chosenDeviceId)
    return chosen && relayMachineSelectable(chosen)
      ? { machine: chosen, reason: chosen.primary ? 'primary' : 'chosen' }
      : { machine: null, reason: 'chosen_unavailable', chosenDeviceId }
  }
  const primary = machines.find((machine) => machine.primary)
  return primary && relayMachineSelectable(primary)
    ? { machine: primary, reason: 'primary' }
    : { machine: null, reason: 'no_machine' }
}

/** Reads the relay's presence for the workspace's machines. Unreadable presence is no presence. */
export async function readRelayPresence(
  request: <T>(path: string, init: RequestInit) => Promise<T>,
  workspaceId: string
): Promise<PiDeviceRelayPresence[]> {
  const listed = await request<unknown>(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/relay/presence`,
    { method: 'GET' }
  )
  return parsePiDeviceRelayPresence(listed) ?? []
}
