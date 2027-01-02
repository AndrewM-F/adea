// Correctness, security and deterministic operation bounds for the default harness terminal
// launcher: overlapping launches share one transport read without sharing cancellation state,
// choice resolution matches the full decision path while scanning installations once, and the
// launch command keeps its exact fence, scope and idempotency contract.
import { beforeEach, expect, test } from 'bun:test'
import { flush } from 'solid-js'
import { DEVICE_LEAD_PROFILE_PIN } from '@adea-ai/types'
import type { DevCommand, DevReply, Scope } from '@adea-ai/types/dev-runtime'
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import { harnessOrder } from '@adea-ai/workspace-ui/harness-order'
import {
  launchDefaultHarnessTerminal,
  prepareDefaultHarnessTerminal,
} from '../src/lib/dev-harness-terminal'
import { resolveTerminalLaunchChoice } from '../src/lib/dev-harness-terminal-choice'
import {
  deviceLaunchChoice,
  forgetLaunchFacts,
  preferredInstallation,
  rememberedLaunchFacts,
  withLaunchableModels,
  type LaunchInstallation,
  type LaunchSelection,
} from '../src/lib/dev-launch-decision'

// The facts a launch reads are remembered while the app runs; every test starts without them.
beforeEach(() => forgetLaunchFacts())

const families = [
  'pi',
  'claude-code',
  'codex',
  'antigravity',
  'opencode',
  'cursor',
  'kiro',
  'devin',
  'hermes',
  'kilo',
  'gemini',
  'qwen',
  'goose',
  'copilot',
  'auggie',
] as const
const sessionId = 'ses_1'

let scopeNumber = 0
function freshScope(): Scope {
  scopeNumber += 1
  return {
    accountId: '00000000-0000-4000-8000-000000000001',
    workspaceId: `00000000-0000-4000-8000-${String(scopeNumber).padStart(12, '0')}`,
    runtimeNodeId: '00000000-0000-4000-8000-000000000003',
  }
}

const defaultClient = { getWorkspace: async () => ({ agents: [] }) as never }
type LaunchInput = Parameters<typeof launchDefaultHarnessTerminal>[0]

function launchWith(
  runtime: DevRuntimeService,
  scope: Scope,
  extra: Partial<LaunchInput> = {}
): Promise<Awaited<ReturnType<typeof launchDefaultHarnessTerminal>>> {
  return launchDefaultHarnessTerminal({
    client: defaultClient,
    runtime,
    workspaceId: scope.workspaceId,
    target: { scope, projectId: 'p', runtimeSessionId: sessionId },
    selection: {},
    ...extra,
  })
}

function clientFor() {
  let calls = 0
  return {
    client: {
      getWorkspace: async () => {
        calls += 1
        return { agents: [] } as never
      },
    },
    calls: () => calls,
  }
}

const reply = (command: DevCommand, value: unknown) =>
  ({
    schemaVersion: 1,
    operation: command.operation,
    requestId: command.requestId,
    ok: true,
    observedAt: '2026-11-01T00:00:00.000Z',
    value,
  }) as unknown as DevReply

const errorReply = (command: DevCommand, code: string, message: string) =>
  ({
    schemaVersion: 1,
    operation: command.operation,
    requestId: command.requestId,
    ok: false,
    error: { code, retryable: false, message },
  }) as unknown as DevReply

function runtimeFixture(
  options: Readonly<{
    items?: readonly unknown[]
    itemsForRead?: (call: number) => readonly unknown[]
    onCommand?: (command: DevCommand, call: number) => void | Promise<void>
    launchReply?: (command: DevCommand) => DevReply
  }> = {}
) {
  const commands: DevCommand[] = []
  const counts = new Map<string, number>()
  const items = options.items ?? []
  const runtime = {
    execute: async (command: DevCommand) => {
      commands.push(command)
      const call = counts.get(command.operation) ?? 0
      counts.set(command.operation, call + 1)
      await options.onCommand?.(command, call)
      if (command.operation === 'dev.harness.inventory') {
        const readItems = options.itemsForRead?.(call) ?? items
        return reply(command, {
          scope: command.scope,
          items: readItems,
          freshness: readItems.map(() => 'fresh'),
          observedAt: '2026-11-01T00:00:00.000Z',
        })
      }
      if (command.operation === 'dev.session.list')
        return reply(command, {
          scope: command.scope,
          items: [{ id: sessionId, generation: 4 }],
        })
      if (command.operation === 'dev.session.launchHarness')
        return (
          options.launchReply?.(command) ??
          reply(command, { scope: command.scope, terminalId: 'term_1' })
        )
      throw new Error(`unexpected command: ${command.operation}`)
    },
  } as unknown as DevRuntimeService
  return {
    runtime,
    commands,
    count: (operation: string) => counts.get(operation) ?? 0,
  }
}

function makeInstallations(count = 60, modelsPer = 3): LaunchInstallation[] {
  // The preferred family (pi) sits only in the final block, so the preferred scan visits every
  // other family first, like an inventory that reports harnesses in machine order.
  const piCount = Math.max(1, Math.floor(count / families.length))
  const nonPreferred = families.slice(1)
  const copies = new Map<string, number>()
  return Array.from({ length: count }, (_unusedItem, index) => {
    const family = index < count - piCount ? nonPreferred[index % nonPreferred.length]! : 'pi'
    const copy = copies.get(family) ?? 0
    copies.set(family, copy + 1)
    return {
      id: `inst-${family}-${copy}-${index}`,
      family,
      name: `${family} ${copy}`,
      acp: family !== 'goose' || copy > 0,
      models: Array.from({ length: modelsPer }, (_unusedModel, model) => ({
        id: `${family}/${copy}/model-${model}`,
        displayName: `Model ${model}`,
        capabilities: [],
      })),
    }
  })
}

function inventoryItems(installations: readonly LaunchInstallation[], scope: Scope) {
  return installations.map((installation) => ({
    id: installation.id,
    scope,
    family: installation.family,
    displayName: installation.name,
    acpAvailability: installation.acp ? 'available' : 'unavailable',
    eligibility: { eligible: true, blockers: [] },
    health: 'healthy',
    auth: 'ok',
    models: installation.models.map((model) => ({
      id: model.id,
      displayName: model.displayName,
      capabilities: model.capabilities,
    })),
  }))
}

function referenceChoice(
  installations: readonly LaunchInstallation[],
  selection: LaunchSelection,
  harness: string | undefined
) {
  const wanted = harness ?? preferredInstallation(installations)?.family
  return deviceLaunchChoice(
    withLaunchableModels(installations, true),
    wanted !== undefined && selection.harnessId === wanted
      ? selection
      : wanted !== undefined
        ? { harnessId: wanted }
        : {}
  )
}

function countedOrderReads() {
  const original = harnessOrder.current
  let reads = 0
  harnessOrder.current = () => {
    reads += 1
    return original.call(harnessOrder)
  }
  return {
    get reads() {
      return reads
    },
    reset() {
      reads = 0
    },
    restore() {
      harnessOrder.current = original
    },
  }
}

function restoreHarnessOrder(order: readonly string[]) {
  for (let index = order.length - 1; index >= 0; index--) harnessOrder.makeDefault(order[index]!)
  flush()
}

function countedSignal() {
  let added = 0
  let removed = 0
  const listeners = new Set<() => void>()
  const signal = {
    aborted: false,
    addEventListener(_type: string, listener: () => void) {
      added += 1
      listeners.add(listener)
    },
    removeEventListener(_type: string, listener: () => void) {
      removed += 1
      listeners.delete(listener)
    },
  } as unknown as AbortSignal
  return {
    signal,
    stats: () => ({ added, removed, active: listeners.size }),
  }
}

test('terminal choice matches the full decision path across selections, harnesses and order changes', () => {
  const sample = makeInstallations(30, 3)
  const modelFor = (family: string) =>
    sample.filter((item) => item.family === family).flatMap((item) => item.models.map((m) => m.id))
  const selections: LaunchSelection[] = [
    {},
    { harnessId: 'pi' },
    { harnessId: 'pi', modelId: modelFor('pi').at(-1) },
    { harnessId: 'pi', modelId: 'missing-model' },
    { harnessId: 'codex', modelId: modelFor('codex').at(-1) },
    { harnessId: 'goose', modelId: modelFor('goose')[0] },
    { harnessId: 'missing-family' },
    { modelId: modelFor('pi')[0] },
  ]
  const harnesses = [undefined, 'pi', 'codex', 'goose', 'missing-family']
  const original = harnessOrder.order().slice()
  try {
    for (const defaultFamily of ['original', 'goose', 'claude-code']) {
      restoreHarnessOrder(original)
      if (defaultFamily !== 'original') {
        harnessOrder.makeDefault(defaultFamily)
        flush()
      }
      for (const selection of selections) {
        for (const harness of harnesses) {
          expect(resolveTerminalLaunchChoice(makeInstallations(30, 3), selection, harness)).toEqual(
            referenceChoice(makeInstallations(30, 3), selection, harness)
          )
        }
      }
    }
    expect(resolveTerminalLaunchChoice([], {}, undefined)).toBeUndefined()
    expect(resolveTerminalLaunchChoice([], { harnessId: 'pi' }, 'pi')).toBeUndefined()
  } finally {
    restoreHarnessOrder(original)
  }
})

test('default terminal choice scans a large fixture once and reads the order once', () => {
  const total = 300
  const base = makeInstallations(total, 4)
  let familyReads = 0
  const counted = base.map(
    (installation) =>
      new Proxy(installation, {
        get(target, prop, receiver) {
          if (prop === 'family') familyReads += 1
          return Reflect.get(target, prop, receiver)
        },
      })
  )
  const order = countedOrderReads()
  try {
    familyReads = 0
    order.reset()
    const choice = resolveTerminalLaunchChoice(counted, {}, undefined)
    const firstReads = familyReads
    const firstOrderReads = order.reads
    expect(firstReads).toBeGreaterThan(0)
    // One withLaunchableModels pass plus one preferred-family scan; the old path scanned the
    // installations twice, once through preferredInstallation and once through deviceLaunchChoice.
    expect(firstReads).toBeLessThanOrEqual(total * 2)
    expect(firstOrderReads).toBe(1)
    expect(choice?.installation.family).toBe('pi')
    expect(choice?.modelId).toBeUndefined()
    expect(choice?.workspaceDefault).toBeUndefined()

    familyReads = 0
    order.reset()
    expect(resolveTerminalLaunchChoice(counted, {}, undefined)).toEqual(choice)
    expect(familyReads).toBeLessThanOrEqual(2)
    expect(order.reads).toBe(1)
  } finally {
    order.restore()
  }
})

test('overlapping cold launches share one inventory and workspace read and dispatch exact commands', async () => {
  const scope = freshScope()
  const installations = makeInstallations(300, 4)
  const client = clientFor()
  const gate = Promise.withResolvers<void>()
  const gated = runtimeFixture({
    items: inventoryItems(installations, scope),
    onCommand(command, call) {
      if (command.operation === 'dev.harness.inventory' && call === 0) return gate.promise
    },
  })
  const launches = Array.from({ length: 5 }, () =>
    launchWith(gated.runtime, scope, { client: client.client })
  )
  expect(gated.count('dev.harness.inventory')).toBe(1)
  expect(client.calls()).toBe(1)
  gate.resolve()
  expect(await Promise.all(launches)).toEqual(
    Array.from({ length: 5 }, () => ({ ok: true, terminalId: 'term_1' }))
  )
  expect(gated.count('dev.session.list')).toBe(5)
  expect(gated.count('dev.session.launchHarness')).toBe(5)
  const dispatches = gated.commands.filter(
    (command) => command.operation === 'dev.session.launchHarness'
  )
  expect(new Set(dispatches.map((command) => command.idempotencyKey)).size).toBe(5)
  const preferredId = installations.find((item) => item.family === 'pi')!.id
  for (const command of dispatches) {
    expect(command.idempotencyKey).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    )
    expect(command.resource).toEqual({ kind: 'runtime_session', id: sessionId, generation: 4 })
    expect(command.body).toEqual({
      runtimeSessionId: sessionId,
      expectedGeneration: 4,
      harnessInstallationId: preferredId,
      agentProfileId: DEVICE_LEAD_PROFILE_PIN.profileId,
      agentProfileVersion: 1,
      attachTerminal: true,
    })
  }
})

test('read sharing is scoped to the account, workspace, runtime node and workspace id', async () => {
  const firstScope = freshScope()
  const secondScope = freshScope()
  const gate = Promise.withResolvers<void>()
  const fixture = runtimeFixture({
    items: inventoryItems(makeInstallations(30, 2), firstScope),
    onCommand(command) {
      if (command.operation === 'dev.harness.inventory') return gate.promise
    },
  })
  const client = clientFor()
  const first = launchWith(fixture.runtime, firstScope, { client: client.client })
  const second = launchWith(fixture.runtime, secondScope, { client: client.client })
  expect(fixture.count('dev.harness.inventory')).toBe(2)
  expect(client.calls()).toBe(2)
  gate.resolve()
  expect(await Promise.all([first, second])).toEqual([
    { ok: true, terminalId: 'term_1' },
    { ok: true, terminalId: 'term_1' },
  ])
})

test('a cancelled cold read detaches so the next launch reads fresh and only it dispatches', async () => {
  const scope = freshScope()
  const gate = Promise.withResolvers<void>()
  const gated = runtimeFixture({
    items: inventoryItems(makeInstallations(30, 2), scope),
    onCommand(command, call) {
      if (command.operation === 'dev.harness.inventory' && call === 0) return gate.promise
    },
  })
  const controller = new AbortController()
  const first = launchWith(gated.runtime, scope, { signal: controller.signal })
  expect(gated.count('dev.harness.inventory')).toBe(1)
  controller.abort()
  expect(await first).toEqual({ ok: false, message: 'it took too long' })
  expect(await launchWith(gated.runtime, scope)).toEqual({ ok: true, terminalId: 'term_1' })
  expect(gated.count('dev.harness.inventory')).toBe(2)
  expect(gated.count('dev.session.launchHarness')).toBe(1)
  gate.resolve()
  await new Promise((resolve) => setTimeout(resolve, 5))
  expect(gated.count('dev.session.launchHarness')).toBe(1)
})

function rotatingInventory(scope: Scope) {
  const installation = makeInstallations(1, 0)[0]!
  const old = inventoryItems([{ ...installation, id: 'inst-pi-old' }], scope)
  const next = inventoryItems([{ ...installation, id: 'inst-pi-new' }], scope)
  return (call: number) => (call === 0 ? old : next)
}

test('an older shared read cannot replace newer successful launch facts after one waiter cancels', async () => {
  const scope = freshScope()
  const gate = Promise.withResolvers<void>()
  const client = clientFor()
  const fixture = runtimeFixture({
    itemsForRead: rotatingInventory(scope),
    onCommand(command, call) {
      if (command.operation === 'dev.harness.inventory' && call === 0) return gate.promise
    },
  })
  const controller = new AbortController()
  const start = (signal?: AbortSignal) =>
    launchWith(fixture.runtime, scope, {
      client: client.client,
      ...(signal ? { signal } : {}),
      harness: 'pi',
    })
  const a = start(controller.signal)
  const b = start()
  expect(fixture.count('dev.harness.inventory')).toBe(1)
  controller.abort()
  expect(await a).toEqual({ ok: false, message: 'it took too long' })
  expect(await start()).toEqual({ ok: true, terminalId: 'term_1' })
  expect(fixture.count('dev.harness.inventory')).toBe(2)
  gate.resolve()
  expect(await b).toEqual({ ok: true, terminalId: 'term_1' })
  expect(await start()).toEqual({ ok: true, terminalId: 'term_1' })
  expect(fixture.count('dev.harness.inventory')).toBe(3)
  expect(client.calls()).toBe(3)
  expect(
    fixture.commands
      .filter((command) => command.operation === 'dev.session.launchHarness')
      .map((command) => (command.body as { harnessInstallationId?: string }).harnessInstallationId)
  ).toEqual(['inst-pi-new', 'inst-pi-old', 'inst-pi-new'])
})

test('forgetting launch facts prevents an in-flight prepare from repopulating the cache', async () => {
  const scope = freshScope()
  const gate = Promise.withResolvers<void>()
  const fixture = runtimeFixture({
    itemsForRead: rotatingInventory(scope),
    onCommand(command, call) {
      if (command.operation === 'dev.harness.inventory' && call === 0) return gate.promise
    },
  })
  const read = prepareDefaultHarnessTerminal({
    client: defaultClient,
    runtime: fixture.runtime,
    scope,
    workspaceId: scope.workspaceId,
  })
  forgetLaunchFacts()
  gate.resolve()
  await read
  expect(rememberedLaunchFacts(scope, scope.workspaceId)).toBeUndefined()
  expect(await launchWith(fixture.runtime, scope, { harness: 'pi' })).toEqual({
    ok: true,
    terminalId: 'term_1',
  })
  expect(rememberedLaunchFacts(scope, scope.workspaceId)?.installations[0]?.id).toBe('inst-pi-new')
})

test('a newer failed read does not prevent an older successful read from being remembered', async () => {
  const scope = freshScope()
  const gate = Promise.withResolvers<void>()
  const fixture = runtimeFixture({
    itemsForRead: rotatingInventory(scope),
    onCommand(command, call) {
      if (command.operation !== 'dev.harness.inventory') return
      if (call === 0) return gate.promise
      if (call === 1) throw new Error('inventory unavailable')
    },
  })
  const controller = new AbortController()
  const a = launchWith(fixture.runtime, scope, { signal: controller.signal })
  const b = launchWith(fixture.runtime, scope)
  controller.abort()
  await a
  await expect(launchWith(fixture.runtime, scope)).rejects.toThrow('inventory unavailable')
  gate.resolve()
  expect(await b).toEqual({ ok: true, terminalId: 'term_1' })
  expect(rememberedLaunchFacts(scope, scope.workspaceId)?.installations[0]?.id).toBe('inst-pi-old')
})

test('a failed background refresh keeps the remembered successful facts', async () => {
  const scope = freshScope()
  const fixture = runtimeFixture({
    itemsForRead: rotatingInventory(scope),
    onCommand(command, call) {
      if (command.operation === 'dev.harness.inventory' && call === 1)
        throw new Error('inventory unavailable')
    },
  })
  expect(await launchWith(fixture.runtime, scope)).toEqual({ ok: true, terminalId: 'term_1' })
  const input = {
    client: defaultClient,
    runtime: fixture.runtime,
    scope,
    workspaceId: scope.workspaceId,
  }
  expect(await prepareDefaultHarnessTerminal(input)).toBeUndefined()
  expect(rememberedLaunchFacts(scope, scope.workspaceId)?.installations[0]?.id).toBe('inst-pi-old')
})

test('a failed read still rejects the launch or resolves prepare undefined and retries next time', async () => {
  const scope = freshScope()
  const items = inventoryItems(makeInstallations(30, 2), scope)
  const failing = runtimeFixture({
    items,
    onCommand(command, call) {
      if (command.operation === 'dev.harness.inventory' && call === 0) {
        throw new Error('inventory unavailable')
      }
    },
  })
  await expect(launchWith(failing.runtime, scope)).rejects.toThrow('inventory unavailable')
  expect(failing.count('dev.session.list')).toBe(0)
  expect(await launchWith(failing.runtime, scope)).toEqual({ ok: true, terminalId: 'term_1' })
  expect(failing.count('dev.harness.inventory')).toBe(2)

  const prepareScope = freshScope()
  const prepareFixture = runtimeFixture({
    items: inventoryItems(makeInstallations(30, 2), prepareScope),
    onCommand(command, call) {
      if (command.operation === 'dev.harness.inventory' && call === 0) {
        throw new Error('inventory unavailable')
      }
    },
  })
  const input = {
    client: defaultClient,
    runtime: prepareFixture.runtime,
    workspaceId: prepareScope.workspaceId,
    scope: prepareScope,
  }
  await expect(prepareDefaultHarnessTerminal(input)).resolves.toBeUndefined()
  await expect(prepareDefaultHarnessTerminal(input)).resolves.toBeDefined()
  expect(prepareFixture.count('dev.harness.inventory')).toBe(2)
})

test('a stuck prepared read never blocks a cold launch or a known-facts launch', async () => {
  const scope = freshScope()
  const never = Promise.withResolvers<void>()
  const stuck = runtimeFixture({
    onCommand(command) {
      if (command.operation === 'dev.harness.inventory') return never.promise
    },
  })
  void prepareDefaultHarnessTerminal({
    client: { getWorkspace: () => never.promise as never },
    runtime: stuck.runtime,
    workspaceId: scope.workspaceId,
    scope,
  })
  await Promise.resolve()
  expect(stuck.count('dev.harness.inventory')).toBe(1)

  const working = runtimeFixture({ items: inventoryItems(makeInstallations(30, 2), scope) })
  expect(await launchWith(working.runtime, scope)).toEqual({ ok: true, terminalId: 'term_1' })
  expect(await launchWith(working.runtime, scope)).toEqual({ ok: true, terminalId: 'term_1' })
  expect(working.count('dev.harness.inventory')).toBe(1)
  expect(stuck.count('dev.harness.inventory')).toBe(1)
})

test('overlapping known-facts launches share one background refresh and clean it up', async () => {
  const scope = freshScope()
  const items = inventoryItems(makeInstallations(60, 3), scope)
  const refreshGate = Promise.withResolvers<void>()
  const fixture = runtimeFixture({
    items,
    onCommand(command, call) {
      if (command.operation === 'dev.harness.inventory' && call === 1) return refreshGate.promise
    },
  })
  expect(await launchWith(fixture.runtime, scope)).toEqual({ ok: true, terminalId: 'term_1' })
  const warm = Array.from({ length: 3 }, () => launchWith(fixture.runtime, scope))
  expect(await Promise.all(warm)).toEqual(
    Array.from({ length: 3 }, () => ({ ok: true, terminalId: 'term_1' }))
  )
  expect(fixture.count('dev.harness.inventory')).toBe(2)
  expect(fixture.count('dev.session.list')).toBe(4)
  expect(fixture.count('dev.session.launchHarness')).toBe(4)
  refreshGate.resolve()
  await new Promise((resolve) => setTimeout(resolve, 5))
  expect(await launchWith(fixture.runtime, scope)).toEqual({ ok: true, terminalId: 'term_1' })
  expect(fixture.count('dev.harness.inventory')).toBe(3)
})

test('a folder refusal stops after the launch refusal without an extra inventory read', async () => {
  const scope = freshScope()
  const items = inventoryItems(makeInstallations(30, 2), scope)
  let refuse: { code: string; message: string } | undefined
  const fixture = runtimeFixture({
    items,
    launchReply(command) {
      if (refuse) return errorReply(command, refuse.code, refuse.message)
      return reply(command, { scope: command.scope, terminalId: 'term_1' })
    },
  })
  expect(await launchWith(fixture.runtime, scope)).toEqual({ ok: true, terminalId: 'term_1' })
  refuse = { code: 'unauthorized_root', message: 'Project folder was replaced: /work/app' }
  expect(await launchWith(fixture.runtime, scope)).toEqual({
    ok: false,
    message: 'Project folder was replaced: /work/app',
    folderRefused: true,
  })
  // One prime read, one background refresh, and no readUnstartableHarness inventory fallback.
  expect(fixture.count('dev.harness.inventory')).toBe(2)
})

test('cancellation listeners are registered once per awaited read and always removed', async () => {
  const scope = freshScope()
  const fixture = runtimeFixture({ items: inventoryItems(makeInstallations(30, 2), scope) })
  const cold = countedSignal()
  expect(await launchWith(fixture.runtime, scope, { signal: cold.signal })).toEqual({
    ok: true,
    terminalId: 'term_1',
  })
  expect(cold.stats()).toEqual({ added: 2, removed: 2, active: 0 })
  const warm = countedSignal()
  expect(await launchWith(fixture.runtime, scope, { signal: warm.signal })).toEqual({
    ok: true,
    terminalId: 'term_1',
  })
  expect(warm.stats()).toEqual({ added: 1, removed: 1, active: 0 })
})
