import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test'
import type { DevCommand, DevReply, GitWatchSnapshot, Scope } from '@adea-ai/types/dev-runtime'

import type { DevRuntimeService } from '../src/platform'
import { watchPeerWorktree } from '../src/files/peer-worktree-watch'
import type { WorktreeContext } from '../src/files/worktree-context'
import { promisesSettled } from './until'

const previousDocument = (globalThis as { document?: unknown }).document
type Listener = () => void
const visibilityListeners = new Set<Listener>()
let pageHidden = false
const fakeDocument = {
  get hidden() {
    return pageHidden
  },
  get visibilityState() {
    return pageHidden ? 'hidden' : 'visible'
  },
  addEventListener(type: string, listener: Listener) {
    if (type === 'visibilitychange') visibilityListeners.add(listener)
  },
  removeEventListener(type: string, listener: Listener) {
    if (type === 'visibilitychange') visibilityListeners.delete(listener)
  },
}

beforeEach(() => {
  jest.useFakeTimers()
  pageHidden = false
  visibilityListeners.clear()
  ;(globalThis as { document?: unknown }).document = fakeDocument
})

afterEach(() => {
  jest.useRealTimers()
  ;(globalThis as { document?: unknown }).document = previousDocument
  visibilityListeners.clear()
  pageHidden = false
})

function setHidden(hidden: boolean): void {
  pageHidden = hidden
  for (const listener of Array.from(visibilityListeners)) listener()
}

async function advance(ms: number): Promise<void> {
  await jest.advanceTimersByTimeAsync(ms)
  await promisesSettled()
}

const scope: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const context: WorktreeContext = {
  worktreeId: 'wt-1',
  generation: 1,
  rootIdentity: { mtimeNs: '1', size: '1' },
}

const ok = (command: DevCommand, value: unknown): DevReply =>
  ({
    schemaVersion: 1,
    operation: command.operation,
    requestId: command.requestId,
    ok: true,
    value,
    observedAt: '2026-01-01T00:00:00.000Z',
  }) as DevReply

const refused = (command: DevCommand, code: string, retryable: boolean): DevReply =>
  ({
    schemaVersion: 1,
    operation: command.operation,
    requestId: command.requestId,
    ok: false,
    error: {
      code,
      message: code,
      retryable,
      observedAt: '2026-01-01T00:00:00.000Z',
    },
  }) as unknown as DevReply

const snapshot = (
  command: DevCommand,
  revision: number,
  overrides: Partial<GitWatchSnapshot> = {}
): GitWatchSnapshot => ({
  worktreeId: command.resource?.id ?? 'wt-1',
  generation: command.resource?.generation ?? 1,
  watcherId: 'watcher-1',
  mode: 'watching',
  revision,
  ...overrides,
})

type Handler = (command: DevCommand, call: number) => DevReply | Promise<DevReply>

function fakeRuntime(handler: Handler) {
  const commands: DevCommand[] = []
  const runtime = {
    state: () => ({ status: 'ready' }),
    execute: async (command: DevCommand) => {
      commands.push(command)
      return handler(command, commands.length)
    },
  } as unknown as DevRuntimeService
  return { runtime, commands }
}

function listen(runtime: DevRuntimeService, worktree: WorktreeContext = context) {
  const invalidations: Array<{
    worktreeId: string
    generation: number
    revision: number
    reason: string
    directories?: readonly string[] | 'all'
  }> = []
  let refences = 0
  const stop = watchPeerWorktree(
    runtime,
    scope,
    worktree,
    (event) => {
      invalidations.push(event)
    },
    () => {
      refences += 1
    }
  )
  return { stop, invalidations, refences: () => refences }
}

describe('shared peer worktree watch', () => {
  test('one poll per key fans out revisions to every subscriber', async () => {
    let revision = 0
    const machine = fakeRuntime((command) => ok(command, snapshot(command, ++revision)))
    const listeners = Array.from({ length: 4 }, () => listen(machine.runtime))
    await promisesSettled()
    expect(machine.commands.map((command) => command.operation)).toEqual(['dev.git.watch'])
    expect(visibilityListeners.size).toBe(1)
    for (const listener of listeners) {
      expect(listener.invalidations).toHaveLength(1)
      expect(listener.invalidations[0]).toMatchObject({
        worktreeId: 'wt-1',
        generation: 1,
        revision: 1,
        reason: 'tree_changed',
        directories: 'all',
      })
    }
    await advance(2_000)
    expect(machine.commands).toHaveLength(2)
    for (const listener of listeners) {
      expect(listener.invalidations).toHaveLength(2)
      expect(listener.invalidations[1]!.revision).toBe(2)
    }
    await advance(2_000)
    expect(machine.commands).toHaveLength(3)
    for (const listener of listeners) expect(listener.invalidations).toHaveLength(3)
    for (const listener of listeners) listener.stop()
    expect(visibilityListeners.size).toBe(0)
    expect(jest.getTimerCount()).toBe(0)
    await advance(4_000)
    expect(machine.commands).toHaveLength(3)
  })

  test('a late subscriber catches up to the current revision without another poll', async () => {
    let revision = 7
    const machine = fakeRuntime((command) => ok(command, snapshot(command, revision)))
    const first = listen(machine.runtime)
    await promisesSettled()
    expect(first.invalidations.map((event) => event.revision)).toEqual([7])

    const late = listen(machine.runtime)
    await promisesSettled()
    expect(machine.commands).toHaveLength(1)
    expect(late.invalidations.map((event) => event.revision)).toEqual([7])
    await advance(2_000)
    expect(first.invalidations.map((event) => event.revision)).toEqual([7])
    expect(late.invalidations.map((event) => event.revision)).toEqual([7])

    setHidden(true)
    const hidden = listen(machine.runtime)
    await promisesSettled()
    expect(hidden.invalidations).toHaveLength(0)
    setHidden(false)
    await promisesSettled()
    expect(hidden.invalidations.map((event) => event.revision)).toEqual([7])
    expect(first.invalidations).toHaveLength(1)
    expect(late.invalidations).toHaveLength(1)

    const gone = listen(machine.runtime)
    gone.stop()
    await promisesSettled()
    expect(gone.invalidations).toHaveLength(0)
    revision = 8
    await advance(2_000)
    expect(
      [first, late, hidden].map((entry) => entry.invalidations.map((event) => event.revision))
    ).toEqual([
      [7, 8],
      [7, 8],
      [7, 8],
    ])
    first.stop()
    late.stop()
    hidden.stop()
  })

  test('pauses while hidden and catches up once when visible again', async () => {
    let revision = 0
    const machine = fakeRuntime((command) => ok(command, snapshot(command, ++revision)))
    const left = listen(machine.runtime)
    const right = listen(machine.runtime)
    await promisesSettled()
    expect(machine.commands).toHaveLength(1)
    setHidden(true)
    expect(jest.getTimerCount()).toBe(0)
    await advance(10_000)
    expect(machine.commands).toHaveLength(1)
    expect([left.invalidations.length, right.invalidations.length]).toEqual([1, 1])
    setHidden(false)
    await promisesSettled()
    expect(machine.commands).toHaveLength(2)
    expect([left.invalidations.length, right.invalidations.length]).toEqual([2, 2])
    await advance(2_000)
    expect(machine.commands).toHaveLength(3)
    left.stop()
    right.stop()
  })

  test('does not poll while first subscribed on a hidden page', async () => {
    setHidden(true)
    let revision = 0
    const machine = fakeRuntime((command) => ok(command, snapshot(command, ++revision)))
    const listener = listen(machine.runtime)
    await promisesSettled()
    expect(machine.commands).toHaveLength(0)
    await advance(10_000)
    expect(machine.commands).toHaveLength(0)
    expect(listener.invalidations).toHaveLength(0)
    setHidden(false)
    await promisesSettled()
    expect(machine.commands).toHaveLength(1)
    expect(listener.invalidations).toHaveLength(1)
    listener.stop()
  })

  test('releases the poller, timer and listener when the last subscriber leaves', async () => {
    let revision = 0
    const machine = fakeRuntime((command) => ok(command, snapshot(command, ++revision)))
    const first = listen(machine.runtime)
    const second = listen(machine.runtime)
    await promisesSettled()
    expect(machine.commands).toHaveLength(1)
    first.stop()
    expect(visibilityListeners.size).toBe(1)
    await advance(2_000)
    expect(machine.commands).toHaveLength(2)
    expect(first.invalidations).toHaveLength(1)
    expect(second.invalidations).toHaveLength(2)
    second.stop()
    expect(visibilityListeners.size).toBe(0)
    expect(jest.getTimerCount()).toBe(0)
    await advance(10_000)
    expect(machine.commands).toHaveLength(2)
    const third = listen(machine.runtime)
    await promisesSettled()
    expect(machine.commands).toHaveLength(3)
    expect(third.invalidations).toHaveLength(1)
    expect(visibilityListeners.size).toBe(1)
    third.stop()
    expect(jest.getTimerCount()).toBe(0)
  })

  test('a reply landing after the last unsubscribe is not delivered to a new subscriber', async () => {
    const pending: Array<{
      command: DevCommand
      resolve: (reply: DevReply) => void
    }> = []
    const machine = fakeRuntime(
      (command) => new Promise<DevReply>((resolve) => pending.push({ command, resolve }))
    )
    const first = listen(machine.runtime)
    expect(machine.commands).toHaveLength(1)
    first.stop()
    expect(visibilityListeners.size).toBe(0)
    expect(jest.getTimerCount()).toBe(0)
    const second = listen(machine.runtime)
    expect(machine.commands).toHaveLength(2)
    const stale = pending[0]!
    stale.resolve(ok(stale.command, snapshot(stale.command, 9)))
    await promisesSettled()
    expect(second.invalidations).toHaveLength(0)
    expect(machine.commands).toHaveLength(2)
    const current = pending[1]!
    current.resolve(ok(current.command, snapshot(current.command, 1)))
    await promisesSettled()
    expect(second.invalidations).toHaveLength(1)
    expect(second.invalidations[0]!.revision).toBe(1)
    expect(jest.getTimerCount()).toBe(1)
    second.stop()
    expect(jest.getTimerCount()).toBe(0)
  })

  test('keys by worktree generation so a generation re-fence gets its own poll', async () => {
    let revision = 0
    const machine = fakeRuntime((command) => ok(command, snapshot(command, ++revision)))
    const gen1 = listen(machine.runtime, { ...context, generation: 1 })
    const gen2 = listen(machine.runtime, { ...context, generation: 2 })
    await promisesSettled()
    expect(machine.commands).toHaveLength(2)
    expect(machine.commands.map((command) => command.resource?.generation).toSorted()).toEqual([
      1, 2,
    ])
    expect(gen1.invalidations.map((event) => [event.generation, event.revision])).toEqual([[1, 1]])
    expect(gen2.invalidations.map((event) => [event.generation, event.revision])).toEqual([[2, 2]])
    gen1.stop()
    gen2.stop()
  })

  test('a snapshot fenced to another generation is ignored and stops that poller', async () => {
    const machine = fakeRuntime((command) => ok(command, snapshot(command, 1, { generation: 2 })))
    const listener = listen(machine.runtime)
    await promisesSettled()
    expect(machine.commands).toHaveLength(1)
    expect(listener.invalidations).toHaveLength(0)
    expect(visibilityListeners.size).toBe(0)
    expect(jest.getTimerCount()).toBe(0)
    await advance(10_000)
    expect(machine.commands).toHaveLength(1)
    listener.stop()
  })

  test('stale_generation asks every subscriber to refence after two seconds and stops', async () => {
    const machine = fakeRuntime((command) => refused(command, 'stale_generation', true))
    const left = listen(machine.runtime)
    const right = listen(machine.runtime)
    await promisesSettled()
    expect(machine.commands).toHaveLength(1)
    expect([left.refences(), right.refences()]).toEqual([0, 0])
    await advance(1_999)
    expect([left.refences(), right.refences()]).toEqual([0, 0])
    await advance(1)
    expect([left.refences(), right.refences()]).toEqual([1, 1])
    expect(visibilityListeners.size).toBe(0)
    await advance(10_000)
    expect(machine.commands).toHaveLength(1)
    left.stop()
    right.stop()
  })

  test('retryable errors and degraded snapshots back off to fifteen seconds; a non-retryable error stops', async () => {
    const machine = fakeRuntime((command, call) => {
      if (call === 1) return refused(command, 'remote_unavailable', true)
      if (call === 2) return ok(command, snapshot(command, 1, { mode: 'degraded' }))
      if (call === 3) return ok(command, snapshot(command, 2))
      return refused(command, 'permission_denied', false)
    })
    const listener = listen(machine.runtime)
    await promisesSettled()
    expect(machine.commands).toHaveLength(1)
    expect(listener.invalidations).toHaveLength(0)
    await advance(14_999)
    expect(machine.commands).toHaveLength(1)
    await advance(1)
    expect(machine.commands).toHaveLength(2)
    expect(listener.invalidations).toHaveLength(1)
    expect(listener.invalidations[0]!.revision).toBe(1)
    await advance(14_999)
    expect(machine.commands).toHaveLength(2)
    await advance(1)
    expect(machine.commands).toHaveLength(3)
    expect(listener.invalidations).toHaveLength(2)
    await advance(2_000)
    expect(machine.commands).toHaveLength(4)
    expect(listener.invalidations).toHaveLength(2)
    expect(visibilityListeners.size).toBe(0)
    await advance(30_000)
    expect(machine.commands).toHaveLength(4)
    listener.stop()
  })
})
