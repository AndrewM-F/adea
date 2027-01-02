import { beforeEach, expect, test } from 'bun:test'
import type { DevCommand, DevReply, Scope } from '@adea-ai/types/dev-runtime'
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import {
  launchDefaultHarnessTerminal,
  prepareDefaultHarnessTerminal,
} from '../src/lib/dev-harness-terminal'
import { forgetLaunchFacts } from '../src/lib/dev-launch-decision'
import { harnessOrder } from '@adea-ai/workspace-ui/harness-order'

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

const signedOut = {
  ...installation,
  id: 'inst-claude',
  family: 'claude-code',
  displayName: 'Claude Code',
  auth: 'required',
  eligibility: { eligible: false, blockers: [{ code: 'auth_required', message: 'sign in' }] },
}

test('a harness that is installed but signed out is named, never called missing', async () => {
  const { runtime, seen } = runtimeWith({}, [signedOut])
  const result = await launch(runtime)
  expect(result).toMatchObject({ ok: false, unstarted: { name: 'Claude Code', signedOut: true } })
  expect(result).not.toHaveProperty('noHarness')
  expect(dispatches(seen)).toBe(0)
  expect(await launch(runtimeWith({}, []).runtime)).toMatchObject({ ok: false, noHarness: true })
})

test('a harness signed in to since the last launch starts with the next one', async () => {
  const before = runtimeWith({}, [signedOut])
  expect(await launch(before.runtime)).toMatchObject({ ok: false })
  const { runtime } = runtimeWith({}, [
    { ...signedOut, auth: 'ready', eligibility: { eligible: true, blockers: [] } },
  ])
  expect(await launch(runtime)).toEqual({ ok: true, terminalId: 'term_1' })
})

test('a launch that joined a read from before an install reads again', async () => {
  const installed: unknown[] = []
  const { runtime, seen } = runtimeWith({}, installed)
  const waiting: (() => void)[] = []
  const start = (harness?: string) =>
    launchDefaultHarnessTerminal({
      client: {
        getWorkspace: () =>
          new Promise((resolve) => waiting.push(() => resolve({ agents: [] } as never))),
      },
      runtime,
      workspaceId: scope.workspaceId,
      target: { scope, projectId: 'p', runtimeSessionId },
      selection: {},
      ...(harness ? { harness } : {}),
    })
  const inventoryReads = () => seen.filter((entry) => entry === 'dev.harness.inventory').length
  const first = start()
  while (inventoryReads() < 1 || waiting.length < 1) await new Promise((r) => setTimeout(r, 1))
  await new Promise((r) => setTimeout(r, 5))
  installed.push(installation)
  const second = start()
  const named = start('pi')
  const release = setInterval(() => waiting.splice(0).forEach((answer) => answer()), 1)
  try {
    await first
    expect(await second).toEqual({ ok: true, terminalId: 'term_1' })
    expect(await named).toEqual({ ok: true, terminalId: 'term_1' })
  } finally {
    clearInterval(release)
  }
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

/** Claude Code found on disk and not run yet: Settings lists it, the runtime probes it on launch. */
const uncheckedClaude = {
  id: 'inst-claude',
  scope,
  family: 'claude-code',
  displayName: 'Claude Code',
  health: 'degraded',
  eligibility: {
    eligible: false,
    blockers: [
      {
        code: 'unavailable',
        message: 'installation has not been checked yet; rescan harnesses to check it',
      },
    ],
  },
  models: [],
}

/** Runs `body` with `family` first in the device's harness order, then puts the order back. */
async function withDefault(family: string, body: () => Promise<void>) {
  const original = harnessOrder.current()
  harnessOrder.makeDefault(family)
  try {
    await body()
  } finally {
    harnessOrder.makeDefault(original[0]!)
  }
}

test('the default Settings shows starts even before it was ever run, not Pi below it', async () => {
  await withDefault('claude-code', async () => {
    const { runtime, launched } = runtimeWith({}, [installation, uncheckedClaude])
    expect(await launch(runtime)).toEqual({ ok: true, terminalId: 'term_1' })
    expect(launched[0]?.['harnessInstallationId']).toBe('inst-claude')
  })
})

test('a signed-out or unhealthy default is passed over for the next installed harness', async () => {
  await withDefault('claude-code', async () => {
    for (const blocked of [
      {
        ...uncheckedClaude,
        eligibility: { eligible: false, blockers: [{ code: 'auth_required', message: 'x' }] },
      },
      {
        ...uncheckedClaude,
        health: 'unhealthy',
        eligibility: { eligible: false, blockers: [{ code: 'unavailable', message: 'x' }] },
      },
    ]) {
      forgetLaunchFacts()
      const { runtime, launched } = runtimeWith({}, [installation, blocked])
      expect(await launch(runtime)).toEqual({ ok: true, terminalId: 'term_1' })
      expect(launched[0]?.['harnessInstallationId']).toBe('inst-pi')
    }
  })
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

test('a remembered model is not named for a harness whose terminal takes none', async () => {
  const goose = { ...installation, id: 'inst-goose', family: 'goose' }
  const { runtime, launched } = runtimeWith({}, [goose])
  await launchDefaultHarnessTerminal({
    client: { getWorkspace: async () => ({ agents: [] }) as never },
    runtime,
    workspaceId: scope.workspaceId,
    target: { scope, projectId: 'p', runtimeSessionId },
    selection: { harnessId: 'goose', modelId: 'pi-model' },
    harness: 'goose',
  })
  expect(launched[0]?.['harnessInstallationId']).toBe('inst-goose')
  expect(launched[0]).not.toHaveProperty('modelId')
})

test('a harness picked for a new pane starts as itself, alongside the running agent', async () => {
  const { runtime, launched } = runtimeWith({}, [installation, opencode])
  const result = await launchDefaultHarnessTerminal({
    client: { getWorkspace: async () => ({ agents: [] }) as never },
    runtime,
    workspaceId: scope.workspaceId,
    target: { scope, projectId: 'p', runtimeSessionId },
    selection: { harnessId: 'pi', modelId: 'pi-model' },
    harness: 'opencode',
    alongside: true,
  })
  expect(result).toEqual({ ok: true, terminalId: 'term_1' })
  expect(launched[0]).toMatchObject({
    harnessInstallationId: 'inst-opencode',
    attachTerminal: true,
    alongside: true,
  })
  // Pi's model does not ride along to OpenCode.
  expect(launched[0]?.['modelId']).toBeUndefined()
})

test('a harness picked by name that is not installed starts nothing else', async () => {
  const { runtime, seen } = runtimeWith({}, [installation])
  const result = await launchDefaultHarnessTerminal({
    client: { getWorkspace: async () => ({ agents: [] }) as never },
    runtime,
    workspaceId: scope.workspaceId,
    target: { scope, projectId: 'p', runtimeSessionId },
    selection: {},
    harness: 'codex',
    alongside: true,
  })
  // Told apart from a refused launch, so the terminal menu types the command instead.
  expect(result).toMatchObject({ ok: false, notLaunchable: true })
  expect(dispatches(seen)).toBe(0)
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

/** A runtime whose harness launch is refused with this code and message. */
const refusing = (code: string, message: string) => {
  const { runtime } = runtimeWith()
  const answer = runtime.execute.bind(runtime)
  return {
    ...runtime,
    execute: async (command: DevCommand) =>
      command.operation === 'dev.session.launchHarness'
        ? ({
            schemaVersion: 1,
            operation: command.operation,
            requestId: command.requestId,
            ok: false,
            error: { code, retryable: false, message },
          } as unknown as DevReply)
        : answer(command),
  } as unknown as DevRuntimeService
}

test('a harness that fails the check its launch runs is named, not reported in runtime words', async () => {
  const refused =
    'harness authentication is unknown; it cannot launch until the owner authorizes it'
  const unchecked = {
    ...installation,
    eligibility: { eligible: false, blockers: [{ code: 'unavailable', message: 'not checked' }] },
  }
  // Found on disk, then run by the launch: it exits with an error and reads as broken.
  const broken = () => {
    const found = [unchecked]
    const { runtime } = runtimeWith({}, found)
    return {
      ...runtime,
      execute: async (command: DevCommand) => {
        if (command.operation !== 'dev.session.launchHarness') return runtime.execute(command)
        found[0] = {
          ...unchecked,
          eligibility: {
            eligible: false,
            blockers: [{ code: 'auth_required', message: 'unknown' }],
          },
        }
        return {
          ok: false,
          error: { code: 'auth_required', retryable: false, message: refused },
        } as unknown as DevReply
      },
    } as unknown as DevRuntimeService
  }
  expect(await launch(broken())).toEqual({
    ok: false,
    message: 'Pi cannot start on this machine',
    unstarted: { name: 'Pi', signedOut: false },
  })
  // Picked by name in the terminal menu: its command is typed instead, where its error shows.
  expect(
    await launchDefaultHarnessTerminal({
      client: { getWorkspace: async () => ({ agents: [] }) as never },
      runtime: broken(),
      workspaceId: scope.workspaceId,
      target: { scope, projectId: 'p', runtimeSessionId },
      selection: {},
      harness: 'pi',
    })
  ).toMatchObject({ ok: false, notLaunchable: true })
})

// Mac check R10 (Nov 28): a replaced folder refused the harness, then a shell opened in it anyway.
// A folder refusal is marked, so the view says why and opens nothing in its place.
test('a refused folder is marked, and any other refusal is not', async () => {
  expect(
    await launch(refusing('unauthorized_root', 'Project folder was replaced: /work/app'))
  ).toEqual({ ok: false, message: 'Project folder was replaced: /work/app', folderRefused: true })
  expect(await launch(refusing('not_found', 'Project folder is missing: /work/app'))).toEqual({
    ok: false,
    message: 'Project folder is missing: /work/app',
    folderRefused: true,
  })
  expect(await launch(refusing('not_found', 'harness installation not found'))).toEqual({
    ok: false,
    message: 'harness installation not found',
  })
})
