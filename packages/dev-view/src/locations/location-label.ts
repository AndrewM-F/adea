/*
 * How a folder on an SSH machine is named on screen. Kept tiny and DOM-free: the Dev view entry
 * imports it eagerly, while the folder panes themselves load lazily.
 */

type MachineNamed = Readonly<{ machine: string; machineTitle?: string }>

/**
 * The machine a folder is on, as the person named it (its nickname, else its name), never the id
 * Core keeps for it (an SSH machine's id reads like "192-168-4-37").
 */
export function locationMachineName(location: MachineNamed): string {
  return location.machineTitle || location.machine
}

/** A folder on a machine as its panes name it: "machine: folder". */
export function locationFolderLabel(
  location: MachineNamed & Readonly<{ root: Readonly<{ label: string }> }>
): string {
  return `${locationMachineName(location)}: ${location.root.label}`
}
