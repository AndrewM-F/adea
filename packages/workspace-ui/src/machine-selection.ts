import type { RelayMachine, RelayMachineChoice } from '@adea-ai/api-client/relay-machines'
import type { SyncedLibrary } from '@adea-ai/api-client/synced-library'
import { createSignal } from 'solid-js'

/**
 * Which of the person's machines runs Octy for a workspace in this browser. With no choice, the
 * machine that last ran Octy from here is the default, else this computer, else the one that can
 * (relay-machines.ts `chooseRelayMachine`). A choice is kept per workspace only once the person
 * makes one, in this browser's storage. Both are a convenience: losing them falls back to that
 * default, which the person sees preselected, never a silent move of work already started.
 */

const STORAGE_PREFIX = 'adea.machine-choice.'
const LAST_USED_PREFIX = 'adea.machine-last-used.'

/** The id this computer goes by in a local workspace's machine list. */
export const LOCAL_MACHINE_ID = 'local'

/** This computer's agent host stopped answering: said once, wherever a turn would go. */
export const LOCAL_HOST_UNREACHABLE_COPY =
  'This computer’s agent host isn’t responding. Nothing runs until it’s back.'

export type MachineSelection = Readonly<{
  machines: readonly RelayMachine[]
  choice: RelayMachineChoice | null
}>

const [chosen, setChosen] = createSignal<Readonly<Record<string, string | null>>>({})
const [libraries, setLibraries] = createSignal<Readonly<Record<string, SyncedLibrary>>>({})
const [selections, setSelections] = createSignal<Readonly<Record<string, MachineSelection>>>({})
const choiceListeners = new Set<(workspaceId: string) => void>()

/** Invalidate routing synchronously before a changed choice becomes observable. */
export function subscribeMachineChoice(listener: (workspaceId: string) => void): () => void {
  choiceListeners.add(listener)
  return () => choiceListeners.delete(listener)
}

function stored(workspaceId: string): string | null {
  try {
    return globalThis.localStorage?.getItem(`${STORAGE_PREFIX}${workspaceId}`) ?? null
  } catch {
    return null
  }
}

/** The machine the person chose for the workspace, or null for the default. */
export function chosenMachine(workspaceId: string): string | null {
  const current = chosen()
  return workspaceId in current ? (current[workspaceId] ?? null) : stored(workspaceId)
}

/** Records the person's choice; null goes back to the default. */
export function chooseMachine(workspaceId: string, deviceId: string | null): void {
  if (chosenMachine(workspaceId) !== deviceId) {
    for (const listener of choiceListeners) listener(workspaceId)
  }
  try {
    if (deviceId === null) globalThis.localStorage?.removeItem(`${STORAGE_PREFIX}${workspaceId}`)
    else globalThis.localStorage?.setItem(`${STORAGE_PREFIX}${workspaceId}`, deviceId)
  } catch {
    // Storage is unavailable; the choice still holds for this page.
  }
  setChosen((current) => ({ ...current, [workspaceId]: deviceId }))
}

/** The machine that last ran Octy for the workspace from this browser, or null. */
export function lastUsedMachine(workspaceId: string): string | null {
  try {
    return globalThis.localStorage?.getItem(`${LAST_USED_PREFIX}${workspaceId}`) ?? null
  } catch {
    return null
  }
}

/** Remembers the machine Octy ran on, the default next time when nothing was chosen. */
export function rememberMachineUsed(workspaceId: string, deviceId: string): void {
  try {
    if (deviceId === LOCAL_MACHINE_ID) return
    globalThis.localStorage?.setItem(`${LAST_USED_PREFIX}${workspaceId}`, deviceId)
  } catch {
    // Storage is unavailable; the default is worked out again next time.
  }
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
  if (choice.reason === 'chosen_unavailable') return 'That machine can’t run Octy. Pick another.'
  if (choice.machine.state === 'offline' && choice.machine.deviceId === LOCAL_MACHINE_ID)
    return LOCAL_HOST_UNREACHABLE_COPY
  if (choice.machine.state === 'offline')
    return `Octy on ${choice.machine.name} is offline. Start ADEA there, or pick another machine. Nothing moves to another machine on its own.`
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
