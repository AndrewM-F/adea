import type { LeadTurnView } from './lead-turn-state'
import { machineSelection } from './machine-selection'

/**
 * Read-only diagnostics for a workspace's shown lead turn, for `adea-dev ui eval` (adea#454): where
 * this window would send a prepare, which machine it chose, the view's state and the last prepare.
 * It holds no secrets: ids, states and bounded codes only.
 *
 *   adea-dev ui eval 'JSON.stringify(globalThis.__adeaLeadTurnDiagnostics?.["<workspaceId>"]?.())'
 */
export const LEAD_TURN_DIAGNOSTICS_GLOBAL = '__adeaLeadTurnDiagnostics'

type Diagnostics = Record<string, () => Readonly<Record<string, unknown>>>

/**
 * Where this window would send a turn's prepare: `relay` (the device relay to the chosen machine),
 * `local` (this machine's own agent port), `local_unconnected` (served here, no drivers yet) or
 * `none` (no driver: a prepare is refused `MACHINE_NOT_CONNECTED`).
 */
export function leadTurnRoute(
  // Partial: test doubles of the client predate these reads.
  client: Readonly<{
    hasLocalAgent?: (workspaceId: string) => boolean
    hasMachineLeadTurns?: (workspaceId: string) => boolean
  }>,
  workspaceId: string
): Readonly<Record<string, unknown>> {
  const local = client.hasLocalAgent?.(workspaceId) ?? false
  const drivers = client.hasMachineLeadTurns?.(workspaceId)
  const selection = machineSelection(workspaceId)
  const machine = selection?.choice?.machine
  return {
    route:
      drivers === undefined
        ? 'unknown'
        : local
          ? drivers
            ? 'local'
            : 'local_unconnected'
          : drivers
            ? 'relay'
            : 'none',
    localAgent: local,
    machineDrivers: drivers ?? null,
    machineChoice: selection?.choice?.reason ?? null,
    machine: machine
      ? { name: machine.name, deviceId: machine.deviceId, state: machine.state }
      : null,
    machines: selection?.machines.length ?? null,
    // Every machine the workspace lists, so stale entries show (names, ids and states only).
    machineList:
      selection?.machines.map((entry) => ({
        name: entry.name,
        deviceId: entry.deviceId,
        state: entry.state,
        lastSeenAt: entry.lastSeenAt,
        install: entry.install ? `${entry.install.kind} ${entry.install.version}` : null,
      })) ?? null,
  }
}

/** Publishes a workspace's diagnostics reader; returns the unpublish. */
export function publishLeadTurnDiagnostics(
  workspaceId: string,
  read: () => Readonly<Record<string, unknown>>
): () => void {
  const scope = globalThis as unknown as Record<string, Diagnostics | undefined>
  const all = (scope[LEAD_TURN_DIAGNOSTICS_GLOBAL] ??= {})
  all[workspaceId] = read
  return () => {
    if (all[workspaceId] === read) delete all[workspaceId]
  }
}

/**
 * Why a just-sent turn is not prepared by itself now, as a bounded `SENT_SKIPPED_*` code; null when
 * it is. Said on the console and in the diagnostics, so a sent turn that never reached its machine
 * names the condition that held it (adea#454).
 */
export function sentPrepareSkip(
  view: LeadTurnView,
  intentId: string,
  reviewed: boolean
): string | null {
  const turn = view.turn
  if (reviewed) return 'SENT_SKIPPED_ALREADY_TRIED'
  if (turn?.intentId !== intentId) return 'SENT_SKIPPED_OTHER_TURN_SHOWN'
  if (turn.state !== 'blocked') return `SENT_SKIPPED_STATE_${turn.state.toUpperCase()}`
  if (turn.dispatchId) return 'SENT_SKIPPED_DISPATCHED'
  if (view.lastRefusal) return 'SENT_SKIPPED_REFUSED'
  if (view.notice) return 'SENT_SKIPPED_NOTICE'
  if (view.setupFailure) return 'SENT_SKIPPED_SETUP_FAILURE'
  if (view.hostUnreachable) return 'SENT_SKIPPED_HOST_UNREACHABLE'
  if (view.loading) return 'SENT_SKIPPED_LOADING'
  if (view.busy) return 'SENT_SKIPPED_BUSY'
  return null
}
