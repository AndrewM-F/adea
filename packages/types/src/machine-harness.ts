/*
 * The harnesses on one machine (#332), as Settings › Machines › Harnesses and onboarding show them.
 *
 * Everything is keyed by the machine's stable host id (`FolderHostId`: `local`, `direct:<id>`,
 * `device:<runtimeNodeId>`, `ssh:<name>`), never by a label. The host inventory is what discovery
 * found on that machine itself, read through the machine's own Dev Runtime; nothing here probes.
 * The guest inventory is what a sandbox on that machine holds: a harness installed and signed in
 * on the host does not reach a sandbox guest by itself, so the two are separate types. Until a
 * sandbox provider exists the guest side is typed as not available.
 *
 * Workspace model-provider keys, model policy and agent definitions are not part of this: they
 * stay in the workspace scope. A machine needs no harness at all; a plain shell works without one.
 */
import type {
  ConnectableHarness,
  HarnessHealth,
  HarnessUpdatePlan,
  RuntimeConnectionInventorySnapshot,
} from './dev-runtime'
import { HARNESS_CATALOG } from './harness-catalog'
import type { FolderHostId } from './machine-host'

/**
 * `installed`: discovery found it and it can sign itself in (or already did). `auth_required`:
 * installed, but its own sign-in is missing or expired on that machine. `available`: not found
 * there, and ADEA knows how to install it (or where to get it).
 */
export type MachineHarnessState = 'installed' | 'auth_required' | 'available'

export type MachineHarnessEntry = Readonly<{
  /** The discovery family (`claude-code`, `codex`, `pi`, ...). */
  harnessId: string
  displayName: string
  state: MachineHarnessState
  /** The discovered installation, once installed. */
  installationId?: string
  version?: string
  /** The newest published version, once an update check on that machine has read it. */
  latestVersion?: string
  /** Installed and checked, but discovery reported it degraded or unhealthy. */
  health?: HarnessHealth
  /**
   * Found on disk but never run, so nothing is known of its health yet: startup discovery does not
   * execute a CLI nobody asked about, and a Rescan (or the harness's first launch) checks it.
   */
  unchecked?: true
  /** True when discovery's read of it is older than its freshness window: Rescan to renew. */
  stale: boolean
  /** How an `available` harness installs: one click, from its homepage, or not at all. */
  install: 'one_click' | 'manual' | 'none'
  homepage?: string
  /** The machine's own update command, present only when a newer version is published. */
  update?: HarnessUpdatePlan
  /** No harness has an uninstall ADEA can run yet; it is removed the way it was installed. */
  uninstall: 'unsupported'
}>

export type HostHarnessInventory = Readonly<{
  side: 'host'
  machineId: FolderHostId
  /** The runtime node the inventory was read from; a reply from any other node is discarded. */
  runtimeNodeId: string
  /** False until discovery ran on the machine once; reads never probe, Rescan does. */
  scanned: boolean
  observedAt?: string
  /** Installed and auth-required harnesses first (catalog order, then by name), then available. */
  entries: readonly MachineHarnessEntry[]
}>

/** Why a machine's sandbox guests have no inventory to show. */
export type GuestHarnessUnavailableReason = 'no_sandbox_provider'

export type GuestHarnessInventory = Readonly<{
  side: 'guest'
  machineId: FolderHostId
  status: 'not_available'
  reason: GuestHarnessUnavailableReason
}>

export type MachineHarnessInventory = Readonly<{
  machineId: FolderHostId
  host: HostHarnessInventory
  guest: GuestHarnessInventory
}>

function versionParts(version: string): number[] {
  return (version.match(/\d+(?:\.\d+)*/)?.[0] ?? '')
    .split('.')
    .map((part) => Number.parseInt(part, 10))
    .map((part) => (Number.isFinite(part) ? part : 0))
}

// A dated build (`2026.12.02-5c6ebdc`, Cursor's format): two builds of one day differ only by
// their commit, and the feed only ever names the current one.
const DATED_BUILD = /^(\d{4}\.\d{1,2}\.\d{1,2})-([0-9a-f]{6,40})$/

/** True when `latest` is a newer version than `installed`: dotted, or a different dated build. */
export function isNewerHarnessVersion(latest: string, installed: string): boolean {
  const left = versionParts(latest)
  const right = versionParts(installed)
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0)
    if (difference !== 0) return difference > 0
  }
  const leftBuild = DATED_BUILD.exec(latest.trim())
  const rightBuild = DATED_BUILD.exec(installed.trim())
  return Boolean(leftBuild && rightBuild && leftBuild[2] !== rightBuild[2])
}

/**
 * Whether discovery has checked an install by running it. The runtime's own rule (the one behind
 * its "installation has not been checked yet" blocker): a checked install has a version from its
 * `--version`, or was refused outright (`unhealthy`). An install only found on disk carries the
 * placeholder health `degraded` (or `unknown`) and no version; that is not a fault.
 */
export function harnessInstallChecked(
  item: Pick<RuntimeConnectionInventorySnapshot['items'][number], 'version' | 'health'>
): boolean {
  return item.version !== undefined || item.health === 'unhealthy'
}

/** The guest side until a sandbox provider can report what its guests hold. */
export function guestHarnessInventoryUnavailable(machineId: FolderHostId): GuestHarnessInventory {
  return { side: 'guest', machineId, status: 'not_available', reason: 'no_sandbox_provider' }
}

const catalogIndex = (harnessId: string): number => {
  const index = HARNESS_CATALOG.findIndex((entry) => entry.id === harnessId)
  return index === -1 ? HARNESS_CATALOG.length : index
}

/**
 * One machine's host inventory from what that machine reported: its discovery snapshot
 * (`dev.harness.inventory`) and, when it has checked, its update facts (`availableHarnesses` of
 * `dev.harness.updateCheck`). Every catalog harness discovery did not find is `available`.
 * Nothing is guessed: with no snapshot the machine is `scanned: false` and lists only what could
 * be installed.
 */
export function buildHostHarnessInventory(input: {
  machineId: FolderHostId
  runtimeNodeId: string
  snapshot?: Pick<RuntimeConnectionInventorySnapshot, 'items' | 'freshness' | 'observedAt'>
  updates?: readonly ConnectableHarness[]
}): HostHarnessInventory {
  const items = input.snapshot?.items ?? []
  const found = new Map<string, MachineHarnessEntry>()
  items.forEach((item, index) => {
    // One row per family: the first installation discovery lists for it (its own preference).
    if (found.has(item.family)) return
    const update = input.updates?.find((harness) => harness.harnessId === item.family)
    const latestVersion = update?.latestVersion
    const newer =
      latestVersion !== undefined &&
      item.version !== undefined &&
      isNewerHarnessVersion(latestVersion, item.version)
    found.set(item.family, {
      harnessId: item.family,
      displayName: item.displayName,
      state: item.auth === 'required' || item.auth === 'expired' ? 'auth_required' : 'installed',
      installationId: item.id,
      ...(item.version !== undefined ? { version: item.version } : {}),
      ...(latestVersion !== undefined ? { latestVersion } : {}),
      // An install never run has no health to report: it reads "not checked", never "Unhealthy".
      ...(!harnessInstallChecked(item)
        ? { unchecked: true as const }
        : item.health === 'healthy' || item.health === 'unknown'
          ? {}
          : { health: item.health }),
      stale: input.snapshot?.freshness[index] === 'stale',
      install: 'none',
      ...(newer && update?.update ? { update: update.update } : {}),
      uninstall: 'unsupported',
    })
  })
  const installed = [...found.values()].toSorted(
    (left, right) =>
      catalogIndex(left.harnessId) - catalogIndex(right.harnessId) ||
      left.displayName.localeCompare(right.displayName)
  )
  const available: MachineHarnessEntry[] = HARNESS_CATALOG.filter(
    (entry) => !found.has(entry.id)
  ).map((entry) => ({
    harnessId: entry.id,
    displayName: entry.displayName,
    state: 'available',
    stale: false,
    install: entry.install ? 'one_click' : 'manual',
    homepage: entry.homepage,
    uninstall: 'unsupported',
  }))
  return {
    side: 'host',
    machineId: input.machineId,
    runtimeNodeId: input.runtimeNodeId,
    scanned: input.snapshot !== undefined,
    ...(input.snapshot ? { observedAt: input.snapshot.observedAt } : {}),
    entries: [...installed, ...available],
  }
}

/** Whether a session on this machine could start `harnessId` now: installed and signed in. */
export function isHarnessReadyOn(inventory: HostHarnessInventory, harnessId: string): boolean {
  return inventory.entries.some(
    (entry) => entry.harnessId === harnessId && entry.state === 'installed'
  )
}
