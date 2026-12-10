/*
 * One connection state per SSH machine, read by every surface that shows it: the sidebar, a
 * folder's pane and Settings › Your machines (adea#341).
 *
 * Each surface used to keep the state from its own `dev.machine.list` read: the sidebar's every
 * 30 s, Settings' when it opened. During a drop the sidebar and pane said Connected for most of a
 * minute after Settings said Offline, and after a reconnect the sidebar said unreachable while the
 * pane already worked. Now every read lands here, the newest read wins (an older read that
 * finishes late never overrides it), and every surface shows what is here. A short poll of the
 * machine list alone keeps it current while a surface shows a machine.
 */
import type { Scope } from '@adea-ai/types/dev-runtime'
import { createSignal } from 'solid-js'

import { createPoll } from '../polling'

export type MachineConnection = 'connected' | 'connecting' | 'needs_login' | 'unreachable'

const CONNECTIONS: ReadonlySet<string> = new Set([
  'connected',
  'connecting',
  'needs_login',
  'unreachable',
])

/**
 * How often a surface that shows a machine reads the machine list (only that list). The list is
 * answered on this computer: the runtime keeps each machine's liveness current on its own, so a
 * read is cheap and a drop or a return shows within about a second of the runtime seeing it.
 */
export const MACHINE_STATUS_POLL_MS = 1_000

/**
 * How often the sidebar reads the machine list while it lists a machine. Settings keeps the faster
 * cadence while it is open, so a drop shows there within a second; the sidebar's own read only
 * catches up when no other surface is reading.
 */
export const SIDEBAR_MACHINE_STATUS_POLL_MS = 5_000

type Observed = Readonly<{ connection: MachineConnection; startedAt: number }>

export type MachineStatus = Readonly<{
  /** The machine's connection as last read, or undefined when no read listed it. Reactive. */
  connectionOf(name: string): MachineConnection | undefined
  /**
   * A whole machine list as one read returned it. `startedAt` is when that read was sent: a read
   * sent before the newest one already applied is dropped, so a slow read cannot bring back an
   * older state.
   */
  observe(items: readonly Readonly<{ name?: unknown; state?: unknown }>[], startedAt: number): void
  /** One machine's state, as a refusal or a stream told it (for example, an offline refusal). */
  observeOne(name: string, connection: MachineConnection, startedAt: number): void
}>

function scopeKey(scope: Scope): string {
  return `${scope.accountId}/${scope.workspaceId}/${scope.runtimeNodeId}`
}

export function createMachineStatus(): MachineStatus {
  const [version, setVersion] = createSignal(0)
  const states = new Map<string, Observed>()
  let lastList = Number.NEGATIVE_INFINITY

  function set(name: string, connection: MachineConnection, startedAt: number): boolean {
    const known = states.get(name)
    if (known && known.startedAt > startedAt) return false
    states.set(name, { connection, startedAt })
    return known?.connection !== connection
  }

  return {
    connectionOf(name) {
      version()
      return states.get(name)?.connection
    },
    observe(items, startedAt) {
      if (startedAt < lastList) return
      lastList = startedAt
      let changed = false
      const listed = new Set<string>()
      for (const item of items) {
        if (typeof item.name !== 'string' || typeof item.state !== 'string') continue
        if (!CONNECTIONS.has(item.state)) continue
        listed.add(item.name)
        if (set(item.name, item.state as MachineConnection, startedAt)) changed = true
      }
      // A machine the newest list no longer names is gone: nothing shows its old state.
      for (const [name, known] of states)
        if (!listed.has(name) && known.startedAt <= startedAt) {
          states.delete(name)
          changed = true
        }
      if (changed) setVersion((value) => value + 1)
    },
    observeOne(name, connection, startedAt) {
      if (set(name, connection, startedAt)) setVersion((value) => value + 1)
    },
  }
}

const shared = new Map<string, MachineStatus>()

/** The one status of this scope's machines. */
export function machineStatusFor(scope: Scope): MachineStatus {
  const key = scopeKey(scope)
  let status = shared.get(key)
  if (!status) {
    status = createMachineStatus()
    shared.set(key, status)
  }
  return status
}

/**
 * Reads the machine list on a short interval (`intervalMs`, else MACHINE_STATUS_POLL_MS) while
 * `active` holds (a surface shows a machine) and the window is visible, and hands each read to the
 * shared status. `read` resolves undefined when the list cannot be read; the last state stays then.
 */
export function createMachineStatusPoll(input: {
  scope: () => Scope | undefined
  active: () => boolean
  read: (
    scope: Scope
  ) => Promise<readonly Readonly<{ name?: unknown; state?: unknown }>[] | undefined>
  intervalMs?: number
  now?: () => number
}) {
  const now = input.now ?? Date.now
  return createPoll(
    async () => {
      const scope = input.scope()
      if (!scope) return
      const startedAt = now()
      const items = await input.read(scope)
      if (items) machineStatusFor(scope).observe(items, startedAt)
    },
    () => (input.active() ? (input.intervalMs ?? MACHINE_STATUS_POLL_MS) : false),
    { immediate: false }
  )
}
