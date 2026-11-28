import { beforeEach, expect, test } from 'bun:test'
import type { DevCommand, DevReply, Scope } from '@adea-ai/types/dev-runtime'
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import {
  launchDefaultHarnessTerminal,
  prepareDefaultHarnessTerminal,
} from '../src/lib/dev-harness-terminal'
import { forgetLaunchFacts } from '../src/lib/dev-launch-decision'

// The facts a launch reads are remembered while the app runs; every test starts without them.
beforeEach(() => forgetLaunchFacts())

const scope: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const runtimeSessionId = 'ses_1'
const installation = {
  id: 'inst-pi',
  scope,
  family: 'pi',
  displayName: 'Pi',
  eligibility: { eligible: true, blockers: [] },
  models: [{ id: 'pi-model', displayName: 'Pi model', capabilities: [] }],
}

const opencode = {
  id: 'inst-opencode',
  scope,
  family: 'opencode',
  displayName: 'OpenCode',
  eligibility: { eligible: true, blockers: [] },
  models: [{ id: 'opencode/big-pickle', displayName: 'Big Pickle', capabilities: [] }],
}

/** A runtime that answers every operation, holding the ones named in `gates` until released. */
function runtimeWith(
  gates: Partial<Record<string, Promise<void>>> = {},
  installations: readonly unknown[] = [installation]
) {
  const seen: string[] = []
  const launched: Record<string, unknown>[] = []
  const runtime = {
    execute: async (command: DevCommand) => {
      seen.push(command.operation)
      if (command.operation === 'dev.session.launchHarness')
        launched.push(command.body as Record<string, unknown>)
      await gates[command.operation]
      const items =
        command.operation === 'dev.session.list'
          ? [{ id: runtimeSessionId, generation: 4 }]
          : installations
      return {
        schemaVersion: 1,
        operation: command.operation,
        requestId: command.requestId,
        ok: true,
        observedAt: '2026-11-01T00:00:00.000Z',
        value: {
          scope,
          items,
          freshness: [],
          observedAt: '2026-11-01T00:00:00.000Z',
          terminalId: 'term_1',
        },
      } as unknown as DevReply
    },
  } as unknown as DevRuntimeService
  return { runtime, seen, launched }
}
const launch = (runtime: DevRuntimeService, signal?: AbortSignal) =>
  launchDefaultHarnessTerminal({
    client: { getWorkspace: async () => ({ agents: [] }) as never },
    runtime,
    workspaceId: scope.workspaceId,
    target: { scope, projectId: 'p', runtimeSessionId },
    selection: {},
    signal,
  })
const dispatches = (seen: readonly string[]) =>
  seen.filter((operation) => operation === 'dev.session.launchHarness').length

test('launches the default harness into a terminal', async () => {
  const { runtime, seen } = runtimeWith()
  expect(await launch(runtime)).toEqual({ ok: true, terminalId: 'term_1' })
  expect(dispatches(seen)).toBe(1)
})

test('a deadline during the inventory read answers at once and never dispatches', async () => {
  const gate = Promise.withResolvers<void>()
  const { runtime, seen } = runtimeWith({ 'dev.harness.inventory': gate.promise })
  const controller = new AbortController()
  const result = launch(runtime, controller.signal)
  controller.abort()
  expect(await result).toEqual({ ok: false, message: 'it took too long' })
  // The slow read answers after the deadline: the launch it would have led to stays unsent.
  gate.resolve()
  await new Promise((resolve) => setTimeout(resolve, 5))
  expect(dispatches(seen)).toBe(0)
})

test('a deadline during the session read never dispatches either', async () => {
  const gate = Promise.withResolvers<void>()
  const { runtime, seen } = runtimeWith({ 'dev.session.list': gate.promise })
  const controller = new AbortController()
  const result = launch(runtime, controller.signal)
  while (!seen.includes('dev.session.list')) await new Promise((resolve) => setTimeout(resolve, 0))
  controller.abort()
  expect(await result).toEqual({ ok: false, message: 'it took too long' })
  gate.resolve()
  await new Promise((resolve) => setTimeout(resolve, 5))
  expect(dispatches(seen)).toBe(0)
})

test('a deadline after dispatch still reports the terminal the launch produced', async () => {
  const gate = Promise.withResolvers<void>()
  const { runtime, seen } = runtimeWith({ 'dev.session.launchHarness': gate.promise })
  const controller = new AbortController()
  const result = launch(runtime, controller.signal)
  while (dispatches(seen) === 0) await new Promise((resolve) => setTimeout(resolve, 0))
  controller.abort()
  gate.resolve()
  expect(await result).toEqual({ ok: true, terminalId: 'term_1' })
  expect(dispatches(seen)).toBe(1)
})

test('an already aborted signal reads nothing', async () => {
  const { runtime, seen } = runtimeWith()
  expect(await launch(runtime, AbortSignal.abort())).toEqual({
    ok: false,
    message: 'it took too long',
  })
  expect(seen).toEqual([])
})

test('the default harness opens even when a chat last picked another harness', async () => {
  const { runtime, launched } = runtimeWith({}, [opencode, installation])
  const result = await launchDefaultHarnessTerminal({
    client: { getWorkspace: async () => ({ agents: [] }) as never },
    runtime,
    workspaceId: scope.workspaceId,
    target: { scope, projectId: 'p', runtimeSessionId },
    selection: { harnessId: 'opencode', modelId: 'opencode/big-pickle' },
  })
  expect(result).toEqual({ ok: true, terminalId: 'term_1' })
  // Pi is first in the default order; OpenCode's model does not ride along to it.
  expect(launched[0]?.['harnessInstallationId']).toBe('inst-pi')
  expect(launched[0]?.['modelId']).toBeUndefined()
})

test('a model last picked for the default harness rides along', async () => {
  const { runtime, launched } = runtimeWith({}, [opencode, installation])
  await launchDefaultHarnessTerminal({
    client: { getWorkspace: async () => ({ agents: [] }) as never },
    runtime,
    workspaceId: scope.workspaceId,
    target: { scope, projectId: 'p', runtimeSessionId },
    selection: { harnessId: 'pi', modelId: 'pi-model' },
  })
  expect(launched[0]?.['harnessInstallationId']).toBe('inst-pi')
  expect(launched[0]?.['modelId']).toBe('pi-model')
})

test('a prepared launch dispatches without waiting on the workspace or inventory reads again', async () => {
  const client = { getWorkspace: async () => ({ agents: [] }) as never }
  const ready = runtimeWith()
  await prepareDefaultHarnessTerminal({
    client,
    runtime: ready.runtime,
    workspaceId: scope.workspaceId,
    scope,
  })
  // The reads now hang: a launch that waited on them would never dispatch.
  const never = new Promise<void>(() => undefined)
  const { runtime, seen } = runtimeWith({ 'dev.harness.inventory': never })
  const result = await launchDefaultHarnessTerminal({
    client: { getWorkspace: () => never as never },
    runtime,
    workspaceId: scope.workspaceId,
    target: { scope, projectId: 'p', runtimeSessionId },
    selection: {},
  })
  expect(result).toEqual({ ok: true, terminalId: 'term_1' })
  expect(dispatches(seen)).toBe(1)
})
