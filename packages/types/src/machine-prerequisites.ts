/*
 * What a machine needs before an execution mode can run there (adea#330), as Settings › Machines ›
 * Execution and onboarding (#334) read it. This file is only the contract: the prerequisite
 * service implements it per machine, and every surface shows the same answer.
 *
 * Installing changes the machine, so it is always an explicit step the person approves, with
 * retry and defer; nothing installs on the controlling client by accident, and a read never
 * installs anything.
 */
import type { ExecutionMode } from './execution-mode'

export type MachinePrerequisiteState =
  | 'ready'
  | 'missing'
  /** Installed, but older than Adea supports. */
  | 'outdated'
  | 'installing'
  | 'failed'
  /** Cannot exist on this machine (GitButler on Windows). */
  | 'unsupported'
  /** Not checked yet, or the machine did not answer. */
  | 'unknown'

export type MachinePrerequisite = Readonly<{
  /** Stable id, such as `git`, `gitbutler` or `docker`. */
  id: string
  label: string
  /** The modes that need it; `recommendedFor` modes run without it. */
  requiredFor: readonly ExecutionMode[]
  recommendedFor?: readonly ExecutionMode[]
  state: MachinePrerequisiteState
  version?: string
  /** One short line: where it was found, or why it is missing or failed. */
  detail?: string
  /** 0 to 100 while installing. */
  percent?: number
  /** Adea can install it here after the person approves. */
  installable: boolean
}>

export type MachinePrerequisiteSnapshot = Readonly<{
  /** The stable machine id (a folder host id) this snapshot is for. */
  machineId: string
  /** The machine's own platform and architecture, which decide whether it can lock a review. */
  host?: Readonly<{ platform: string; arch: string }>
  items: readonly MachinePrerequisite[]
  observedAt: string
}>

/**
 * The prerequisite service for machines. Every call names its machine; a caller that switched
 * machines discards answers for the old one. Writes are refused for an unreachable or read-only
 * machine rather than appearing to succeed.
 */
export interface MachinePrerequisites {
  read(
    machineId: string,
    options?: Readonly<{ refresh?: boolean; signal?: AbortSignal }>
  ): Promise<MachinePrerequisiteSnapshot>
  /** Starts an approved install; the snapshot reports progress while it runs. */
  install?(machineId: string, prerequisiteId: string): Promise<MachinePrerequisiteSnapshot>
  cancel?(machineId: string, prerequisiteId: string): Promise<MachinePrerequisiteSnapshot>
}

/** The prerequisites a mode still needs on a machine, by id. */
export function missingPrerequisites(
  snapshot: MachinePrerequisiteSnapshot | undefined,
  mode: ExecutionMode
): readonly MachinePrerequisite[] {
  return (snapshot?.items ?? []).filter(
    (item) => item.requiredFor.includes(mode) && item.state !== 'ready'
  )
}
