// adea#394, device run 2026-12-18: with "Sleep idle agents" on, nothing slept while the window sat
// on the Agent view, because the plan only ran on Dev view's sidebar reads. The plan now runs on
// its own, for the whole workspace, from the projection and the host's run list.
import { afterEach, describe, expect, test } from 'bun:test'

import {
  showSessionHere,
  sleepIdleSessions,
  startIdleSessionSleep,
} from '../src/sleep/idle-sleep-scheduler'
import { onIdleSessionsSlept } from '../src/sleep/sleep-preference'

// The Settings choice lives in this device's storage; the test keeps one in memory.
const stored = new Map<string, string>()
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  },
})

const scope = { accountId: 'account-a', workspaceId: 'workspace-a', runtimeNodeId: 'node-a' }

const session = (id: string) => ({
  id,
  title: id,
  worktreeId: `wt-${id}`,
  state: 'active' as const,
  generation: 2,
  hasActivity: true,
})
const finished = (sessionId: string) => ({
  id: `run-${sessionId}`,
  runtimeSessionId: sessionId,
  state: 'awaiting_input',
  version: 4,
  terminalId: `term-${sessionId}`,
  reopensInTerminal: true,
})

function fakeRuntime(ids: readonly string[] = ['shown', 'idle'], refused = new Set<unknown>()) {
  const slept: Array<Record<string, unknown>> = []
  const runtime = {
    preferenceScope: () => scope,
    projection: async () => ({
      projects: [{ id: 'project-a', repoIds: [], branch: '', sessions: ids.map(session) }],
    }),
    execute: async (command: { operation: string; body: Record<string, unknown> }) => {
      if (command.operation === 'dev.harness.runs')
        return { ok: true, value: { items: ids.map(finished) } }
      if (command.operation === 'dev.session.sleep') {
        if (refused.has(command.body.runtimeSessionId))
          return { ok: false, error: { code: 'invalid_state', message: 'used recently' } }
        slept.push(command.body)
        return { ok: true, value: {} }
      }
      return { ok: false, error: { code: 'unsupported', message: command.operation } }
    },
  }
  return { runtime: runtime as never, slept }
}

const stops: Array<() => void> = []
afterEach(() => {
  for (const stop of stops.splice(0)) stop()
  localStorage.removeItem('adea.dev.sessionSleep.v1')
})

describe('idle sleep for the whole workspace (adea#394)', () => {
  test('a pass sleeps the idle sessions that are not on screen and says so', async () => {
    const { runtime, slept } = fakeRuntime()
    let heard = 0
    stops.push(onIdleSessionsSlept(() => (heard += 1)))
    const count = await sleepIdleSessions({
      runtime,
      shownSessionIds: new Set(['shown']),
      inFlight: new Set(),
      minutes: 30,
    })
    expect(count).toBe(1)
    expect(slept).toEqual([
      {
        runtimeSessionId: 'idle',
        expectedGeneration: 2,
        harnessRunId: 'run-idle',
        expectedRunVersion: 4,
        reason: 'idle',
        idleAfterMs: 30 * 60_000,
      },
    ])
    expect(heard).toBe(1)
  })

  test('a session shown in a window of its own stays awake until that window goes', async () => {
    const held = new Set<string>()
    const original = Object.getOwnPropertyDescriptor(navigator, 'locks')
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: {
        request: async (name: string, _options: unknown, run: () => Promise<void>) => {
          held.add(name)
          await run()
          held.delete(name)
        },
        query: async () => ({ held: [...held].map((name) => ({ name })) }),
      },
    })
    try {
      const { runtime, slept } = fakeRuntime()
      const pass = () =>
        sleepIdleSessions({
          runtime,
          shownSessionIds: new Set(['shown']),
          inFlight: new Set(),
          minutes: 30,
        })
      const closed = showSessionHere('idle')
      expect(await pass()).toBe(0)
      closed()
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(await pass()).toBe(1)
      expect(slept.map((body) => body.runtimeSessionId)).toEqual(['idle'])
    } finally {
      if (original) Object.defineProperty(navigator, 'locks', original)
      else delete (navigator as { locks?: unknown }).locks
    }
  })

  test('sessions the host refuses do not keep the ones after them awake', async () => {
    const busy = ['a', 'b', 'c', 'd']
    const idle = ['e', 'f', 'g', 'h', 'i']
    const { runtime, slept } = fakeRuntime([...busy, ...idle], new Set(busy))
    const pass = () =>
      sleepIdleSessions({ runtime, shownSessionIds: new Set(), inFlight: new Set(), minutes: 30 })
    expect(await pass()).toBe(4)
    expect(slept.map((body) => body.runtimeSessionId)).toEqual(['e', 'f', 'g', 'h'])
  })

  test('off in Settings, nothing is read or slept', async () => {
    const { runtime, slept } = fakeRuntime()
    expect(
      await sleepIdleSessions({
        runtime,
        shownSessionIds: new Set(),
        inFlight: new Set(),
        minutes: 0,
      })
    ).toBe(0)
    expect(slept).toEqual([])
  })

  test('the scheduler runs on its own timer, with no view mounted', async () => {
    localStorage.setItem('adea.dev.sessionSleep.v1', '15')
    const { runtime, slept } = fakeRuntime()
    stops.push(startIdleSessionSleep({ runtime, shownSessionIds: () => new Set(), tickMs: 5 }))
    const deadline = Date.now() + 2_000
    while (slept.length < 2 && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 5))
    expect(slept.map((body) => body.runtimeSessionId).toSorted()).toEqual(['idle', 'shown'])
  })
})
