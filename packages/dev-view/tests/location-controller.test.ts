// The terminals of one location (an approved folder on an SSH machine), without a DOM: a location
// has no project session, the terminal list is the root's, a harness is named by family, and what a
// terminal shows is only what its program reported.
import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test'
import { createRoot, createSignal } from 'solid-js'

import type { DevCommand, DevReply, Scope, TerminalRecord } from '@adea-ai/types/dev-runtime'
import type { DevRuntimeService } from '../src/platform'
import { machineStatusFor } from '../src/machines/machine-status'
import {
  createLocationController,
  reconcileTerminals,
  terminalStatusLabel,
  type LocationRef,
} from '../src/locations/location-controller'
import { pause } from './until'

// Timers run on a fake clock that `pause` moves, so nothing here waits in real time.
beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(() => {
  jest.useRealTimers()
})

const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const REF: LocationRef = { rootId: 'root-1', machine: 'lab', runtimeSessionId: 'session-1' }
const settle = () => pause(5)

type World = {
  terminals: Partial<TerminalRecord>[]
  harnesses: { family: string; path: string | null }[]
  failing: Set<string>
}

function fakeRuntime(world: World) {
  const commands: DevCommand[] = []
  const runtime: DevRuntimeService = {
    state: () => ({ status: 'ready' }) as ReturnType<DevRuntimeService['state']>,
    capabilitySnapshot: async () => {
      throw new Error('not used')
    },
    execute: async (command): Promise<DevReply> => {
      commands.push(command)
      const base = {
        schemaVersion: 1 as const,
        operation: command.operation,
        requestId: command.requestId,
      }
      if (world.failing.has(command.operation))
        return {
          ...base,
          ok: false,
          error: { code: 'remote_unavailable', retryable: true, message: 'machine is down' },
        } as DevReply
      const ok = (value: unknown) => ({ ...base, ok: true, value }) as DevReply
      const body = command.body as Record<string, unknown>
      switch (command.operation) {
        case 'dev.terminal.list':
          return ok({
            items: world.terminals.filter((terminal) => terminal.worktreeId === body.worktreeId),
          })
        case 'dev.machine.harnesses':
          return ok({ items: world.harnesses })
        case 'dev.machine.terminalCreate':
        case 'dev.machine.harnessLaunch': {
          const created = {
            id: `t${world.terminals.length + 1}`,
            worktreeId: body.rootId as string,
            runtimeSessionId: REF.runtimeSessionId,
            state: 'running',
            generation: 1,
          } as Partial<TerminalRecord>
          world.terminals.push(created)
          return ok(created)
        }
        default:
          throw new Error(`unexpected operation ${command.operation}`)
      }
    },
  }
  return { runtime, commands }
}

const world = (overrides: Partial<World> = {}): World => ({
  terminals: [],
  harnesses: [
    { family: 'claude', path: '/home/dev/.local/bin/claude' },
    { family: 'codex', path: null },
  ],
  failing: new Set(),
  ...overrides,
})

async function withController(
  state: World,
  run: (
    controller: ReturnType<typeof createLocationController>,
    commands: DevCommand[]
  ) => Promise<void>,
  ref: () => LocationRef = () => REF,
  now?: () => number
) {
  const { runtime, commands } = fakeRuntime(state)
  await createRoot(async (dispose) => {
    try {
      const controller = createLocationController({
        runtime,
        scope: () => SCOPE,
        location: ref,
        ...(now ? { now } : {}),
      })
      await settle()
      await run(controller, commands)
    } finally {
      dispose()
    }
  })
}

describe('the polled terminal list', () => {
  test('a poll that observed the same terminals keeps the same list and records', async () => {
    const state = world({
      terminals: [
        { id: 'a', worktreeId: 'root-1', state: 'running' },
        { id: 'b', worktreeId: 'root-1', state: 'running' },
      ],
    })
    await withController(state, async (controller) => {
      const before = controller.terminals()
      // The runtime answers with fresh objects every time, as the bridge does.
      state.terminals = state.terminals.map((terminal) => ({ ...terminal }))
      await controller.refresh()
      expect(controller.terminals()).toBe(before)
      state.terminals = state.terminals.map((terminal) =>
        terminal.id === 'b' ? { ...terminal, title: 'renamed' } : { ...terminal }
      )
      await controller.refresh()
      const after = controller.terminals()
      expect(after).not.toBe(before)
      expect(after[0]).toBe(before[0]!)
      expect(after[1]).not.toBe(before[1]!)
    })
  })

  test('reconciles by id, keeping unchanged records and dropping gone ones', () => {
    const a = { id: 'a', state: 'running' } as TerminalRecord
    const b = { id: 'b', state: 'running' } as TerminalRecord
    const previous = [a, b]
    expect(reconcileTerminals(previous, [{ ...a }, { ...b }])).toBe(previous)
    const next = reconcileTerminals(previous, [{ ...b }])
    expect(next).toEqual([b])
    expect(next[0]).toBe(b)
  })

  // adea#346: the buttons are named by position, so a host listing the same terminals in another
  // order renamed them and moved another terminal's button under the person's click.
  test('terminals already listed keep their places whatever order the host lists them in', () => {
    const a = { id: 'a', state: 'running' } as TerminalRecord
    const b = { id: 'b', state: 'running' } as TerminalRecord
    const c = { id: 'c', state: 'running' } as TerminalRecord
    const previous = [a, b, c]
    expect(reconcileTerminals(previous, [{ ...c }, { ...a }, { ...b }])).toBe(previous)
    const d = { id: 'd', state: 'running' } as TerminalRecord
    const next = reconcileTerminals(previous, [{ ...d }, { ...c }, { ...a }])
    expect(next.map((terminal) => terminal.id)).toEqual(['a', 'c', 'd'])
    expect(next[0]).toBe(a)
  })
})

describe('a location', () => {
  test('lists the root’s terminals by the root and its derived session, never by a project', async () => {
    const state = world({
      terminals: [
        { id: 'a', worktreeId: 'root-1', state: 'running' },
        { id: 'b', worktreeId: 'other-root', state: 'running' },
        { id: 'c', worktreeId: 'root-1', state: 'exited' },
      ],
    })
    await withController(state, async (controller, commands) => {
      expect(controller.terminals().map((terminal) => terminal.id)).toEqual(['a'])
      expect(controller.selectedId()).toBe('a')
      const list = commands.find((command) => command.operation === 'dev.terminal.list')
      expect(list?.body).toMatchObject({ worktreeId: 'root-1', runtimeSessionId: 'session-1' })
    })
  })

  test('only harnesses the machine has are offered', async () => {
    await withController(world(), async (controller) => {
      expect(controller.harnesses().map((harness) => harness.family)).toEqual(['claude', 'codex'])
      expect(controller.harnesses().filter((harness) => harness.path !== null)).toHaveLength(1)
    })
  })

  test('a new terminal and a harness launch name the root and a family, nothing else', async () => {
    await withController(world(), async (controller, commands) => {
      await controller.newTerminal()
      await controller.launchHarness('claude')
      const create = commands.find((command) => command.operation === 'dev.machine.terminalCreate')
      const launch = commands.find((command) => command.operation === 'dev.machine.harnessLaunch')
      expect(create?.body).toMatchObject({ rootId: 'root-1' })
      expect(launch?.body).toMatchObject({ rootId: 'root-1', family: 'claude' })
      expect(Object.keys(launch!.body as object).toSorted()).toEqual([
        'cols',
        'family',
        'rootId',
        'rows',
      ])
      expect(controller.terminals()).toHaveLength(2)
      expect(controller.selectedId()).toBe('t2')
    })
  })

  // adea#349: a stale OpenCode server on the machine made every new OpenCode tab exit at once, and
  // the tab just vanished. A harness gone right after it started is now said.
  test('a harness that exits right after it starts says so; a later exit does not', async () => {
    let clock = 1_000
    const state = world()
    await withController(
      state,
      async (controller) => {
        await controller.launchHarness('claude')
        expect(controller.error()).toBeUndefined()
        state.terminals = state.terminals.map((terminal) => ({ ...terminal, state: 'exited' }))
        clock += 2_000
        await controller.refresh()
        expect(controller.error()).toBe(
          'Claude Code exited right after it started. Open a terminal here and run it to see why.'
        )
        // A harness that ran a while and then ended was ended on purpose: nothing is said.
        await controller.launchHarness('claude')
        expect(controller.error()).toBeUndefined()
        clock += 60_000
        await controller.refresh()
        state.terminals = []
        await controller.refresh()
        expect(controller.error()).toBeUndefined()
        // A plain terminal is never reported.
        await controller.newTerminal()
        state.terminals = []
        await controller.refresh()
        expect(controller.error()).toBeUndefined()
      },
      () => REF,
      () => clock
    )
  })

  test('a failure is a message beside the pane, not a thrown error', async () => {
    const state = world({ failing: new Set(['dev.machine.harnessLaunch']) })
    await withController(state, async (controller) => {
      await controller.launchHarness('claude')
      expect(controller.error()).toBe('machine is down')
      expect(controller.busy()).toBe(false)
    })
  })

  test('a start shows as busy until it ends, so the pane can say it is waiting (adea#341)', async () => {
    const state = world()
    const { runtime } = fakeRuntime(state)
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => (release = resolve))
    const slow: DevRuntimeService = {
      ...runtime,
      execute: async (command) => {
        if (command.operation === 'dev.machine.terminalCreate') await gate
        return runtime.execute(command)
      },
    }
    await createRoot(async (dispose) => {
      try {
        const controller = createLocationController({
          runtime: slow,
          scope: () => SCOPE,
          location: () => REF,
        })
        await settle()
        const started = controller.newTerminal()
        await settle()
        expect(controller.busy()).toBe(true)
        release?.()
        await started
        expect(controller.busy()).toBe(false)
        expect(controller.terminals().map((terminal) => terminal.id)).toEqual(['t1'])
      } finally {
        dispose()
      }
    })
  })

  test('an offline refusal marks the machine offline for every surface (adea#341)', async () => {
    const state = world({ failing: new Set(['dev.machine.terminalCreate']) })
    const status = machineStatusFor(SCOPE)
    status.observe([{ name: REF.machine, state: 'connected' }], Date.now() - 1_000)
    await withController(state, async (controller) => {
      await controller.newTerminal()
      expect(controller.error()).toBe('machine is down')
      expect(status.connectionOf(REF.machine)).toBe('unreachable')
    })
  })

  test('a failed read of the terminals clears once the machine answers again', async () => {
    const state = world({ failing: new Set(['dev.terminal.list']) })
    await withController(state, async (controller) => {
      expect(controller.error()).toBe('machine is down')
      state.failing.clear()
      await controller.refresh()
      expect(controller.error()).toBeUndefined()
    })
  })

  test('a failed start stays shown across a poll that read the terminals', async () => {
    const state = world({ failing: new Set(['dev.machine.harnessLaunch']) })
    await withController(state, async (controller) => {
      await controller.launchHarness('claude')
      await controller.refresh()
      expect(controller.error()).toBe('machine is down')
    })
  })

  test('a reply for a folder the person has left is dropped', async () => {
    const state = world({ terminals: [{ id: 'a', worktreeId: 'root-1', state: 'running' }] })
    let current = REF
    await withController(
      state,
      async (controller) => {
        state.terminals.push({ id: 'z', worktreeId: 'root-1', state: 'running' })
        const pending = controller.refresh()
        current = { ...REF, rootId: 'root-2' }
        await pending
        // The reply was for root-1, which the person has left: it changes nothing.
        expect(controller.terminals().map((terminal) => terminal.id)).toEqual(['a'])
      },
      () => current
    )
  })
})

describe('what a terminal shows', () => {
  test('is only what its program reported', () => {
    expect(terminalStatusLabel(undefined)).toBeUndefined()
    expect(terminalStatusLabel({ state: 'working' })).toBe('Working')
    expect(terminalStatusLabel({ state: 'blocked', kind: 'permission' })).toBe(
      'Needs you (permission)'
    )
    expect(terminalStatusLabel({ state: 'blocked' })).toBe('Needs you')
    expect(terminalStatusLabel({ state: 'error' })).toBe('Error')
  })
})

// adea#341: the click that brought Terminal 1 to the front did not hold while OpenCode was busy.
describe('the terminal in front stays where the person put it', () => {
  test('a start that answers after the person picked another terminal leaves that one in front', async () => {
    const state = world({ terminals: [{ id: 't1', worktreeId: 'root-1', state: 'running' }] })
    const { runtime } = fakeRuntime(state)
    let release: (() => void) | undefined
    const slow: DevRuntimeService = {
      ...runtime,
      execute: async (command) => {
        if (command.operation === 'dev.machine.harnessLaunch')
          await new Promise<void>((resolve) => (release = resolve))
        return runtime.execute(command)
      },
    }
    await createRoot(async (dispose) => {
      try {
        const controller = createLocationController({
          runtime: slow,
          scope: () => SCOPE,
          location: () => REF,
        })
        await settle()
        const launching = controller.launchHarness('claude')
        await settle()
        controller.select('t1')
        release?.()
        await launching
        expect(controller.terminals().map((terminal) => terminal.id)).toEqual(['t1', 't2'])
        expect(controller.selectedId()).toBe('t1')
      } finally {
        dispose()
      }
    })
  })

  test('a start the person did not interrupt brings the new terminal to the front', async () => {
    const state = world({ terminals: [{ id: 't1', worktreeId: 'root-1', state: 'running' }] })
    await withController(state, async (controller) => {
      await controller.newTerminal()
      expect(controller.selectedId()).toBe('t2')
    })
  })

  test('one list read that misses the terminal in front does not move the front', async () => {
    const state = world({
      terminals: [
        { id: 't1', worktreeId: 'root-1', state: 'running' },
        { id: 't2', worktreeId: 'root-1', state: 'running' },
      ],
    })
    await withController(state, async (controller) => {
      controller.select('t1')
      const all = state.terminals
      state.terminals = all.filter((terminal) => terminal.id !== 't1')
      await controller.refresh()
      expect(controller.selectedId()).toBe('t1')
      state.terminals = all
      await controller.refresh()
      expect(controller.selectedId()).toBe('t1')
      // Gone for good: the next read that misses it again moves the front.
      state.terminals = all.filter((terminal) => terminal.id !== 't1')
      await controller.refresh()
      await controller.refresh()
      expect(controller.selectedId()).toBe('t2')
    })
  })

  test('a start on a slow machine holds up no terminal in the folder opened next', async () => {
    const state = world()
    const [ref, setRef] = createSignal(REF)
    const { runtime } = fakeRuntime(state)
    const slow: DevRuntimeService = {
      ...runtime,
      execute: async (command) =>
        (command.body as { rootId?: string }).rootId === 'root-1'
          ? new Promise<never>(() => undefined)
          : runtime.execute(command),
    }
    await createRoot(async (dispose) => {
      try {
        const controller = createLocationController({
          runtime: slow,
          scope: () => SCOPE,
          location: ref,
        })
        await settle()
        void controller.newTerminal()
        await settle()
        expect(controller.busy()).toBe(true)
        setRef({ ...REF, rootId: 'root-2' })
        await settle()
        expect(controller.busy()).toBe(false)
        await controller.newTerminal()
        expect(controller.terminals().map((terminal) => terminal.id)).toEqual(['t1'])
      } finally {
        dispose()
      }
    })
  })
})
