// adea#341: a machine whose link dropped read Connected for 51-65 s (Core's ssh keepalives), and
// one that came back read offline for 6-22 s more (Core's redial backoff). Liveness tells both
// within a few seconds. A fake clock, a fake Core list, fake probes: no ssh, no machine.
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { machineTerminalTargets } from '../shell/src/dev-runtime/machines/register'
import { registerTerminalRuntime } from '../shell/src/dev-runtime/terminal/register'

import {
  createMachineLiveness,
  DIAL_INTERVAL_MS,
  NOT_ANSWERING,
  PROBE_DEADLINE_MS,
  PROBE_INTERVAL_MS,
  WATCH_IDLE_MS,
  withMachineLiveness,
  type LivenessClock,
} from '../shell/src/herdr-core/machine-liveness'
import type { Machines } from '../shell/src/herdr-core/machines'

type State = 'connecting' | 'connected' | 'needs_login' | 'unreachable'

/** A clock the test moves: timers run in order as time passes. */
function fakeClock() {
  let now = 0
  let nextId = 1
  const timers = new Map<number, { at: number; run: () => void }>()
  const clock: LivenessClock = {
    now: () => now,
    setTimeout: (run, ms) => {
      const id = nextId++
      timers.set(id, { at: now + ms, run })
      return id
    },
    clearTimeout: (handle) => {
      timers.delete(handle as number)
    },
  }
  const flush = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve()
  }
  /** Moves time forward by `ms`, running every timer that falls due and the work it starts. */
  async function advance(ms: number) {
    const end = now + ms
    for (;;) {
      await flush()
      const due = [...timers.entries()]
        .filter(([, timer]) => timer.at <= end)
        .toSorted((left, right) => left[1].at - right[1].at)[0]
      if (!due) break
      timers.delete(due[0])
      now = Math.max(now, due[1].at)
      due[1].run()
    }
    now = end
    await flush()
  }
  return { clock, advance, now: () => now }
}

/** A machine whose link the test cuts and mends; its host's port follows the link. */
function fakeMachine(clock: ReturnType<typeof fakeClock>) {
  let state: State = 'connected'
  let linkUp = true
  /** Probes waiting on a dead link: they answer when it comes back, as TCP retransmits would. */
  const stalled: (() => void)[] = []
  const calls = { probes: 0, reconnects: 0, dials: 0 }
  const liveness = createMachineLiveness({
    clock: clock.clock,
    list: async () => [{ name: 'vm103', state }],
    probe: () => {
      calls.probes += 1
      if (linkUp) return Promise.resolve({ code: 0 })
      return new Promise((resolve) => stalled.push(() => resolve({ code: 0 })))
    },
    reconnect: async () => {
      calls.reconnects += 1
      if (linkUp) state = 'connected'
      return {}
    },
    dialable: async () => {
      calls.dials += 1
      return linkUp
    },
  })
  return {
    liveness,
    calls,
    setState: (next: State) => {
      state = next
    },
    cut: () => {
      linkUp = false
    },
    mend: () => {
      linkUp = true
    },
    /** The link carries what was stalled on it (an outage short enough for TCP to recover). */
    deliver: () => {
      for (const answer of stalled.splice(0)) answer()
    },
    read: async () => liveness.overlay([{ name: 'vm103', state }]),
  }
}

describe('machine liveness (adea#341)', () => {
  test('a dropped link reads offline within about 5 s while Core still says connected', async () => {
    const clock = fakeClock()
    const machine = fakeMachine(clock)
    machine.liveness.watch()
    await clock.advance(3 * PROBE_INTERVAL_MS)
    expect((await machine.read())[0]!.state).toBe('connected')

    machine.cut()
    const cutAt = clock.now()
    let offlineAt: number | undefined
    for (let step = 0; step < 20 && offlineAt === undefined; step++) {
      await clock.advance(250)
      machine.liveness.watch()
      if ((await machine.read())[0]!.state === 'unreachable') offlineAt = clock.now()
    }
    expect(offlineAt).toBeDefined()
    expect(offlineAt! - cutAt).toBeLessThanOrEqual(PROBE_INTERVAL_MS + 2 * PROBE_DEADLINE_MS)
    expect((await machine.read())[0]!.why).toBe(NOT_ANSWERING)
    expect(machine.liveness.offline('vm103')).toBe(true)
  })

  test('one slow answer is not offline: two misses in a row are', async () => {
    const clock = fakeClock()
    let answer: (() => void) | undefined
    let probes = 0
    const liveness = createMachineLiveness({
      clock: clock.clock,
      list: async () => [{ name: 'vm103', state: 'connected' as const }],
      probe: () => {
        probes += 1
        // The first probe answers late (a slow link); every later one at once.
        if (probes === 1) return new Promise((resolve) => (answer = () => resolve({})))
        return Promise.resolve({})
      },
      reconnect: async () => ({}),
    })
    liveness.watch()
    await clock.advance(PROBE_DEADLINE_MS + 10)
    // One miss, then an answer to the probe asked again: still connected.
    expect(liveness.offline('vm103')).toBe(false)
    answer?.()
    await clock.advance(5 * PROBE_INTERVAL_MS)
    expect(liveness.offline('vm103')).toBe(false)
  })

  test('a link that carries again reads connected at the first answer', async () => {
    const clock = fakeClock()
    const machine = fakeMachine(clock)
    machine.liveness.watch()
    machine.cut()
    await clock.advance(PROBE_INTERVAL_MS + 2 * PROBE_DEADLINE_MS + 10)
    expect(machine.liveness.offline('vm103')).toBe(true)
    machine.mend()
    machine.deliver()
    await clock.advance(1)
    expect(machine.liveness.offline('vm103')).toBe(false)
    expect((await machine.read())[0]!.state).toBe('connected')
  })

  test('when Core gave the machine up, Core is asked to dial as soon as its host answers', async () => {
    const clock = fakeClock()
    const machine = fakeMachine(clock)
    machine.cut()
    machine.setState('unreachable')
    machine.liveness.watch()
    await clock.advance(3 * DIAL_INTERVAL_MS)
    // The host takes no connection: Core is left to its own backoff.
    expect(machine.calls.dials).toBeGreaterThan(0)
    expect(machine.calls.reconnects).toBe(0)

    machine.mend()
    const mendedAt = clock.now()
    let backAt: number | undefined
    for (let step = 0; step < 40 && backAt === undefined; step++) {
      await clock.advance(250)
      machine.liveness.watch()
      if ((await machine.read())[0]!.state === 'connected') backAt = clock.now()
    }
    expect(backAt).toBeDefined()
    expect(backAt! - mendedAt).toBeLessThanOrEqual(DIAL_INTERVAL_MS + PROBE_INTERVAL_MS)
    expect(machine.calls.reconnects).toBe(1)
  })

  test('a machine that needs a login is never dialled behind the person', async () => {
    const clock = fakeClock()
    const machine = fakeMachine(clock)
    machine.setState('needs_login')
    machine.liveness.watch()
    await clock.advance(5 * DIAL_INTERVAL_MS)
    expect(machine.calls.dials).toBe(0)
    expect(machine.calls.reconnects).toBe(0)
  })

  test('nothing is probed once nothing has asked about the machines for a while', async () => {
    const clock = fakeClock()
    const machine = fakeMachine(clock)
    machine.liveness.watch()
    await clock.advance(WATCH_IDLE_MS + 2 * PROBE_INTERVAL_MS)
    const probes = machine.calls.probes
    await clock.advance(10 * PROBE_INTERVAL_MS)
    expect(machine.calls.probes).toBe(probes)
  })

  test('whileReachable waits for a machine that went offline mid-step and runs the step again', async () => {
    const clock = fakeClock()
    const machine = fakeMachine(clock)
    machine.liveness.watch()
    await clock.advance(PROBE_INTERVAL_MS)
    let runs = 0
    const step = () => {
      runs += 1
      // The first run hangs on the dead link (as machine.exec did for 30 s).
      return runs === 1 ? new Promise<string>(() => undefined) : Promise.resolve('ready')
    }
    machine.cut()
    let settled: string | undefined
    const result = machine.liveness
      .whileReachable('vm103', step, { waitMs: 120_000, gaveUp: () => new Error('gave up') })
      .then((value) => (settled = value))
    await clock.advance(PROBE_INTERVAL_MS + 2 * PROBE_DEADLINE_MS + 10)
    expect(machine.liveness.offline('vm103')).toBe(true)
    expect(settled).toBeUndefined()
    expect(runs).toBe(1)
    machine.mend()
    machine.deliver()
    await clock.advance(PROBE_INTERVAL_MS)
    expect(await result).toBe('ready')
    expect(runs).toBe(2)
  })

  test('whileReachable gives up with the given refusal after the wait', async () => {
    const clock = fakeClock()
    const machine = fakeMachine(clock)
    machine.setState('unreachable')
    machine.cut()
    let refused: unknown
    const result = machine.liveness
      .whileReachable('vm103', async () => 'never', {
        waitMs: 10_000,
        gaveUp: () => ({ code: 'remote_unavailable' }),
      })
      .catch((error: unknown) => (refused = error))
    await clock.advance(10_001)
    await result
    expect(refused).toEqual({ code: 'remote_unavailable' })
  })

  test('the machine list reads through liveness and a reconnect starts the machine over', async () => {
    const clock = fakeClock()
    let state: State = 'connected'
    let linkUp = true
    const liveness = createMachineLiveness({
      clock: clock.clock,
      list: async () => [{ name: 'vm103', state }],
      probe: () => (linkUp ? Promise.resolve({}) : new Promise(() => undefined)),
      reconnect: async () => ({}),
    })
    const info = (name: string) => ({
      name,
      hostname: 'vm103',
      state,
      version: '0.1.16',
      temporary: false,
    })
    const core = {
      list: async () => [info('vm103')],
      reconnect: async (name: string) => {
        state = 'connected'
        return info(name)
      },
    } as unknown as Machines
    const machines = withMachineLiveness(core, liveness)
    expect((await machines.list())[0]!.state).toBe('connected')
    linkUp = false
    await clock.advance(PROBE_INTERVAL_MS + 2 * PROBE_DEADLINE_MS + 10)
    expect((await machines.list())[0]!.state).toBe('unreachable')
    linkUp = true
    await machines.reconnect('vm103')
    expect((await machines.list())[0]!.state).toBe('connected')
  })
})

/** Keeps the watch alive for `seconds`, as the machine list read every second does. */
async function watchFor(
  clock: ReturnType<typeof fakeClock>,
  liveness: { watch(): void },
  seconds: number
) {
  for (let second = 0; second < seconds; second++) {
    liveness.watch()
    await clock.advance(PROBE_INTERVAL_MS)
  }
}

describe('machine liveness probe cadence', () => {
  test('a refused probe is asked again on the next cycle, never in a loop that starves the timers', async () => {
    const clock = fakeClock()
    let asks = 0
    const liveness = createMachineLiveness({
      clock: clock.clock,
      list: async () => [{ name: 'vm103', state: 'connected' as const }],
      // Core's connection is gone: every run is refused at once. The cap only bounds the test if
      // an at-once retry ever loops; a loop would ask a thousand times in this one turn.
      probe: () => {
        asks += 1
        return asks > 1000 ? Promise.resolve({}) : Promise.reject(new Error('unavailable'))
      },
      reconnect: async () => ({}),
    })
    await watchFor(clock, liveness, 5)
    // One ask per second: at 0 through 5 seconds.
    expect(asks).toBe(6)
    expect(liveness.offline('vm103')).toBe(true)
  })
})

describe('a terminal started as the machine drops (adea#341)', () => {
  test('waits for the machine instead of a 30 s Core timeout, then starts once', async () => {
    const scope = {
      accountId: '00000000-0000-4000-8000-000000000001',
      workspaceId: '00000000-0000-4000-8000-000000000002',
      runtimeNodeId: '00000000-0000-4000-8000-000000000003',
    }
    const clock = fakeClock()
    const machine = fakeMachine(clock)
    machine.liveness.watch()
    await clock.advance(PROBE_INTERVAL_MS)

    // Core: terminal.run makes a terminal on the machine; the test counts them.
    const mirror = new Map<string, Record<string, unknown>>()
    let runs = 0
    const connection = {
      request: async (method: string, params: Record<string, unknown>) => {
        if (method !== 'terminal.run') return {}
        runs += 1
        const record = {
          address: `vm103/t${runs}`,
          argv: params.argv,
          cols: 80,
          rows: 24,
          cwd: params.cwd,
          created_ms: 1_000,
          keep: params.keep,
          labels: params.labels,
          name: params.name,
          pid: null,
          reported: false,
          state: 'live',
          title: '',
          turn: 0,
        }
        mirror.set(record.address, record)
        return record
      },
    }
    const core = {
      state: () => ({ status: 'ready' }),
      ready: Promise.resolve(),
      connection: () => connection,
      terminals: () => mirror,
      onEvent: () => () => undefined,
      onTerminals: () => () => undefined,
      onState: () => () => undefined,
      close: () => undefined,
    }
    // Proving the folder hangs on the dead link the first time, as machine.exec did.
    let proofs = 0
    const roots = {
      roots: () => [{ id: 'root-1', machine: 'vm103', runtimeSessionId: 'location-session' }],
      resolve: (rootId: string) => {
        proofs += 1
        if (proofs === 1) return new Promise(() => undefined)
        return Promise.resolve({
          kind: 'directory',
          path: '/srv/project',
          root: { id: rootId, machine: 'vm103', runtimeSessionId: 'location-session' },
        })
      },
    }
    const providers = new Map<string, (command: unknown) => Promise<unknown>>()
    const work = mkdtempSync(join(tmpdir(), 'adea-liveness-'))
    try {
      registerTerminalRuntime({
        authority: {
          registerCommandProvider: (operation: string, handler: unknown) =>
            providers.set(operation, handler as (command: unknown) => Promise<unknown>),
          mintStreamGrant: () => ({ grantId: 'grant-1', expiresAt: new Date().toISOString() }),
        } as never,
        gateway: { registerStreamHandler: () => undefined } as never,
        core: core as never,
        scope,
        runtimeRoot: work,
        resolveWorktreeRoot: () => null,
        resolveSessionGeneration: () => undefined,
        assertSessionInputAvailable: () => undefined,
        ...machineTerminalTargets({
          machines: { list: async () => machine.read() } as never,
          roots: roots as never,
          meta: { describe: () => ({ nickname: 'vm103' }) } as never,
          liveness: machine.liveness,
        }),
      })
      machine.cut()
      let created: unknown
      const start = providers.get('dev.machine.terminalCreate')!({
        scope,
        body: { rootId: 'root-1', cols: 80, rows: 24 },
      }).then((value) => (created = value))
      await clock.advance(PROBE_INTERVAL_MS + 2 * PROBE_DEADLINE_MS + 10)
      // Offline, and still waiting: nothing started, nothing refused.
      expect(machine.liveness.offline('vm103')).toBe(true)
      expect(created).toBeUndefined()
      expect(runs).toBe(0)
      machine.mend()
      machine.deliver()
      await clock.advance(PROBE_INTERVAL_MS)
      await start
      expect(created).toMatchObject({ worktreeId: 'root-1' })
      expect(proofs).toBe(2)
      expect(runs).toBe(1)
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
  })
})
