/*
 * Which machine Settings › Machines is configuring (adea#337), shared by every machine page so the
 * choice holds while the person moves between them. It is a settings target only: choosing one
 * never switches the active workspace, project or controlling client.
 *
 * Opening Settings the ordinary way starts on This computer. A shortcut that names a machine (the
 * New session menu's Execution settings, a project's settings) opens on that machine instead.
 */
import type { ExecutionMode } from '@adea-ai/types/execution-mode'
import { LOCAL_FOLDER_HOST_ID, type FolderHostId } from '@adea-ai/types/machine-host'
import { createSignal } from 'solid-js'

/** The Settings sections of the Machines group, in the order the navigation lists them. */
export const MACHINE_SETTINGS_SECTIONS = [
  'machines',
  'machine-execution',
  'machine-agents',
  'machine-permissions',
] as const

export type MachineSettingsSection = (typeof MACHINE_SETTINGS_SECTIONS)[number]

const [target, setTarget] = createSignal<FolderHostId>(LOCAL_FOLDER_HOST_ID)
/** A machine a shortcut asked for, kept until Settings opens on it. */
let requested: FolderHostId | undefined

/** The machine the Machines pages configure. */
export const machineSettingsTarget = target

const [setupMode, setSetupMode] = createSignal<ExecutionMode | undefined>()
/**
 * The mode a shortcut asked to set up (the New session menu's Set up on a mode that still needs
 * prerequisites): Execution shows that mode's readiness first. Undefined shows the default mode's.
 */
export const machineSetupMode = setupMode

/** Change machine: every machine page follows. */
export function selectMachineSettingsTarget(hostId: FolderHostId): void {
  setTarget(() => hostId)
  setSetupMode(() => undefined)
}

const isSettingsHash = (hash: string) => hash === '#settings' || hash.startsWith('#settings/')

/**
 * The target after the location hash moved: entering Settings starts on the machine a shortcut
 * asked for, else This computer; moving within Settings keeps the current target.
 */
export function targetAfterHashChange(
  previousHash: string,
  nextHash: string,
  current: FolderHostId,
  asked: FolderHostId | undefined
): FolderHostId {
  if (!isSettingsHash(nextHash) || isSettingsHash(previousHash)) return asked ?? current
  return asked ?? LOCAL_FOLDER_HOST_ID
}

let lastHash = typeof window === 'undefined' ? '' : window.location.hash
if (typeof window !== 'undefined')
  window.addEventListener('hashchange', () => {
    const next = window.location.hash
    const chosen = targetAfterHashChange(lastHash, next, target(), requested)
    if (isSettingsHash(next)) requested = undefined
    lastHash = next
    setTarget(() => chosen)
  })

/** Opens a Machines page on a machine (This computer when none is named), optionally on a mode. */
export function openMachineSettings(
  section: MachineSettingsSection,
  hostId: FolderHostId = LOCAL_FOLDER_HOST_ID,
  mode?: ExecutionMode
): void {
  setTarget(() => hostId)
  setSetupMode(() => mode)
  if (typeof window === 'undefined') return
  const hash = `#settings/${section}`
  // Already there: no hashchange comes, and nothing is left waiting for one.
  if (window.location.hash === hash) return
  requested = hostId
  window.location.hash = hash
}
