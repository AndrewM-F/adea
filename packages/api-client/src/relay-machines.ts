import {
  keyringGenesis,
  keyringManagers,
  type AuthorizedSenderKeyring,
} from '@adea-ai/runtime-gateway-protocol/device-relay'
import {
  parsePiDeviceOctyHost,
  parsePiDeviceRelayPresence,
  type PiDeviceOctyHost,
  type PiDeviceRelayPresence,
} from '@adea-ai/types/pi-device-relay'

/**
 * The person's machines, and the one that runs Octy. One machine runs every durable agent of a
 * workspace (Settings › Octy, "Runs on"), so there is one Octy, one history and one spend cap; the
 * workspace keeps that choice on Adea, the same for every member and every device. With no choice,
 * the workspace's first machine runs Octy. A machine that is offline stays the choice and says so:
 * Adea never moves a turn to another machine by itself. Other machines are places to start work,
 * through the person's control grants (Dev view), not other Octys.
 */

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
  /** Adea Desktop or Adea Server and the version it last paired with, when the node said which. */
  install?: Readonly<{ kind: 'desktop' | 'server'; version: string }>
}>

/** The parts of a runtime node this needs. */
type RuntimeNodeInput = Readonly<{
  id: string
  controlPlaneRuntimeNodeRefId: string | null
  displayName: string
  pairingState: string
  softwareVersion?: string
  install?: 'desktop' | 'server'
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
      ...(node.install && node.softwareVersion
        ? { install: { kind: node.install, version: node.softwareVersion } }
        : {}),
    })
  }
  return machines.toSorted((left, right) => left.name.localeCompare(right.name))
}

/** Which machine runs the next turn, and why. */
export type RelayMachineChoice =
  | Readonly<{
      machine: RelayMachine
      /**
       * `chosen`: picked in Settings › Octy. Otherwise the default: `first_machine`, the
       * workspace's first machine (the keyring's genesis device); `last_used`, the machine that
       * ran the last turn from here; `this_machine`, the computer this app runs on; `available`,
       * the one that can run turns (the most recently seen, when several can).
       */
      reason: 'chosen' | 'first_machine' | 'last_used' | 'this_machine' | 'available'
    }>
  /**
   * A group turn of a member without `runtime.invoke` runs on a machine they paired themselves,
   * never on the workspace's Octy host, which would refuse it (#388).
   */
  | Readonly<{ machine: RelayMachine; reason: 'own_machine' }>
  /** Octy is turned off for the workspace: no machine runs it until someone turns it on. */
  | Readonly<{ machine: null; reason: 'off' }>
  /** The person chose a machine that cannot run turns now (revoked, unapproved or gone). */
  | Readonly<{ machine: null; reason: 'chosen_unavailable'; chosenDeviceId: string }>
  /** No machine is enrolled and approved yet. */
  | Readonly<{ machine: null; reason: 'no_machine' }>
  /** A member without `runtime.invoke` has paired no machine that can run their group turns. */
  | Readonly<{ machine: null; reason: 'no_own_machine' }>

/**
 * The machine chosen to run Octy; `off` runs it nowhere. With no choice, the workspace's first
 * machine, else the one used last, else this machine, else the one that can run turns. An offline
 * choice stays the choice. A choice that can no longer run turns is reported, not replaced: the
 * person picks again.
 */
export function chooseRelayMachine(
  machines: readonly RelayMachine[],
  chosenDeviceId: string | 'off' | null,
  defaults: Readonly<{ lastUsedDeviceId?: string | null; thisDeviceId?: string | null }> = {}
): RelayMachineChoice {
  if (chosenDeviceId === 'off') return { machine: null, reason: 'off' }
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
  const first = machines.find((machine) => machine.genesis && relayMachineSelectable(machine))
  if (first) return { machine: first, reason: 'first_machine' }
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

/**
 * The one machine a choice that cannot run turns may fall back to: when the saved choice is no
 * longer usable (`chosen_unavailable`) or there is none to use (`no_machine`), and exactly one
 * approved machine can run turns, that machine. Any other case, including two or more that could,
 * is undefined: the person picks, since nothing runs on a machine they did not clearly mean.
 */
export function soleServingMachine(
  machines: readonly RelayMachine[],
  choice: RelayMachineChoice
): RelayMachine | undefined {
  if (choice.reason !== 'chosen_unavailable' && choice.reason !== 'no_machine') return undefined
  const serving = machines.filter(relayMachineSelectable)
  return serving.length === 1 ? serving[0] : undefined
}

/** Who addresses the turn, and where. */
export type RelayAddresser = Readonly<{
  /** Whether the addresser holds `runtime.invoke` in the workspace (an owner or admin does). */
  canInvoke: boolean
  /** The kind of conversation the turn is asked in. */
  conversation: 'group' | 'direct'
}>

/**
 * The machine that runs the addresser's turn. An owner or admin, and any direct conversation, use
 * the workspace's Octy host as {@link chooseRelayMachine} picks it. A group turn of a member
 * without `runtime.invoke` runs only on a machine they paired (#388): Adea lists only those to
 * them, and refuses their turn on anyone else's, so the Octy host is never used. Of theirs, one
 * that is online now, else the one seen most recently; with none, `no_own_machine`.
 */
export function chooseAddresserMachine(
  machines: readonly RelayMachine[],
  chosenDeviceId: string | 'off' | null,
  addresser: RelayAddresser,
  defaults: Readonly<{ lastUsedDeviceId?: string | null; thisDeviceId?: string | null }> = {}
): RelayMachineChoice {
  if (addresser.canInvoke || addresser.conversation !== 'group')
    return chooseRelayMachine(machines, chosenDeviceId, defaults)
  const own = machines
    .filter(relayMachineSelectable)
    .toSorted(
      (left, right) =>
        Number(right.state === 'online') - Number(left.state === 'online') ||
        (right.lastSeenAt ?? '').localeCompare(left.lastSeenAt ?? '')
    )[0]
  return own ? { machine: own, reason: 'own_machine' } : { machine: null, reason: 'no_own_machine' }
}

/**
 * The machines and the Octy host from the picker's batched read (`relay/machines`), as
 * {@link relayMachines}, {@link readRelayPresence} and {@link readOctyHost} make them from the
 * separate routes: presence that cannot be read is no presence, and a host that cannot be read is
 * undefined, so the caller keeps the choice it knew.
 */
export function relayMachinesRead(
  read: Readonly<{ nodes: readonly RuntimeNodeInput[]; presence: unknown; octyHost: unknown }>,
  keyring: KeyringInput
): { machines: RelayMachine[]; host: PiDeviceOctyHost | undefined } {
  return {
    machines: relayMachines({
      nodes: read.nodes,
      keyring,
      presence: parsePiDeviceRelayPresence(read.presence) ?? [],
    }),
    host: parsePiDeviceOctyHost(read.octyHost) ?? undefined,
  }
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

/**
 * The workspace's Octy host choice as Adea keeps it, or undefined when it cannot be read (an older
 * server, or offline): the caller then keeps what it knew.
 */
export async function readOctyHost(
  request: <T>(path: string, init: RequestInit) => Promise<T>,
  workspaceId: string
): Promise<PiDeviceOctyHost | undefined> {
  const read = await request<unknown>(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/relay/octy-host`,
    { method: 'GET' }
  )
  return parsePiDeviceOctyHost(read) ?? undefined
}

/**
 * Chooses the machine that runs Octy for the workspace: a paired machine's relay id, `off`, or null
 * for the workspace's first machine. Only a member who manages the workspace may.
 */
export async function writeOctyHost(
  request: <T>(path: string, init: RequestInit) => Promise<T>,
  workspaceId: string,
  host: string | 'off' | null
): Promise<PiDeviceOctyHost> {
  const saved = parsePiDeviceOctyHost(
    await request<unknown>(`/v1/workspaces/${encodeURIComponent(workspaceId)}/relay/octy-host`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ host }),
    })
  )
  if (!saved) throw new Error('The Octy host answer was not understood.')
  return saved
}
