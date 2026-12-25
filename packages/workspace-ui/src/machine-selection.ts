import type { RelayMachine, RelayMachineChoice } from '@adea-ai/api-client/relay-machines'
import type { SyncedLibrary } from '@adea-ai/api-client/synced-library'
import { createSignal } from 'solid-js'

/**
 * Which of the person's machines runs Octy for a workspace. The workspace keeps one choice on Adea
 * (Settings › Octy, "Runs on"), the same in every browser and on every device; with none, its first
 * machine runs Octy (relay-machines.ts `chooseRelayMachine`). Each connection reads that choice
 * again; this module holds the last one this page wrote, so routing is fenced the moment it
 * changes, before the next read.
 */

/** The id this computer goes by in a local workspace's machine list. */
export const LOCAL_MACHINE_ID = 'local'

/** This computer's agent host stopped answering: said once, wherever a turn would go. */
export const LOCAL_HOST_UNREACHABLE_COPY =
  'This computer’s agent host isn’t responding. Nothing runs until it’s back.'

/**
 * Asking a group's Agent starts a run as the person who asks, on a machine they command. Owners and
 * admins (`runtime.invoke`) command the workspace's; a plain member only machines they paired
 * (adea#503), and none at all while a machine of the workspace is too old to read that limit. It
 * lives here because every page reads this
 * module, and only a group's composer reads addressed-turn-model.
 */
export const LEAD_RUN_NOT_PERMITTED_COPY = 'Only workspace owners and admins can ask Agents here.'

/** A member without `runtime.invoke` who paired no machine runs nothing here. */
export const NO_OWN_MACHINE_COPY = LEAD_RUN_NOT_PERMITTED_COPY

/** What a group says to such a member when a computer of their own could run their turns. */
export const CONNECT_OWN_MACHINE_COPY = 'Connect your computer to ask Agents here.'

export type MachineSelection = Readonly<{
  machines: readonly RelayMachine[]
  choice: RelayMachineChoice | null
  /** The person runs none of the workspace's machines, but could connect a computer of their own. */
  ownMachineOffered?: boolean
}>

const [chosen, setChosen] = createSignal<Readonly<Record<string, string | 'off' | null>>>({})
const chosenNow = new Map<string, string | 'off' | null>()
const [libraries, setLibraries] = createSignal<Readonly<Record<string, SyncedLibrary>>>({})
const [selections, setSelections] = createSignal<Readonly<Record<string, MachineSelection>>>({})
const choiceListeners = new Set<(workspaceId: string) => void>()

/** Invalidate routing synchronously before a changed choice becomes observable. */
export function subscribeMachineChoice(listener: (workspaceId: string) => void): () => void {
  choiceListeners.add(listener)
  return () => choiceListeners.delete(listener)
}

const accessListeners = new Set<(workspaceId: string) => void>()

/** Hears when this browser's own approval in the workspace changed while the page was open. */
export function subscribeRelayAccess(listener: (workspaceId: string) => void): () => void {
  accessListeners.add(listener)
  return () => accessListeners.delete(listener)
}

/** This browser was just approved, or given more access: the workspace connects again at once. */
export function relayAccessChanged(workspaceId: string): void {
  for (const listener of accessListeners) listener(workspaceId)
}

/**
 * The Octy host this page last chose for the workspace: a machine's relay id, `off`, or null for
 * the workspace's default. Connections read Adea's choice, which wins; this is what they fall back
 * to when it cannot be read.
 */
export function chosenMachine(workspaceId: string): string | 'off' | null {
  // The signal tracks; the map answers at once, before the signal's write is flushed.
  chosen()
  return chosenNow.get(workspaceId) ?? null
}

/**
 * Records a new Octy host for the workspace once Adea kept it (Settings › Octy): routing is fenced
 * at once and the workspace connects again to the machine now chosen.
 */
export function chooseMachine(workspaceId: string, host: string | 'off' | null): void {
  if (chosenMachine(workspaceId) !== host) {
    for (const listener of choiceListeners) listener(workspaceId)
  }
  chosenNow.set(workspaceId, host)
  setChosen((current) => ({ ...current, [workspaceId]: host }))
}

type OctyHostWriter = (host: string | 'off' | null) => Promise<string | 'off' | null>
const hostWriters = new Map<string, OctyHostWriter>()

/** The connection's way to keep a new Octy host on Adea for the workspace; null removes it. */
export function publishOctyHostWriter(workspaceId: string, writer: OctyHostWriter | null): void {
  if (writer) hostWriters.set(workspaceId, writer)
  else hostWriters.delete(workspaceId)
}

/**
 * Moves Octy to another machine for the whole workspace from a surface without its own client (the
 * composer's machine pill): Adea keeps the choice, then routing follows it. Resolves false, with
 * nothing changed, when it could not be kept (no connection, or the member may not change it).
 */
export async function chooseOctyHost(
  workspaceId: string,
  host: string | 'off' | null
): Promise<boolean> {
  const write = hostWriters.get(workspaceId)
  if (!write) return false
  try {
    chooseMachine(workspaceId, await write(host))
    return true
  } catch {
    return false
  }
}

/**
 * Whether the person holds `runtime.invoke` in the workspace: owners and admins do, a plain member
 * does not. Undefined when they are not on the list read.
 */
export function memberCanInvoke(
  members: readonly Readonly<{ userId: string; role?: string }>[],
  userId: string
): boolean | undefined {
  const role = members.find((member) => member.userId === userId)?.role
  if (role === undefined) return undefined
  return role === 'owner' || role === 'admin'
}

const [thisDevices, setThisDevices] = createSignal<Readonly<Record<string, string>>>({})

/**
 * This computer's relay device id in the workspace, when the app runs on one of its machines (the
 * desktop says which); the machine pill offers "Use this computer" with it.
 */
export function thisMachineDevice(workspaceId: string): string | undefined {
  return thisDevices()[workspaceId]
}

export function publishThisMachineDevice(workspaceId: string, deviceId: string | null): void {
  setThisDevices((current) => {
    if ((current[workspaceId] ?? null) === deviceId) return current
    if (deviceId) return { ...current, [workspaceId]: deviceId }
    const { [workspaceId]: _removed, ...rest } = current
    return rest
  })
}

/** The machines and the current choice the workspace shell last resolved. */
export function machineSelection(workspaceId: string): MachineSelection | undefined {
  return selections()[workspaceId]
}

export function publishMachineSelection(workspaceId: string, selection: MachineSelection): void {
  setSelections((current) => {
    // Presence is read again every 30 seconds and usually reads the same. Keeping the record when
    // nothing changed spares every machine picker and the map from recomputing.
    const previous = current[workspaceId]
    if (previous && sameMachineSelection(previous, selection)) return current
    return { ...current, [workspaceId]: selection }
  })
}

/** Whether the workspace's Octy runs on the computer this app is on. False in a browser. */
export function octyRunsHere(workspaceId: string): boolean {
  const deviceId = machineSelection(workspaceId)?.choice?.machine?.deviceId
  return (
    deviceId !== undefined &&
    (deviceId === LOCAL_MACHINE_ID || deviceId === thisMachineDevice(workspaceId))
  )
}

function sameMachine(
  a: RelayMachine | null | undefined,
  b: RelayMachine | null | undefined
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.runtimeNodeId === b.runtimeNodeId &&
    a.deviceId === b.deviceId &&
    a.name === b.name &&
    a.manager === b.manager &&
    a.state === b.state &&
    a.lastSeenAt === b.lastSeenAt
  )
}

/** Whether two selections show the same machines and the same choice. */
function sameMachineSelection(a: MachineSelection, b: MachineSelection): boolean {
  if (a === b) return true
  if (a.machines.length !== b.machines.length) return false
  if (Boolean(a.ownMachineOffered) !== Boolean(b.ownMachineOffered)) return false
  if (!a.machines.every((machine, index) => sameMachine(machine, b.machines[index]))) return false
  if (a.choice === b.choice) return true
  if (!a.choice || !b.choice) return false
  if (a.choice.reason !== b.choice.reason) return false
  if (a.choice.reason === 'chosen_unavailable' && b.choice.reason === 'chosen_unavailable')
    return a.choice.chosenDeviceId === b.choice.chosenDeviceId
  return sameMachine(a.choice.machine, b.choice.machine)
}

/**
 * This browser's reader of the workspace's encrypted sync log, once its relay is approved. Reactive,
 * so Agent view's Synced section opens when the approval lands.
 */
export function syncedLibrary(workspaceId: string): SyncedLibrary | undefined {
  return libraries()[workspaceId]
}

export function publishSyncedLibrary(workspaceId: string, library: SyncedLibrary | null): void {
  setLibraries((current) => {
    if (library) return { ...current, [workspaceId]: library }
    const { [workspaceId]: _removed, ...rest } = current
    return rest
  })
}

/** "Desk · last seen 5 min ago": how long ago a machine was seen, in plain words. */
export function lastSeenCopy(lastSeenAt: string | null, now: Date = new Date()): string {
  if (!lastSeenAt) return 'not seen yet'
  const minutes = Math.max(0, Math.round((now.getTime() - Date.parse(lastSeenAt)) / 60_000))
  if (minutes < 1) return 'last seen just now'
  if (minutes < 60) return `last seen ${minutes} min ago`
  const hours = Math.round(minutes / 60)
  if (hours < 48) return `last seen ${hours} h ago`
  return `last seen ${Math.round(hours / 24)} days ago`
}

/** What the person reads about the machine that would run their next turn. */
export function machineChoiceCopy(choice: RelayMachineChoice | null): string | null {
  if (!choice) return null
  if (choice.reason === 'no_machine') return 'No machine can run Octy yet.'
  if (choice.reason === 'no_own_machine') return NO_OWN_MACHINE_COPY
  if (choice.reason === 'off') return 'Octy is off. Choose a machine for it in Settings › Octy.'
  if (choice.reason === 'chosen_unavailable')
    return 'That machine can’t run Octy. Choose another in Settings › Octy.'
  if (choice.machine.state === 'offline' && choice.machine.deviceId === LOCAL_MACHINE_ID)
    return LOCAL_HOST_UNREACHABLE_COPY
  if (choice.machine.state === 'offline')
    return `Octy on ${choice.machine.name} is offline. Start ADEA there, or choose another machine in Settings › Octy. Nothing moves to another machine on its own.`
  return null
}

/** The machine that ran a turn, by name, for the turn's details. */
export function turnMachineName(
  runtimeNodeRefId: string | undefined,
  machines: readonly RelayMachine[]
): string | null {
  if (!runtimeNodeRefId) return null
  return (
    machines.find((machine) => machine.deviceId === runtimeNodeRefId)?.name ?? 'A removed machine'
  )
}
