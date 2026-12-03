/*
 * How a folder's machine is named and drawn: its title, kind, a descriptor line and whether it can
 * be reached. Pure: no Solid, no DOM.
 *
 * The title is always the person's own name for the machine (its nickname, else the name it was
 * added under). What the machine reports about itself (its hostname, its OS) arrives late and only
 * ever fills the descriptor line, so a row is never retitled under the person's eyes.
 *
 * Ported from Orca's resolveHostDisplay (https://github.com/stablyai/orca,
 * src/shared/execution-host/host-display-resolution.ts at
 * d219a087441e7bf0f339d558561082fb8d5cfa54), MIT License, Copyright (c) 2026 Lovecast Inc.
 * Changes: Adea's folder host ids and machine descriptions, the machine kind, the reachability
 * state in the descriptor, and the tooltip label.
 */
import type { DirectMachineState, Machine, MachineDescription } from '@adea-ai/types/dev-runtime'
import { parseFolderHostId, type FolderHostId, type MachineKind } from '@adea-ai/types/machine-host'
import type { NavHost } from '@adea-ai/workspace-nav/model'

/** Whether a machine can be reached now; `here` is this computer. */
export type HostReach =
  | 'here'
  | 'reachable'
  | 'connecting'
  | 'needs_login'
  | 'unreachable'
  | 'unknown'

export type HostDisplayInput = Readonly<{
  hostId: FolderHostId
  /** The name the connection knows it by: the SSH machine name, the paired name, the device name. */
  name?: string
  /** What the machine calls itself; descriptor only, never the title. */
  hostname?: string
  /** Its operating system when known ("macOS", "Linux", "Windows"). */
  os?: string
  reach?: HostReach
}> &
  MachineDescription

export type HostDisplay = Readonly<{
  title: string
  kind: MachineKind
  /** OS, a distinct hostname and the state, joined by " · "; null when none is known. */
  descriptorLine: string | null
  state: HostReach
  /** Cannot be reached now: drawn in the off variant. */
  off: boolean
  /** The hover and screen reader text: "On devbox · Linux · reachable". */
  label: string
}>

const REACH_WORDS: Readonly<Record<HostReach, string | null>> = {
  here: null,
  reachable: 'reachable',
  connecting: 'connecting',
  needs_login: 'needs a login',
  unreachable: 'unreachable',
  unknown: null,
}

const LOCAL_TITLE = 'This computer'

function normalize(value: string | null | undefined): string | null {
  const trimmed = value?.trim()
  return trimmed ? trimmed : null
}

export function resolveHostDisplay(input: HostDisplayInput): HostDisplay {
  const parsed = parseFolderHostId(input.hostId)
  const local = parsed?.kind === 'local'
  const nickname = normalize(input.nickname)
  const idName = parsed && 'id' in parsed ? parsed.id : null
  const title = nickname ?? (local ? LOCAL_TITLE : (normalize(input.name) ?? idName ?? 'Machine'))
  const kind: MachineKind = local ? 'this-computer' : (input.kind ?? 'server')
  const state: HostReach = local ? 'here' : (input.reach ?? 'unknown')
  const hostname = normalize(input.hostname)
  const descriptorLine =
    [
      normalize(input.os),
      hostname && hostname.toLowerCase() !== title.toLowerCase() ? hostname : null,
      REACH_WORDS[state],
    ]
      .filter(Boolean)
      .join(' · ') || null
  const named = local && !nickname ? 'this computer' : title
  return {
    title,
    kind,
    descriptorLine,
    state,
    off: state === 'unreachable' || state === 'needs_login',
    label: descriptorLine ? `On ${named} · ${descriptorLine}` : `On ${named}`,
  }
}

/** An SSH machine's state as reachability. */
export function machineReach(state: Machine['state']): HostReach {
  return state === 'connected' ? 'reachable' : state
}

/** A directly paired machine's state as reachability; a revoked pairing cannot be reached. */
export function directMachineReach(state: DirectMachineState): HostReach {
  if (state === 'reachable') return 'reachable'
  if (state === 'paired') return 'unknown'
  return 'unreachable'
}

/** This computer's OS from the browser's platform string, when it names one. */
export function localOsName(platform: string | undefined): string | undefined {
  if (!platform) return undefined
  if (/mac/i.test(platform)) return 'macOS'
  if (/win/i.test(platform)) return 'Windows'
  if (/linux/i.test(platform)) return 'Linux'
  return undefined
}

/** The host mark a sidebar row shows for a resolved host. */
export function navHostOf(display: HostDisplay): NavHost {
  return { kind: display.kind, title: display.title, label: display.label, off: display.off }
}
