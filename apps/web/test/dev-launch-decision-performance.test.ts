import { expect, test } from 'bun:test'
import { flush } from 'solid-js'
import { DEVICE_LEAD_PROFILE_PIN } from '@adea-ai/types'
import type { DevCommand, DevReply, Scope } from '@adea-ai/types/dev-runtime'
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import { harnessOrder } from '@adea-ai/workspace-ui/harness-order'
import {
  agentChoicesFromFacts,
  createDevLaunchDecision,
  deviceLaunchChoice,
  effectiveLaunchFamily,
  launchCustomization,
  launchSelectionWithEffort,
  preferredInstallation,
  readInstallations,
  readUnstartableHarness,
  rememberedLaunchSelection,
  withLaunchableModels,
  type LaunchFacts,
  type LaunchInstallation,
} from '../src/lib/dev-launch-decision'

const scope: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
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
const modelCapabilities = (family: string, index: number) =>
  family === 'codex'
    ? index % 3 === 0
      ? ['effort:low', 'effort:medium', 'effort:high', 'effort:max']
      : ['effort:low', 'effort:high', 'effort:ultra']
    : []

function makeInstallations(modelsPer = 20, perFamily = 2): LaunchInstallation[] {
  return families.flatMap((family) =>
    Array.from({ length: perFamily }, (_unusedCopy, copy) => ({
      id: `inst-${family}-${copy}`,
      family,
      name: `${family} ${copy}`,
      acp: !(family === 'goose' && copy === 0),
      models: Array.from({ length: modelsPer }, (_unusedModel, index) => ({
        id: `${family}-${copy}-m${index}`,
        displayName: `${family} model ${index}`,
        capabilities: modelCapabilities(family, index),
      })),
    }))
  )
}

function inventoryEntry(
  id: string,
  family: string,
  options: { eligible?: boolean; blocker?: string; health?: string; auth?: string } = {}
) {
  return {
    id,
    scope,
    family,
    displayName: `${family} ${id}`,
    eligibility: {
      eligible: options.eligible ?? false,
      blockers: options.blocker === undefined ? [] : [{ code: options.blocker }],
    },
    health: options.health ?? 'healthy',
    auth: options.auth ?? 'ok',
    models: [],
  }
}

function referenceObjective(value: string, limit: number) {
  return Array.from(value.trim()).slice(0, limit).join('')
}

type InstallationCounts = {
  installationFamily: number
  installationModels: number
  installationAcp: number
  modelId: number
  modelDisplayName: number
  modelCapabilities: number
}

function countInstallations(raw: readonly LaunchInstallation[]) {
  const counts: InstallationCounts = {
    installationFamily: 0,
    installationModels: 0,
    installationAcp: 0,
    modelId: 0,
    modelDisplayName: 0,
    modelCapabilities: 0,
  }
  const installations = raw.map((installation) => {
    const models = installation.models.map(
      (model) =>
        new Proxy(model, {
          get(target, prop, receiver) {
            if (prop === 'id') counts.modelId++
            else if (prop === 'displayName') counts.modelDisplayName++
            else if (prop === 'capabilities') counts.modelCapabilities++
            return Reflect.get(target, prop, receiver)
          },
        })
    )
    return new Proxy(
      { ...installation, models },
      {
        get(target, prop, receiver) {
          if (prop === 'family') counts.installationFamily++
          else if (prop === 'models') counts.installationModels++
          else if (prop === 'acp') counts.installationAcp++
          return Reflect.get(target, prop, receiver)
        },
      }
    )
  })
  const reset = () => {
    for (const key of Object.keys(counts) as (keyof InstallationCounts)[]) counts[key] = 0
  }
  const total = () =>
    counts.installationFamily +
    counts.installationModels +
    counts.installationAcp +
    counts.modelId +
    counts.modelDisplayName +
    counts.modelCapabilities
  return { installations, counts, reset, total }
}

const agent = {
  profileId: 'prf_01K8Z0CTYEAD0000000000000A',
  profileVersion: 3,
  pinId: 'prf_01K8Z0CTYEAD0000000000000A',
  pinVersionId: DEVICE_LEAD_PROFILE_PIN.profileVersion,
}
const noop = { harness() {}, model() {}, effort() {} }

function restoreHarnessOrder(order: readonly string[]) {
  for (let index = order.length - 1; index >= 0; index--) harnessOrder.makeDefault(order[index]!)
  flush()
}

test('cached launch customization invalidates on selection, harness order and new installations', () => {
  const raw = makeInstallations(6, 2)
  const facts: LaunchFacts = { installations: raw, agent, defaultModelId: 'codex-0-m0' }
  const original = harnessOrder.order().slice()
  try {
    const first = launchCustomization(facts, { harnessId: 'codex', modelId: 'codex-0-m2' }, noop)
    expect(first.harnessOptions.map((item) => item.id)).toEqual(original)
    expect(first.modelOptions.map((item) => item.id)).toHaveLength(12)
    expect(first.modelOptions[2]?.label).toBe('codex model 2')

    const changed = launchCustomization(facts, { harnessId: 'pi', modelId: 'pi-1-m1' }, noop)
    expect(changed.modelOptions.map((item) => item.id)).toEqual(
      raw
        .filter((item) => item.family === 'pi')
        .flatMap((item) => item.models.map((model) => model.id))
    )

    harnessOrder.makeDefault('goose')
    flush()
    const reordered = launchCustomization(facts, { harnessId: 'codex' }, noop)
    expect(reordered.harnessOptions[0]?.id).toBe('goose')
    expect(reordered.harnessOptions.map((item) => item.id)).toContain('codex')

    const piOnly: LaunchInstallation[] = [
      { id: 'inst-pi', family: 'pi', name: 'Pi', acp: true, models: [] },
    ]
    const replaced = launchCustomization(
      { ...facts, installations: piOnly },
      { harnessId: 'codex' },
      noop
    )
    expect(replaced.harnessOptions.map((item) => item.id)).toEqual(['pi'])
  } finally {
    restoreHarnessOrder(original)
  }
})

test('device launch choice with the same array reflects new fixtures and keeps a new array separate', () => {
  const first = makeInstallations(3, 1)
  const choice = deviceLaunchChoice(first, { harnessId: 'codex', modelId: 'codex-0-m1' })
  expect(choice?.installation.id).toBe('inst-codex-0')
  expect(choice?.modelId).toBe('codex-0-m1')

  const second: LaunchInstallation[] = [
    { id: 'inst-pi', family: 'pi', name: 'Pi', acp: true, models: [] },
  ]
  expect(deviceLaunchChoice(second, { harnessId: 'codex', modelId: 'codex-0-m1' })).toMatchObject({
    installation: { id: 'inst-pi' },
    workspaceDefault: true,
  })
  expect(deviceLaunchChoice(second, { harnessId: 'codex' })?.installation.id).toBe('inst-pi')
})

test('readUnstartableHarness follows order, installation filter, auth state and launchability', async () => {
  const items = [
    inventoryEntry('claude-required', 'claude-code', { auth: 'required' }),
    inventoryEntry('pi-expired', 'pi', { auth: 'expired', blocker: 'signed-out' }),
    inventoryEntry('pi-unavailable', 'pi', { blocker: 'unavailable' }),
    inventoryEntry('pi-unhealthy', 'pi', {
      blocker: 'unavailable',
      health: 'unhealthy',
      auth: 'ok',
    }),
    inventoryEntry('codex-ok', 'codex', { auth: 'ok' }),
  ]
  const runtime = {
    execute: async (command: DevCommand) =>
      ({
        schemaVersion: 1,
        operation: command.operation,
        requestId: command.requestId,
        ok: true,
        observedAt: '2026-11-01T00:00:00.000Z',
        value: {
          scope,
          items,
          freshness: items.map(() => 'fresh'),
          observedAt: '2026-11-01T00:00:00.000Z',
        },
      }) as unknown as DevReply,
  } as unknown as DevRuntimeService
  const original = harnessOrder.order().slice()
  try {
    // Pi is preferred: an unavailable blocker alone is launchable, so its first real blocker wins.
    await expect(readUnstartableHarness(runtime, scope)).resolves.toEqual({
      name: 'pi pi-expired',
      signedOut: true,
    })
    await expect(readUnstartableHarness(runtime, scope, 'pi-unhealthy')).resolves.toEqual({
      name: 'pi pi-unhealthy',
      signedOut: false,
    })
    harnessOrder.makeDefault('claude-code')
    flush()
    await expect(readUnstartableHarness(runtime, scope)).resolves.toEqual({
      name: 'claude-code claude-required',
      signedOut: true,
    })
    // An explicit launchable installation id is never reported as unstartable.
    await expect(readUnstartableHarness(runtime, scope, 'pi-unavailable')).resolves.toBeUndefined()
  } finally {
    restoreHarnessOrder(original)
  }
})

test('long objectives are bounded by code points without splitting surrogate pairs', async () => {
  const samples = [
    '  hello  ',
    'x'.repeat(5000),
    'a😀'.repeat(3000),
    '\ud800abc\udc00😀',
    ` \n${'😀'.repeat(2049)} \t`,
  ]
  for (const objective of samples) {
    const captured: { sent: Record<string, unknown>[]; created: Record<string, unknown>[] } = {
      sent: [],
      created: [],
    }
    const decision = createDevLaunchDecision({
      client: {
        resolveDecision: async (_workspaceId, envelope) => {
          captured.sent.push(envelope as unknown as Record<string, unknown>)
          return { status: 500, body: null }
        },
      },
      runtime: runtimeReturning([
        {
          id: 'inst-pi',
          scope,
          family: 'pi',
          displayName: 'Pi',
          acpAvailability: 'available',
          eligibility: { eligible: true, blockers: [] },
          models: [{ id: 'm1', displayName: 'M1', capabilities: [] }],
        },
      ]),
      model: {
        create: async (input) => {
          captured.created.push(input as unknown as Record<string, unknown>)
          return { runtimeSessionId: 's' }
        },
      } as never,
      conversation: { scope, projectId: 'p', repoId: 'r', worktreeId: 'w' },
      workspaceId: scope.workspaceId,
      loadFacts: async () => ({
        local: true,
        installations: [{ id: 'inst-pi', family: 'pi', name: 'Pi', acp: true, models: [] }],
        agent,
        defaultModelId: 'm1',
      }),
      onLaunched() {},
    })
    const request = decision.decisionRequest({ mode: 'auto', objective, explicitPins: {} })
    const expected = referenceObjective(objective, 4096)
    expect(request.objective).toBe(expected)
    const resolved = (await decision.decisionConsumer.client.resolve(request)) as never
    const sent = captured.sent[0] as { parameters?: { objective?: string } }
    expect(sent.parameters?.objective).toBe(expected)
    await decision.decisionConsumer.onResolved(resolved, request)
    expect(captured.created[0]?.initialPrompt).toBe(objective.trim())
  }
  const tooLongDecision = createDevLaunchDecision({
    client: { resolveDecision: async () => ({ status: 500, body: null }) },
    runtime: runtimeReturning([]),
    model: {} as never,
    conversation: { scope, projectId: 'p', repoId: 'r', worktreeId: 'w' },
    workspaceId: scope.workspaceId,
    loadFacts: async () => ({ local: true, installations: [], agent }),
    onLaunched() {},
  })
  for (const objective of ['x'.repeat(65537), '😀'.repeat(65537)]) {
    expect(() =>
      tooLongDecision.decisionRequest({ mode: 'auto', objective, explicitPins: {} })
    ).toThrow('This message is too long')
  }
  // 32768 astral characters are 65536 UTF-16 units but only 32768 code points: accepted.
  expect(() =>
    tooLongDecision.decisionRequest({
      mode: 'auto',
      objective: '😀'.repeat(32768),
      explicitPins: {},
    })
  ).not.toThrow()
})

test('projection hot paths scan each fixture field only a bounded number of times', () => {
  const fixture = countInstallations(makeInstallations(20, 2))
  const installations = fixture.installations
  const totalModels = installations.reduce((sum, item) => sum + item.models.length, 0)
  const facts: LaunchFacts = { installations, agent, defaultModelId: 'codex-0-m0' }
  const selection = { harnessId: 'codex', modelId: 'codex-0-m0' }
  fixture.reset()

  const options = launchCustomization(facts, selection, noop)
  expect(options.harnessModels).toHaveLength(families.length)
  expect(fixture.counts.installationFamily).toBeLessThanOrEqual(installations.length * 3)
  expect(fixture.counts.installationModels).toBeLessThanOrEqual(installations.length)
  expect(fixture.counts.modelId).toBeLessThanOrEqual(totalModels * 2)
  expect(fixture.counts.modelDisplayName).toBeLessThanOrEqual(totalModels * 2)

  fixture.reset()
  const choices = agentChoicesFromFacts(facts)
  expect(choices.harnesses).toHaveLength(installations.length)
  expect(fixture.counts.installationFamily).toBeLessThanOrEqual(installations.length * 3)
  expect(fixture.counts.modelId).toBeLessThanOrEqual(totalModels)

  fixture.reset()
  const pick = deviceLaunchChoice(installations, selection)
  expect(pick?.installation.family).toBe('codex')
  expect(fixture.counts.installationFamily).toBeLessThanOrEqual(installations.length * 3)

  fixture.reset()
  const remembered = rememberedLaunchSelection(facts, selection)
  expect(remembered).toEqual(selection)
  expect(fixture.counts.installationFamily).toBeLessThanOrEqual(installations.length * 2)

  fixture.reset()
  const withEffort = launchSelectionWithEffort(
    facts,
    { harnessId: 'claude-code', modelId: 'claude-code-1-m19' },
    { 'claude-code': 'high' }
  )
  expect(withEffort.effort).toBe('high')
  // Claude Code's levels are fixed by family; no model lookup is needed.
  expect(fixture.counts.modelId).toBe(0)
  expect(fixture.counts.installationFamily).toBeLessThanOrEqual(installations.length * 2)

  const gooseOnly = countInstallations(
    Array.from({ length: 240 }, (_, index) => ({
      id: `inst-goose-${index}`,
      family: 'goose',
      name: 'Goose',
      acp: false,
      models: [],
    }))
  )
  const gooseFacts: LaunchFacts = { installations: gooseOnly.installations, agent }
  expect(preferredInstallation(gooseOnly.installations)?.family).toBe('goose')
  expect(gooseOnly.counts.installationFamily).toBeLessThanOrEqual(240 * 2)
  gooseOnly.reset()
  expect(effectiveLaunchFamily(gooseFacts, {})).toBe('goose')
  expect(gooseOnly.counts.installationFamily).toBeLessThanOrEqual(240 * 2)
})

test('repeated unchanged projection calls perform no fixture reads', () => {
  const fixture = countInstallations(makeInstallations(20, 2))
  const installations = fixture.installations
  const facts: LaunchFacts = { installations, agent, defaultModelId: 'codex-0-m0' }
  const selection = { harnessId: 'codex', modelId: 'codex-0-m0' }
  const warm = [
    () => launchCustomization(facts, selection, noop),
    () => agentChoicesFromFacts(facts),
    () => deviceLaunchChoice(installations, selection),
    () => rememberedLaunchSelection(facts, selection),
    () => launchSelectionWithEffort(facts, selection, { codex: 'max' }),
    () => preferredInstallation(installations),
    () => effectiveLaunchFamily(facts, {}),
    () => withLaunchableModels(installations),
    () => withLaunchableModels(installations, true),
  ]
  for (const call of warm) call()
  fixture.reset()
  for (const call of warm) call()
  expect(fixture.total()).toBe(0)
  // Changing only the selection reuses the installation model index rather than rescanning.
  launchCustomization(facts, { harnessId: 'pi', modelId: 'pi-0-m1' }, noop)
  expect(fixture.counts.installationFamily).toBe(0)
  expect(fixture.counts.installationModels).toBe(0)
})

test('inventory reads visit each entry and model a bounded number of times', async () => {
  const entries = Array.from({ length: 300 }, (_unusedEntry, index) => ({
    id: `entry-${index}`,
    scope,
    family: families[index % families.length]!,
    displayName: `Harness ${index}`,
    acpAvailability: 'available',
    eligibility: { eligible: true, blockers: [] },
    health: 'healthy',
    auth: 'ok',
    models: Array.from({ length: 3 }, (_unusedModel, model) => ({
      id: `m-${index}-${model}`,
      displayName: `M${model}`,
      capabilities: [],
    })),
  }))
  let entryFamilyReads = 0
  const counted = entries.map((item) => {
    const models = item.models.map(
      (model) =>
        new Proxy(model, {
          get(target, prop, receiver) {
            return Reflect.get(target, prop, receiver)
          },
        })
    )
    return new Proxy(
      { ...item, models },
      {
        get(target, prop, receiver) {
          if (prop === 'family') entryFamilyReads++
          return Reflect.get(target, prop, receiver)
        },
      }
    )
  })

  const fresh = await readInstallations(
    runtimeReturningSnapshot(
      counted,
      counted.map(() => 'fresh')
    ),
    scope
  )
  expect(fresh).toHaveLength(300)
  expect(entryFamilyReads).toBeLessThanOrEqual(300 * 2 + 4)

  entryFamilyReads = 0
  const seen: string[] = []
  const staleEntries = entries.map((item, index) =>
    index === 0 ? { ...item, family: 'pi', eligibility: { eligible: true, blockers: [] } } : item
  )
  const countedStale = counted.map((item, index) =>
    index === 0 ? countedEntry(staleEntries[0]!, () => entryFamilyReads++) : item
  )
  const staleRuntime = {
    execute: async (command: DevCommand) => {
      seen.push(command.operation)
      const items = command.operation === 'dev.harness.inventoryRefresh' ? counted : countedStale
      return {
        schemaVersion: 1,
        operation: command.operation,
        requestId: command.requestId,
        ok: true,
        observedAt: '2026-11-01T00:00:00.000Z',
        value: {
          scope,
          items,
          freshness:
            command.operation === 'dev.harness.inventoryRefresh'
              ? counted.map(() => 'fresh')
              : countedStale.map((_, index) => (index === 0 ? 'stale' : 'fresh')),
          observedAt: '2026-11-01T00:00:00.000Z',
        },
      } as unknown as DevReply
    },
  } as unknown as DevRuntimeService
  const rescanned = await readInstallations(staleRuntime, scope)
  expect(rescanned).toHaveLength(300)
  expect(seen).toEqual([
    'dev.harness.inventory',
    'dev.harness.inventoryRefresh',
    'dev.harness.inventory',
  ])
  expect(entryFamilyReads).toBeLessThanOrEqual(300 * 4 + 8)
})

test('readUnstartableHarness scans a large fully launchable inventory once per item', async () => {
  const entries = Array.from({ length: 300 }, (_unusedEntry, index) => ({
    id: `entry-${index}`,
    scope,
    family: families[index % families.length]!,
    displayName: `Harness ${index}`,
    acpAvailability: 'available',
    eligibility: { eligible: true, blockers: [] },
    health: 'healthy',
    auth: 'ok',
    models: [],
  }))
  let familyReads = 0
  let eligibilityReads = 0
  const counted = entries.map(
    (item) =>
      new Proxy(
        {
          ...item,
          eligibility: new Proxy(item.eligibility, {
            get(target, prop, receiver) {
              if (prop === 'eligible') eligibilityReads++
              return Reflect.get(target, prop, receiver)
            },
          }),
        },
        {
          get(target, prop, receiver) {
            if (prop === 'family') familyReads++
            return Reflect.get(target, prop, receiver)
          },
        }
      )
  )
  const runtime = runtimeReturningSnapshot(
    counted,
    counted.map(() => 'fresh')
  )
  await expect(readUnstartableHarness(runtime, scope)).resolves.toBeUndefined()
  expect(familyReads).toBeLessThanOrEqual(300 * 2 + 4)
  expect(eligibilityReads).toBeLessThanOrEqual(300 * 2 + 4)
})

function countedEntry<T extends { family: string }>(entry: T, onFamily: () => void): T {
  return new Proxy(entry, {
    get(target, prop, receiver) {
      if (prop === 'family') onFamily()
      return Reflect.get(target, prop, receiver)
    },
  })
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

function runtimeReturning(items: unknown[], freshness?: string[]) {
  return {
    execute: async (command: DevCommand) =>
      reply(command, {
        scope,
        items,
        freshness: freshness ?? items.map(() => 'fresh'),
        observedAt: '2026-11-01T00:00:00.000Z',
      }),
  } as unknown as DevRuntimeService
}

function runtimeReturningSnapshot(items: unknown[], freshness: string[]) {
  return runtimeReturning(items, freshness)
}
