import {
  keyringGenesis,
  keyringManagers,
  type AuthorizedSenderKeyring,
} from '@adea-ai/runtime-gateway-protocol/device-relay'
import {
  parsePiDeviceRelayPresence,
  type PiDeviceRelayPresence,
} from '@adea-ai/types/pi-device-relay'

/**
 * The person's machines that can run Octy, and which one runs the next turn. Each machine runs its
 * own Octy with its own keys; nothing is pooled. The machine the person chose runs a workspace's
 * turns; with no choice, the one they used last, else this machine. A machine that is offline stays
 * the choice and says so: Adea never moves a turn to another machine by itself.

/** How one machine stands for running a turn now. */
export type RelayMachineState =
  /** Holds its relay socket now. */
  | 'online'
  /** Enrolled and approved, but not connected; work for it waits or is refused, never moved. */
  | 'offline'
  /** Unpaired, or its key was revoked. It cannot be chosen. */
  | 'revoked'
  /** Paired, but no device that manages the workspace approved its key yet. It cannot be chosen. */
  | 'not_approved'

export type RelayMachine = Readonly<{
  /** Adea's runtime node id, which routes the sealed envelope. */
  runtimeNodeId: string
  /** The machine's relay device id, as the keyring and each turn record name it. */
  deviceId: string
  name: string
  /** Whether it manages the workspace's devices: approves new ones, and can revoke them. */
  manager: boolean
  /**
   * Whether it is the workspace's first machine, whose key every machine pins (the keyring's
   * genesis device). A machine paired after it is revoked still trusts that key until it accepts a
   * keyring (see relay-keyring.ts `acceptedHead`), so revoking it says so.
   */
  genesis?: true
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

/** The trusted keyring; the session has already verified it. */
type KeyringInput = AuthorizedSenderKeyring

/** Whether a machine can be chosen to run a turn. */
export function relayMachineSelectable(machine: RelayMachine): boolean {
  return machine.state === 'online' || machine.state === 'offline'
}

/**
 * The workspace's machines, by name: each paired runtime node with a relay device id, its approval
 * and role in the keyring the session trusts, and its presence from the relay.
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
  const managers = new Set(keyringManagers(input.keyring).map((manager) => manager.deviceId))
  const genesis = keyringGenesis(input.keyring).deviceId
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
      manager: managers.has(deviceId),
      ...(deviceId === genesis ? { genesis: true as const } : {}),
      state: revoked ? 'revoked' : !entry ? 'not_approved' : seen?.online ? 'online' : 'offline',
      lastSeenAt: seen?.lastSeenAt ?? null,
    })
  }
  return machines.toSorted((left, right) => left.name.localeCompare(right.name))
}

/** Which machine runs the next turn, and why. */
export type RelayMachineChoice =
  | Readonly<{
      machine: RelayMachine
      /**
       * `chosen`: the person picked it. Otherwise the default: `last_used`, the machine that ran
       * the last turn from here; `this_machine`, the computer this app runs on; `available`, the
       * one that can run turns (the most recently seen, when several can).
       */
      reason: 'chosen' | 'last_used' | 'this_machine' | 'available'
    }>
  /** The person chose a machine that cannot run turns now (revoked, unapproved or gone). */
  | Readonly<{ machine: null; reason: 'chosen_unavailable'; chosenDeviceId: string }>
  /** No machine is enrolled and approved yet. */
  | Readonly<{ machine: null; reason: 'no_machine' }>

/**
 * The machine the person chose; with no choice, the one they used last, else this machine, else
 * the one that can run turns. An offline choice stays the choice. A choice that can no longer run
 * turns is reported, not replaced: the person picks again.
 */
export function chooseRelayMachine(
  machines: readonly RelayMachine[],
  chosenDeviceId: string | null,
  defaults: Readonly<{ lastUsedDeviceId?: string | null; thisDeviceId?: string | null }> = {}
): RelayMachineChoice {
  if (chosenDeviceId !== null) {
    const chosen = machines.find((machine) => machine.deviceId === chosenDeviceId)
    return chosen && relayMachineSelectable(chosen)
      ? { machine: chosen, reason: 'chosen' }
      : { machine: null, reason: 'chosen_unavailable', chosenDeviceId }
  }
  const selectable = (deviceId: string | null | undefined) =>
    deviceId
      ? machines.find((machine) => machine.deviceId === deviceId && relayMachineSelectable(machine))
      : undefined
  const lastUsed = selectable(defaults.lastUsedDeviceId)
  if (lastUsed) return { machine: lastUsed, reason: 'last_used' }
  const self = selectable(defaults.thisDeviceId)
  if (self) return { machine: self, reason: 'this_machine' }
  const available = machines
    .filter(relayMachineSelectable)
    .toSorted(
      (left, right) =>
        Number(right.state === 'online') - Number(left.state === 'online') ||
        (right.lastSeenAt ?? '').localeCompare(left.lastSeenAt ?? '')
    )[0]
  return available
    ? { machine: available, reason: 'available' }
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
