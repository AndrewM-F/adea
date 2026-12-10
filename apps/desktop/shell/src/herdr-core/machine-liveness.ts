// Whether an SSH machine Core calls connected still answers, told within seconds (adea#341).
//
// Core decides a machine is gone only when its ssh gives up on the link: keepalives every 15 s,
// three missed, so a dropped link read Connected for 51-65 s. After the link came back Core redialed
// on its own backoff, 6-22 s later. Neither is shortened here by cutting a long operation short:
// a terminal, a file read or a harness scan keeps its own time. Instead, while something shows a
// machine (or waits on one), a cheap probe asks it to run `true` every second with a 2 s deadline.
// Two missed answers in a row read as offline: a slow but alive link still answers within that.
// Any answer, even a late one, reads as back at once.
//
// Coming back is sped up the same way: while a machine is offline, a TCP connection to the host
// ssh dials is tried every 2 s (no ssh, no login); once it opens, Core is asked to dial now
// instead of at its next backoff.
import type { Machines } from './machines'

type MachineState = 'connecting' | 'connected' | 'needs_login' | 'unreachable'
type Listed = Readonly<{ name: string; state: MachineState; why?: string }>

/** How often a watched machine that reads connected is asked to answer. */
export const PROBE_INTERVAL_MS = 1_000
/** How long one probe may take before it counts as missed. */
export const PROBE_DEADLINE_MS = 2_000
/** Missed probes in a row before a machine reads offline. */
const MISSES_FOR_OFFLINE = 2
/** How often the host of an offline machine is dialled to see whether it is back. */
export const DIAL_INTERVAL_MS = 2_000
const DIAL_DEADLINE_MS = 1_500
/** The least time between two requests that Core dial a machine now. */
const RECONNECT_SPACING_MS = 4_000
/** Probing stops this long after the last time anything asked about the machines. */
export const WATCH_IDLE_MS = 15_000
/** Probes left unanswered on a dead link at once, per machine; none is sent past this. */
const MAX_UNANSWERED = 4

/** Why an offline machine that Core still lists as connected reads unreachable. */
export const NOT_ANSWERING = 'not answering'

export type LivenessClock = Readonly<{
  now(): number
  setTimeout(run: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}>

const systemClock: LivenessClock = {
  now: () => Date.now(),
  setTimeout: (run, ms) => {
    const timer = setTimeout(run, ms)
    // Probing never keeps the process alive on its own.
    ;(timer as { unref?: () => void }).unref?.()
    return timer
  },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

export type MachineLivenessDeps = Readonly<{
  /** Core's own list, without liveness. */
  list(): Promise<readonly Listed[]>
  /** Resolves when the machine answered a trivial command, whatever it printed. */
  probe(name: string): Promise<unknown>
  /** Asks Core to dial the machine now. */
  reconnect(name: string): Promise<unknown>
  /** Whether the machine's host takes a TCP connection; undefined when that cannot be told. */
  dialable?(name: string): Promise<boolean | undefined>
  clock?: LivenessClock
}>

export type MachineLiveness = Readonly<{
  /** Core's list with every connected machine that stopped answering read as unreachable. */
  overlay<T extends Listed>(list: readonly T[]): T[]
  /** Hands over a list Core just returned, so no extra read is needed. */
  observe(list: readonly Listed[]): void
  /** Keeps probing for a while (see WATCH_IDLE_MS); every machine list read calls it. */
  watch(): void
  /** Whether the machine reads offline right now (Core's state or a missed probe). */
  offline(name: string): boolean
  /**
   * Runs `step` while the machine answers. When it reads offline first, or goes offline while
   * `step` runs, this waits for it to come back (at most `waitMs` in all) and runs `step` again;
   * `step` must therefore be safe to run twice. Past the wait it throws `gaveUp()`.
   */
  whileReachable<T>(
    name: string,
    step: () => Promise<T>,
    options: Readonly<{ waitMs: number; gaveUp: () => unknown }>
  ): Promise<T>
  /** Forgets what was observed of a machine (a reconnect the person asked for, a removal). */
  forget(name: string): void
  close(): void
}>

type Entry = {
  state: MachineState
  misses: number
  offline: boolean
  probing: boolean
  unanswered: number
  dialing: boolean
  dialedAt: number
  reconnectedAt: number
}

export function createMachineLiveness(deps: MachineLivenessDeps): MachineLiveness {
  const clock = deps.clock ?? systemClock
  const entries = new Map<string, Entry>()
  const listeners = new Set<() => void>()
  let watchedAt = Number.NEGATIVE_INFINITY
  let waiting = 0
  let timer: unknown
  let cycling = false
  let closed = false

  const changed = () => {
    for (const listener of listeners) listener()
  }
  const isOffline = (entry: Entry | undefined) =>
    entry !== undefined && (entry.state !== 'connected' || entry.offline)

  function entryOf(name: string, state: MachineState): Entry {
    let entry = entries.get(name)
    if (!entry) {
      entry = {
        state,
        misses: 0,
        offline: false,
        probing: false,
        unanswered: 0,
        dialing: false,
        dialedAt: Number.NEGATIVE_INFINITY,
        reconnectedAt: Number.NEGATIVE_INFINITY,
      }
      entries.set(name, entry)
    }
    return entry
  }

  function observe(list: readonly Listed[]): void {
    let moved = false
    const listed = new Set<string>()
    for (const machine of list) {
      listed.add(machine.name)
      const entry = entryOf(machine.name, machine.state)
      if (entry.state !== machine.state) moved = true
      entry.state = machine.state
      // Core's own word that a machine is not connected stands; a probe starts over once it is.
      if (machine.state !== 'connected') {
        entry.misses = 0
        entry.offline = false
      }
    }
    for (const name of entries.keys())
      if (!listed.has(name)) {
        entries.delete(name)
        moved = true
      }
    if (moved) changed()
  }

  function probe(name: string, entry: Entry): void {
    if (entry.probing || entry.unanswered >= MAX_UNANSWERED) return
    entry.probing = true
    entry.unanswered += 1
    let counted = false
    const deadline = clock.setTimeout(() => {
      if (counted) return
      counted = true
      missed(name, entry, true)
    }, PROBE_DEADLINE_MS)
    deps.probe(name).then(
      () => {
        entry.unanswered -= 1
        // An answer, even after its deadline, is the link working now.
        if (!counted) {
          counted = true
          clock.clearTimeout(deadline)
          entry.probing = false
        }
        entry.misses = 0
        if (entry.offline) {
          entry.offline = false
          changed()
        }
      },
      () => {
        entry.unanswered -= 1
        if (counted) return
        counted = true
        clock.clearTimeout(deadline)
        // An immediate refusal waits for the next watch tick. Retrying in this promise handler
        // can otherwise spin on an unavailable Core without ever yielding to a timer.
        missed(name, entry, false)
      }
    )
  }

  function missed(name: string, entry: Entry, timedOut: boolean): void {
    entry.probing = false
    if (entries.get(name) !== entry || entry.state !== 'connected') return
    entry.misses += 1
    if (entry.misses >= MISSES_FOR_OFFLINE && !entry.offline) {
      entry.offline = true
      changed()
    }
    // A timed-out probe already waited its deadline; another probe can go out immediately.
    if (timedOut && !closed && active()) probe(name, entry)
  }

  /** While a machine is offline: once its host takes a connection again, Core dials it now. */
  function dial(name: string, entry: Entry): void {
    if (!deps.dialable || entry.dialing || entry.state === 'needs_login') return
    if (entry.state === 'connecting') return
    const now = clock.now()
    if (now - entry.dialedAt < DIAL_INTERVAL_MS) return
    entry.dialing = true
    entry.dialedAt = now
    deps
      .dialable(name)
      .then(
        (open) => {
          if (open !== true || !isOffline(entries.get(name))) return
          if (clock.now() - entry.reconnectedAt < RECONNECT_SPACING_MS) return
          entry.reconnectedAt = clock.now()
          return deps.reconnect(name).then(() => cycle())
        },
        () => undefined
      )
      .catch(() => undefined)
      .finally(() => {
        entry.dialing = false
      })
  }

  const active = () => waiting > 0 || clock.now() - watchedAt < WATCH_IDLE_MS

  async function cycle(): Promise<void> {
    if (cycling || closed) return
    cycling = true
    try {
      const list = await deps.list().catch(() => undefined)
      if (list) observe(list)
      for (const [name, entry] of entries) {
        if (entry.state === 'connected') probe(name, entry)
        if (isOffline(entry)) dial(name, entry)
      }
    } finally {
      cycling = false
    }
  }

  function schedule(): void {
    if (timer !== undefined || closed) return
    timer = clock.setTimeout(() => {
      timer = undefined
      if (!active()) return
      void cycle().finally(schedule)
    }, PROBE_INTERVAL_MS)
  }

  function watch(): void {
    const idle = !active()
    watchedAt = clock.now()
    if (idle) void cycle()
    schedule()
  }

  /** Resolves once `ready()` holds (re-checked on every change) or after `ms`, with which. */
  function until(ready: () => boolean, ms: number): Promise<boolean> {
    if (ready()) return Promise.resolve(true)
    return new Promise((resolve) => {
      const finish = (value: boolean) => {
        listeners.delete(check)
        clock.clearTimeout(limit)
        resolve(value)
      }
      const check = () => {
        if (ready()) finish(true)
      }
      const limit = clock.setTimeout(() => finish(ready()), Math.max(0, ms))
      listeners.add(check)
    })
  }

  return {
    overlay(list) {
      return list.map((machine) =>
        machine.state === 'connected' && entries.get(machine.name)?.offline === true
          ? { ...machine, state: 'unreachable' as const, why: NOT_ANSWERING }
          : machine
      )
    },
    observe,
    watch,
    offline: (name) => isOffline(entries.get(name)),
    async whileReachable(name, step, options) {
      const deadline = clock.now() + options.waitMs
      waiting += 1
      watch()
      try {
        if (!entries.has(name)) await cycle()
        for (;;) {
          const back = await until(() => !isOffline(entries.get(name)), deadline - clock.now())
          if (!back) throw options.gaveUp()
          let wentOffline: (() => void) | undefined
          const offline = new Promise<'offline'>((resolve) => {
            wentOffline = () => {
              if (isOffline(entries.get(name))) resolve('offline')
            }
            listeners.add(wentOffline)
          })
          try {
            const outcome = await Promise.race([
              step().then(
                (value) => ({ value }),
                (error: unknown) => ({ error })
              ),
              offline,
            ])
            if (outcome !== 'offline') {
              if ('value' in outcome) return outcome.value
              // A failure the machine's going away explains is waited out like one before it.
              if (!isOffline(entries.get(name))) throw outcome.error
            }
          } finally {
            listeners.delete(wentOffline!)
          }
        }
      } finally {
        waiting -= 1
      }
    },
    forget(name) {
      if (entries.delete(name)) changed()
    },
    close() {
      closed = true
      if (timer !== undefined) clock.clearTimeout(timer)
      timer = undefined
      for (const listener of listeners) listener()
      listeners.clear()
    },
  }
}

/**
 * The machines with liveness in front: the list reads a machine that stopped answering as
 * unreachable, and reading it keeps the probe going. A reconnect the person asks for starts the
 * machine over. Everything else is Core's, unchanged.
 */
export function withMachineLiveness(machines: Machines, liveness: MachineLiveness): Machines {
  return {
    ...machines,
    async list() {
      const listed = await machines.list()
      liveness.observe(listed)
      liveness.watch()
      return liveness.overlay(listed)
    },
    async reconnect(name) {
      const machine = await machines.reconnect(name)
      liveness.forget(name)
      return machine
    },
  }
}

/** Liveness over Core's machines: the probe runs `true` there; the dial uses ssh's own host. */
export function machineLivenessFor(
  machines: Machines,
  hostOf: (name: string) => string | undefined
): MachineLiveness {
  return createMachineLiveness({
    list: () => machines.list(),
    probe: (name) => machines.exec(name, { argv: ['true'], timeoutSeconds: 5 }),
    reconnect: (name) => machines.reconnect(name),
    ...(machines.dialable
      ? {
          dialable: async (name: string) => {
            const host = hostOf(name)
            return host === undefined ? undefined : machines.dialable!(host, DIAL_DEADLINE_MS)
          },
        }
      : {}),
  })
}
