import { expect, test } from 'bun:test'
import { flush } from 'solid-js'
import { DEVICE_LEAD_PROFILE_PIN } from '@adea-ai/types'
import type { DevCommand, DevReply, Scope } from '@adea-ai/types/dev-runtime'
import { harnessOrder } from '@adea-ai/workspace-ui/harness-order'
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import { createChatConversationModel } from '@adea-ai/dev-view/chat/model'
import {
  createDevLaunchDecision,
  deviceLaunchChoice,
  deviceLaunchInput,
  forgetLaunchFacts,
  launchCustomization,
  launchSelectionWithEffort,
  preferredInstallation,
  readLaunchFacts,
  rememberedLaunchFacts,
  rememberedLaunchSelection,
  runtimeDefinitionIdFor,
  type LaunchFacts,
} from '../src/lib/dev-launch-decision'

const scope: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const entry = (id: string, family: string, eligible = true) => ({
  id,
  scope,
  family,
  displayName: family,
  eligibility: { eligible, blockers: [] },
  models: [{ id: `${family}-model`, displayName: `${family} model`, capabilities: [] }],
})
function runtimeWith(items: unknown[], seen: string[] = []) {
  return {
    execute: async (command: DevCommand) => {
      seen.push(command.operation)
      return {
        schemaVersion: 1,
        operation: command.operation,
        requestId: command.requestId,
        ok: true,
        observedAt: '2026-11-01T00:00:00.000Z',
        value: { scope, items, freshness: [], observedAt: '2026-11-01T00:00:00.000Z' },
      } as unknown as DevReply
    },
  } as unknown as DevRuntimeService
}
const agent = (version: string, id = 'agt_1') => ({
  id,
  lifecycleState: 'active',
  profile: { id: 'prf_01K8Z0CTYEAD0000000000000A', version, state: 'available' },
})
const workspaceClient = (agents: unknown[]) => ({
  getWorkspace: async () => ({ agents }) as never,
})
const facts = (): LaunchFacts => ({
  installations: [
    {
      id: 'inst-claude',
      family: 'claude-code',
      name: 'Claude',
      models: [{ id: 'sonnet', displayName: 'Sonnet', capabilities: [] }],
    },
    {
      id: 'inst-pi',
      family: 'pi',
      name: 'Pi',
      models: [{ id: 'pi-model', displayName: 'Pi', capabilities: [] }],
    },
  ],
  agent: {
    profileId: 'prf_01K8Z0CTYEAD0000000000000A',
    profileVersion: 3,
    pinId: 'prf_01K8Z0CTYEAD0000000000000A',
    pinVersionId: DEVICE_LEAD_PROFILE_PIN.profileVersion,
  },
  defaultModelId: 'gpt-x',
})
const conversation = { scope, projectId: 'p', repoId: 'r', worktreeId: 'w' }

test('the runtime definition id is a stable Crockford id of the node', () => {
  const id = runtimeDefinitionIdFor(scope.runtimeNodeId)
  expect(id).toMatch(/^rtd_[0-9A-HJKMNP-TV-Z]{26}$/)
  expect(runtimeDefinitionIdFor(scope.runtimeNodeId)).toBe(id)
  expect(() => runtimeDefinitionIdFor('not-a-uuid')).toThrow()
})

const read = (agents: unknown[], items: unknown[]) =>
  readLaunchFacts({
    client: workspaceClient(agents),
    runtime: runtimeWith(items),
    scope,
    workspaceId: scope.workspaceId,
    readDefaultModel: async () => ({ kind: 'model', modelId: 'gpt-x' }),
  })

test('facts keep launchable families, pin the device profile for an integer version, and fail closed', async () => {
  const result = await read(
    [agent('3')],
    [entry('a', 'pi'), entry('b', 'codex', false), entry('c', 'other')]
  )
  expect(result.installations.map((item) => item.id)).toEqual(['a'])
  expect(result.agent).toMatchObject({
    profileVersion: 3,
    pinVersionId: DEVICE_LEAD_PROFILE_PIN.profileVersion,
  })
  expect(result.defaultModelId).toBe('gpt-x')
})

test('a read is remembered for its workspace, so the next session opens without reading again', async () => {
  forgetLaunchFacts()
  expect(rememberedLaunchFacts(scope, scope.workspaceId)).toBeUndefined()
  const loadedFacts = await read([agent('3')], [entry('a', 'pi')])
  expect(rememberedLaunchFacts(scope, scope.workspaceId)).toBe(loadedFacts)
  expect(rememberedLaunchFacts({ ...scope, runtimeNodeId: 'other' }, scope.workspaceId)).toBe(
    undefined
  )
  forgetLaunchFacts()
  expect(rememberedLaunchFacts(scope, scope.workspaceId)).toBeUndefined()
})

test("without a readable workspace or a usable agent, this machine's own profile launches", async () => {
  const unusable = await read([agent('pfv_01K8Z0CTYEAD0000000000000A')], [entry('a', 'pi')])
  const offline = await readLaunchFacts({
    client: {
      getWorkspace: async () => {
        throw new Error('offline')
      },
    },
    runtime: runtimeWith([entry('a', 'pi')]),
    scope,
    workspaceId: scope.workspaceId,
    readDefaultModel: async () => ({ kind: 'harness_default' }),
  })
  for (const result of [unusable, offline]) {
    expect(result.agent).toEqual({
      profileId: 'prf_01K8Z0CTYEAD0000000000000A',
      profileVersion: 1,
      pinId: 'prf_01K8Z0CTYEAD0000000000000A',
      pinVersionId: DEVICE_LEAD_PROFILE_PIN.profileVersion,
    })
  }
})

test('a machine that never scanned its harnesses scans once before saying none can launch', async () => {
  const seen: string[] = []
  let scanned = false
  const runtime = {
    execute: async (command: DevCommand) => {
      seen.push(command.operation)
      if (command.operation === 'dev.harness.inventoryRefresh') scanned = true
      return {
        schemaVersion: 1,
        operation: command.operation,
        requestId: command.requestId,
        ok: true,
        observedAt: '2026-11-01T00:00:00.000Z',
        value: {
          scope,
          items: scanned ? [entry('a', 'claude-code')] : [],
          freshness: [],
          observedAt: '2026-11-01T00:00:00.000Z',
        },
      } as unknown as DevReply
    },
  } as unknown as DevRuntimeService
  const result = await readLaunchFacts({
    client: workspaceClient([agent('3')]),
    runtime,
    scope,
    workspaceId: scope.workspaceId,
    readDefaultModel: async () => ({ kind: 'harness_default' }),
  })
  expect(result.installations.map((item) => item.id)).toEqual(['a'])
  expect(seen).toEqual([
    'dev.harness.inventory',
    'dev.harness.inventoryRefresh',
    'dev.harness.inventory',
  ])
})

test('a stale harness is rescanned before launch instead of silently dropped (#256)', async () => {
  const seen: string[] = []
  let scanned = false
  const runtime = {
    execute: async (command: DevCommand) => {
      seen.push(command.operation)
      if (command.operation === 'dev.harness.inventoryRefresh') scanned = true
      // Before the scan Pi is stale and held back; Claude Code is fresh. After it, both are fresh.
      const items = [entry('claude', 'claude-code'), entry('pi', 'pi', scanned)]
      return {
        schemaVersion: 1,
        operation: command.operation,
        requestId: command.requestId,
        ok: true,
        observedAt: '2026-11-01T00:00:00.000Z',
        value: {
          scope,
          items,
          freshness: scanned ? ['fresh', 'fresh'] : ['fresh', 'stale'],
          observedAt: '2026-11-01T00:00:00.000Z',
        },
      } as unknown as DevReply
    },
  } as unknown as DevRuntimeService
  const result = await readLaunchFacts({
    client: workspaceClient([agent('3')]),
    runtime,
    scope,
    workspaceId: scope.workspaceId,
    readDefaultModel: async () => ({ kind: 'harness_default' }),
  })
  expect(result.installations.map((item) => item.id)).toEqual(['claude', 'pi'])
  expect(seen).toEqual([
    'dev.harness.inventory',
    'dev.harness.inventoryRefresh',
    'dev.harness.inventory',
  ])
})

test('a fresh inventory is not rescanned', async () => {
  const seen: string[] = []
  await readLaunchFacts({
    client: workspaceClient([agent('3')]),
    runtime: runtimeWith([entry('claude', 'claude-code')], seen),
    scope,
    workspaceId: scope.workspaceId,
    readDefaultModel: async () => ({ kind: 'harness_default' }),
  })
  expect(seen).toEqual(['dev.harness.inventory'])
})

const decide = (
  overrides: Partial<Parameters<typeof createDevLaunchDecision>[0]> = {},
  loads: string[] = []
) =>
  createDevLaunchDecision({
    client: { resolveDecision: async () => ({ status: 500, body: null }) },
    runtime: runtimeWith([entry('inst-claude', 'claude-code'), entry('inst-pi', 'pi')]),
    model: {} as never,
    conversation,
    workspaceId: scope.workspaceId,
    loadFacts: async () => (loads.push('facts'), facts()),
    onLaunched: () => {},
    ...overrides,
  })
const recorder = (sent: Record<string, unknown>[]) => ({
  resolveDecision: async (_id: string, envelope: Record<string, unknown>) => {
    sent.push(envelope)
    return { status: 500, body: null }
  },
})

test('nothing is read until a launch is resolved; then Auto sends the stored model', async () => {
  const sent: Record<string, unknown>[] = []
  const loads: string[] = []
  const decision = decide({ client: recorder(sent) }, loads)
  const auto = decision.decisionRequest({ mode: 'auto', objective: ' hello ', explicitPins: {} })
  expect(loads).toEqual([])
  expect(auto.objective).toBe('hello')
  await decision.decisionConsumer.client.resolve(auto).catch(() => {})
  expect(loads).toEqual(['facts'])
  const parameters = sent[0]!.parameters as Record<string, any>
  expect(sent[0]).toMatchObject({
    operation: 'decision.resolve',
    contractVersion: { major: 4, minor: 0 },
  })
  expect(parameters.availableRuntimes[0].harnessIds).toEqual(['pi', 'claude-code'])
  expect(parameters.projectDefaults).toEqual({ model: { modelId: 'gpt-x' } })
  expect(parameters.explicitPins).toEqual({})
  expect(sent[0]!.requestId).toBe(auto.requestId)
})

test('Customize carries the user pins and a long objective is bounded', async () => {
  const sent: Record<string, unknown>[] = []
  const decision = decide({ client: recorder(sent) })
  const custom = decision.decisionRequest({
    mode: 'customize',
    objective: 'x'.repeat(5000),
    explicitPins: { harness: { harnessId: 'claude-code' }, model: { modelId: 'sonnet' } },
  })
  await decision.decisionConsumer.client.resolve(custom).catch(() => {})
  const parameters = sent[0]!.parameters as Record<string, any>
  expect(parameters.explicitPins).toEqual({
    harness: { harnessId: 'claude-code' },
    model: { modelId: 'sonnet' },
  })
  expect(Array.from(parameters.objective)).toHaveLength(4096)
  const bare = decision.decisionRequest({ mode: 'customize', objective: 'x', explicitPins: {} })
  await expect(decision.decisionConsumer.client.resolve(bare)).rejects.toThrow('Choose a model')
})

test('when the Control Plane is not reached this machine picks the harness and model itself', async () => {
  const decision = decide()
  const auto = decision.decisionRequest({ mode: 'auto', objective: 'go', explicitPins: {} })
  const local = (await decision.decisionConsumer.client.resolve(auto)) as any
  expect(local.requestId).toBe(auto.requestId)
  expect(local.resolution.harness).toEqual({ harnessId: 'pi' })
  expect(local.resolution.model).toEqual({ modelId: 'gpt-x' })
  expect(local.resolution.runtime.harnessIds).toEqual(['pi', 'claude-code'])
  expect(local.diagnostics).toEqual([])
  const pinned = decision.decisionRequest({
    mode: 'customize',
    objective: 'go',
    explicitPins: { harness: { harnessId: 'claude-code' }, model: { modelId: 'sonnet' } },
  })
  const choice = (await decision.decisionConsumer.client.resolve(pinned)) as any
  expect(choice.resolution.harness).toEqual({ harnessId: 'claude-code' })
  expect(choice.resolution.model).toEqual({ modelId: 'sonnet' })
})

test('a machine deciding for itself leaves the model to the harness when none is named', async () => {
  const created: Record<string, unknown>[] = []
  const decision = decide({
    loadFacts: async () => ({
      local: true,
      installations: [{ id: 'inst-claude', family: 'claude-code', name: 'Claude', models: [] }],
      agent: facts().agent,
    }),
    model: {
      create: async (input: Record<string, unknown>) => (
        created.push(input),
        { runtimeSessionId: 's' }
      ),
    } as never,
  })
  const request = decision.decisionRequest({ mode: 'auto', objective: 'go', explicitPins: {} })
  const local = (await decision.decisionConsumer.client.resolve(request)) as any
  expect(local.resolution.harness).toEqual({ harnessId: 'claude-code' })
  expect(local.resolution.model).toEqual({ modelId: 'harness-default' })
  await decision.decisionConsumer.onResolved(local, request)
  expect(created).toHaveLength(1)
  expect(created[0]).not.toHaveProperty('modelId')
  expect(created[0]).toMatchObject({ harnessInstallationId: 'inst-claude', attachTerminal: true })
})

test('an ACP harness runs as its own process; any other attaches a terminal', async () => {
  const created: Record<string, unknown>[] = []
  const run = async (acpAvailability: string) => {
    const decision = decide({
      runtime: runtimeWith([{ ...entry('inst-open', 'opencode'), acpAvailability }]),
      loadFacts: async () => ({
        local: true,
        installations: [
          {
            id: 'inst-open',
            family: 'opencode',
            name: 'OpenCode',
            acp: acpAvailability === 'available',
            models: [],
          },
        ],
        agent: facts().agent,
      }),
      model: {
        create: async (input: Record<string, unknown>) => (
          created.push(input),
          { runtimeSessionId: 's' }
        ),
      } as never,
    })
    const request = decision.decisionRequest({ mode: 'auto', objective: 'go', explicitPins: {} })
    const resolved = (await decision.decisionConsumer.client.resolve(request)) as any
    await decision.decisionConsumer.onResolved(resolved, request)
  }
  await run('available')
  await run('adapter_required')
  expect(created.map((input) => input.attachTerminal)).toEqual([false, true])
})

test('a Control Plane refusal is final: this machine does not override it', async () => {
  const decision = decide({
    client: {
      resolveDecision: async () => ({
        status: 422,
        body: { error: { code: 'MODEL_ACCESS_NOT_ENTITLED' } },
      }),
    },
  })
  const auto = decision.decisionRequest({ mode: 'auto', objective: 'go', explicitPins: {} })
  await expect(decision.decisionConsumer.client.resolve(auto)).rejects.toThrow(
    'MODEL_ACCESS_NOT_ENTITLED'
  )
})

test('the launch asks with the preference chosen when it was requested, Balanced by default', async () => {
  const sent: Record<string, unknown>[] = []
  let preference: 'cost' | 'balanced' | 'latency' = 'cost'
  const decision = decide({
    client: recorder(sent),
    costLatencyPreference: () => preference,
  })
  const first = decision.decisionRequest({ mode: 'auto', objective: 'one', explicitPins: {} })
  expect((first as Record<string, unknown>).costLatencyPreference).toBe('cost')
  // Changing the preference afterwards does not change a launch already asked for.
  preference = 'latency'
  await decision.decisionConsumer.client.resolve(first).catch(() => {})
  expect((sent[0]!.parameters as Record<string, unknown>).costLatencyPreference).toBe('cost')
  const second = decision.decisionRequest({ mode: 'auto', objective: 'two', explicitPins: {} })
  await decision.decisionConsumer.client.resolve(second).catch(() => {})
  expect((sent[1]!.parameters as Record<string, unknown>).costLatencyPreference).toBe('latency')
  const plain = decide({ client: recorder(sent) })
  const bare = plain.decisionRequest({ mode: 'auto', objective: 'three', explicitPins: {} })
  expect((bare as Record<string, unknown>).costLatencyPreference).toBe('balanced')
})

const resolved = (request: { requestId: string }, harnessId: string, model: unknown) =>
  ({
    schemaVersion: 1,
    requestId: request.requestId,
    workspaceId: 'wsp_x',
    contractVersion: { major: 1, minor: 1 },
    resolvedAt: '2026-11-01T00:00:00Z',
    mode: 'auto',
    resolution: { harness: { harnessId }, model },
  }) as never

test('a resolution launches exactly the chosen harness and model with the full prompt', async () => {
  const created: unknown[] = []
  const launched: string[] = []
  const decision = decide({
    model: {
      create: async (input: unknown) => (created.push(input), { runtimeSessionId: 'ses_new' }),
    } as never,
    onLaunched: (value) => launched.push(value.runtimeSessionId),
  })
  const request = decision.decisionRequest({
    mode: 'auto',
    objective: 'y'.repeat(5000),
    explicitPins: {},
  })
  await decision.decisionConsumer.client.resolve(request).catch(() => {})
  await decision.decisionConsumer.onResolved(
    resolved(request, 'claude-code', { modelId: 'sonnet' }),
    request
  )
  expect(created).toEqual([
    {
      projectId: 'p',
      repoId: 'r',
      worktreeId: 'w',
      agentProfileId: 'prf_01K8Z0CTYEAD0000000000000A',
      agentProfileVersion: 3,
      harnessInstallationId: 'inst-claude',
      modelId: 'sonnet',
      initialPrompt: 'y'.repeat(5000),
      attachTerminal: true,
      idempotencyKey: request.requestId,
    },
  ])
  expect(launched).toEqual(['ses_new'])
  await expect(
    decision.decisionConsumer.onResolved(
      resolved(request, 'claude-code', { modelId: 'sonnet' }),
      request
    )
  ).rejects.toThrow('no longer current')
})

test('no other harness or model is substituted when the choice cannot launch', async () => {
  const created: unknown[] = []
  const make = () =>
    decide({
      runtime: runtimeWith([entry('inst-pi', 'pi')]),
      model: { create: async (input: unknown) => created.push(input) } as never,
    })
  const gone = make()
  const first = gone.decisionRequest({ mode: 'auto', objective: 'go', explicitPins: {} })
  await gone.decisionConsumer.client.resolve(first).catch(() => {})
  await expect(
    gone.decisionConsumer.onResolved(resolved(first, 'claude-code', { modelId: 'sonnet' }), first)
  ).rejects.toThrow('No other harness was substituted')
  const withheld = make()
  const second = withheld.decisionRequest({ mode: 'auto', objective: 'go', explicitPins: {} })
  await withheld.decisionConsumer.client.resolve(second).catch(() => {})
  await expect(
    withheld.decisionConsumer.onResolved(
      resolved(second, 'pi', { withheld: 'NO_DEFAULT_MODEL' }),
      second
    )
  ).rejects.toThrow('chose no model')
  expect(created).toEqual([])
})

test("customization offers the machine's families and the models of the chosen one", () => {
  const picked: string[] = []
  const options = launchCustomization(
    facts(),
    { harnessId: 'claude-code' },
    {
      harness: (id) => picked.push(id),
      model: (id) => picked.push(id),
      effort: () => {},
    }
  )
  expect(options.harnessOptions.map((item) => item.id)).toEqual(['pi', 'claude-code'])
  expect(options.modelOptions.map((item) => item.id)).toEqual(['sonnet'])
  options.onModelChange?.('sonnet')
  expect(picked).toEqual(['sonnet'])
})

test('Auto retains a blocked stored default instead of substituting an inventory model', async () => {
  for (const agents of [[], [agent('3')]]) {
    const blocker = 'The saved direct model is revoked. No other model was substituted.'
    const loaded = await readLaunchFacts({
      client: workspaceClient(agents),
      runtime: runtimeWith([entry('inst-pi', 'pi')]),
      scope,
      workspaceId: scope.workspaceId,
      readDefaultModel: async () => ({ kind: 'blocked', message: blocker }),
    })
    const sent: Record<string, unknown>[] = []
    const decision = decide({ loadFacts: async () => loaded, client: recorder(sent) })
    const request = decision.decisionRequest({ mode: 'auto', objective: 'go', explicitPins: {} })
    await expect(decision.decisionConsumer.client.resolve(request)).rejects.toThrow(blocker)
    expect(sent).toEqual([])
    const unpinned = decision.decisionRequest({
      mode: 'customize',
      objective: 'go',
      explicitPins: {},
    })
    await expect(decision.decisionConsumer.client.resolve(unpinned)).rejects.toThrow(blocker)
    expect(sent).toEqual([])
  }
})

test('Customize may explicitly choose a model without silently using a blocked default', async () => {
  const loaded = await readLaunchFacts({
    client: workspaceClient([]),
    runtime: runtimeWith([entry('inst-pi', 'pi')]),
    scope,
    workspaceId: scope.workspaceId,
    readDefaultModel: async () => ({ kind: 'blocked', message: 'Stored model unavailable.' }),
  })
  const decision = decide({ loadFacts: async () => loaded })
  const request = decision.decisionRequest({
    mode: 'customize',
    objective: 'go',
    explicitPins: { harness: { harnessId: 'pi' }, model: { modelId: 'explicit-model' } },
  })
  const result = await decision.decisionConsumer.client.resolve(request)
  expect(result.resolution.model).toEqual({ modelId: 'explicit-model' })
})

test('an empty blocker diagnostic cannot authorize Auto substitution', async () => {
  const sent: Record<string, unknown>[] = []
  const decision = decide({
    loadFacts: async () => ({ ...facts(), defaultModelBlocker: '' }),
    client: recorder(sent),
  })
  const request = decision.decisionRequest({ mode: 'auto', objective: 'go', explicitPins: {} })
  await expect(decision.decisionConsumer.client.resolve(request)).rejects.toThrow(
    'stored direct-session model is unavailable'
  )
  expect(sent).toEqual([])
})

test('a machine on its own profile starts a conversation on the first launchable family', () => {
  const claude = { id: 'c', family: 'claude-code', name: 'Claude', models: [] }
  const opencode = { id: 'o', family: 'opencode', name: 'OpenCode', models: [] }
  expect(preferredInstallation([opencode, claude])?.id).toBe('c')
  expect(preferredInstallation([opencode])?.id).toBe('o')
  expect(preferredInstallation([])).toBeUndefined()
})

test('the harness the person put first in Settings starts new sessions, and the list follows that order', () => {
  const claude = { id: 'c', family: 'claude-code', name: 'Claude', models: [] }
  const codex = { id: 'x', family: 'codex', name: 'Codex', models: [] }
  const original = harnessOrder.order()
  try {
    harnessOrder.makeDefault('codex')
    flush()
    expect(preferredInstallation([claude, codex])?.id).toBe('x')
    const custom = launchCustomization(
      { ...facts(), installations: [claude, codex] },
      {},
      { harness() {}, model() {}, effort() {} }
    )
    expect(custom.harnessOptions.map((option) => option.id)).toEqual(['codex', 'claude-code'])
  } finally {
    harnessOrder.makeDefault(original[0]!)
    flush()
  }
})

const machine = (): LaunchFacts => ({
  ...facts(),
  installations: [
    {
      id: 'inst-claude',
      family: 'claude-code',
      name: 'Claude Code',
      acp: true,
      models: [
        { id: 'opus', displayName: 'Opus' },
        { id: 'sonnet', displayName: 'Sonnet' },
      ],
    },
    { id: 'inst-codex', family: 'codex', name: 'Codex', acp: true, models: [] },
  ],
})
expect(
  rememberedLaunchSelection(machine(), { harnessId: 'claude-code', modelId: 'sonnet' })
).toEqual({
  harnessId: 'claude-code',
  modelId: 'sonnet',
})
// The model is gone: the harness still stands, the model is not replaced by another.
expect(
  rememberedLaunchSelection(machine(), { harnessId: 'claude-code', modelId: 'haiku' })
).toEqual({
  harnessId: 'claude-code',
})
// The harness is gone: nothing is remembered.

test('a remembered harness and model are offered again only while this machine still has them', () => {
  expect(rememberedLaunchSelection(machine(), { harnessId: 'opencode', modelId: 'x' })).toEqual({})
  expect(rememberedLaunchSelection(machine(), {})).toEqual({})
})

test('the reasoning control is offered only for a harness that takes one, with the levels its CLI accepts', () => {
  const none = { harness() {}, model() {}, effort() {} }
  const claude = { id: 'c', family: 'claude-code', name: 'Claude', acp: true, models: [] }
  const codex = { id: 'x', family: 'codex', name: 'Codex', acp: false, models: [] }
  const opencode = { id: 'o', family: 'opencode', name: 'OpenCode', acp: true, models: [] }
  const pi = { id: 'p', family: 'pi', name: 'Pi', acp: false, models: [] }
  const loaded = { ...facts(), installations: [claude, codex, opencode, pi] }
  const levels = (harnessId: string) =>
    launchCustomization(loaded, { harnessId }, none).effortOptions?.map((option) => option.id)
  expect(levels('claude-code')).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
  expect(levels('codex')).toEqual(['low', 'medium', 'high'])
  expect(levels('pi')).toEqual(['low', 'medium', 'high', 'xhigh'])
  // opencode takes no reasoning level here, so none is offered.
  expect(levels('opencode')).toEqual([])
  // The pick shows only while it is one the harness takes; otherwise the harness's own default
  // is pre-selected, so the pill always names a real level.
  expect(launchCustomization(loaded, { harnessId: 'codex', effort: 'high' }, none).effortId).toBe(
    'high'
  )
  expect(launchCustomization(loaded, { harnessId: 'codex', effort: 'max' }, none).effortId).toBe(
    'medium'
  )
  expect(launchCustomization(loaded, { harnessId: 'claude-code' }, none).effortId).toBe('high')
  expect(launchCustomization(loaded, { harnessId: 'opencode' }, none).effortId).toBeUndefined()
  const labels = launchCustomization(loaded, { harnessId: 'claude-code' }, none).effortOptions
  expect(labels?.find((option) => option.id === 'xhigh')?.label).toBe('Extra high')
})

test('a Customize launch sends the chosen level to a harness that takes it, and Auto sends none', async () => {
  const created: Record<string, unknown>[] = []
  let chosen: string | undefined = 'high'
  const decision = decide({
    effort: () => chosen,
    loadFacts: async () => ({
      local: true,
      installations: [
        { id: 'inst-claude', family: 'claude-code', name: 'Claude', acp: true, models: [] },
        { id: 'inst-open', family: 'opencode', name: 'OpenCode', acp: true, models: [] },
      ],
      agent: facts().agent,
    }),
    runtime: runtimeWith([entry('inst-claude', 'claude-code'), entry('inst-open', 'opencode')]),
    model: {
      create: async (input: Record<string, unknown>) => (
        created.push(input),
        { runtimeSessionId: 's' }
      ),
    } as never,
  })
  const launch = async (mode: 'auto' | 'customize', harnessId: string) => {
    const request = decision.decisionRequest({
      mode,
      objective: 'go',
      explicitPins: mode === 'customize' ? { harness: { harnessId } } : {},
    })
    const decided = (await decision.decisionConsumer.client.resolve(request)) as any
    await decision.decisionConsumer.onResolved(decided, request)
  }
  await launch('customize', 'claude-code')
  await launch('customize', 'opencode')
  await launch('auto', 'claude-code')
  chosen = undefined
  await launch('customize', 'claude-code')
  expect(created.map((input) => [input.harnessInstallationId, input.effort])).toEqual([
    ['inst-claude', 'high'],
    // The level is read when the launch is asked for; a harness without one never gets it.
    ['inst-open', undefined],
    // Auto never carries a Customize pick.
    ['inst-claude', undefined],
    // Customize with no pick sends the level its pill showed: the harness's own default.
    ['inst-claude', 'high'],
  ])
})

test('the level last chosen for a harness is seeded back only while it still takes it', () => {
  const loaded = { ...facts(), installations: facts().installations }
  const efforts = { 'claude-code': 'max', pi: 'xhigh', codex: 'low' }
  expect(launchSelectionWithEffort(loaded, { harnessId: 'claude-code' }, efforts)).toEqual({
    harnessId: 'claude-code',
    effort: 'max',
  })
  // With nothing pinned, the harness that would start (the first launchable) supplies it.
  expect(launchSelectionWithEffort(loaded, {}, efforts)).toEqual({ effort: 'xhigh' })
  // A harness that is not on this machine, or a level it stopped taking, seeds nothing.
  expect(launchSelectionWithEffort(loaded, { harnessId: 'codex' }, efforts)).toEqual({
    harnessId: 'codex',
    effort: 'low',
  })
  expect(launchSelectionWithEffort(loaded, { harnessId: 'codex' }, { codex: 'max' })).toEqual({
    harnessId: 'codex',
  })
  // A level already on the selection is kept.
  expect(
    launchSelectionWithEffort(loaded, { harnessId: 'claude-code', effort: 'low' }, efforts)
  ).toEqual({ harnessId: 'claude-code', effort: 'low' })
})

const codexModel = (id: string, levels: string[]) => ({
  id,
  displayName: id,
  capabilities: levels.map((level) => `effort:${level}`),
})

test('a Codex model offers the reasoning levels it advertises, and the common three when it advertises none', () => {
  const none = { harness() {}, model() {}, effort() {} }
  const codex = {
    id: 'x',
    family: 'codex',
    name: 'Codex',
    acp: false,
    models: [
      codexModel('big', ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']),
      codexModel('small', ['low', 'medium', 'high', 'xhigh']),
      codexModel('unlisted', []),
    ],
  }
  const loaded = { ...facts(), installations: [codex] }
  const offered = (modelId?: string, effort?: string) => {
    const custom = launchCustomization(loaded, { harnessId: 'codex', modelId, effort }, none)
    return [custom.effortOptions?.map((option) => option.id), custom.effortId]
  }
  expect(offered('big')[0]).toEqual(['low', 'medium', 'high', 'xhigh', 'max', 'ultra'])
  expect(offered('small')[0]).toEqual(['low', 'medium', 'high', 'xhigh'])
  expect(offered('unlisted')[0]).toEqual(['low', 'medium', 'high'])
  // The harness picks the model: nothing is known about it, so only the common three.
  expect(offered(undefined)[0]).toEqual(['low', 'medium', 'high'])
  expect(
    launchCustomization(loaded, { harnessId: 'codex', modelId: 'big' }, none).effortOptions?.find(
      (option) => option.id === 'ultra'
    )?.label
  ).toBe('Ultra')
  // A level shows as chosen only on a model that advertises it.
  expect(offered('big', 'max')[1]).toBe('max')
  // Otherwise the pill shows the default level the model takes.
  expect(offered('small', 'max')[1]).toBe('medium')
  // A remembered level is seeded back only for a model that takes it.
  expect(
    launchSelectionWithEffort(loaded, { harnessId: 'codex', modelId: 'big' }, { codex: 'ultra' })
  ).toEqual({
    harnessId: 'codex',
    modelId: 'big',
    effort: 'ultra',
  })
  expect(
    launchSelectionWithEffort(loaded, { harnessId: 'codex', modelId: 'small' }, { codex: 'ultra' })
  ).toEqual({
    harnessId: 'codex',
    modelId: 'small',
  })
})

test('a launch sends a Codex level only if the model that starts advertises it', async () => {
  const created: Record<string, unknown>[] = []
  let chosen: string | undefined = 'ultra'
  const codexEntry = {
    ...entry('inst-codex', 'codex'),
    models: [codexModel('big', ['low', 'high', 'ultra']), codexModel('small', ['low', 'high'])],
  }
  const decision = decide({
    effort: () => chosen,
    loadFacts: async () => ({
      local: true,
      installations: [
        { id: 'inst-codex', family: 'codex', name: 'Codex', acp: false, models: codexEntry.models },
      ],
      agent: facts().agent,
    }),
    runtime: runtimeWith([codexEntry]),
    model: {
      create: async (input: Record<string, unknown>) => (
        created.push(input),
        { runtimeSessionId: 's' }
      ),
    } as never,
  })
  const launch = async (modelId: string) => {
    const request = decision.decisionRequest({
      mode: 'customize',
      objective: 'go',
      explicitPins: { harness: { harnessId: 'codex' }, model: { modelId } },
    })
    const decided = (await decision.decisionConsumer.client.resolve(request)) as any
    await decision.decisionConsumer.onResolved(decided, request)
  }
  await launch('big')
  await launch('small')
  chosen = 'high'
  await launch('small')
  expect(created.map((input) => [input.modelId, input.effort])).toEqual([
    ['big', 'ultra'],
    // A level the model does not advertise is not sent, so Codex never gets one it would refuse:
    // the pill's pre-selected level for that model goes instead.
    ['small', 'low'],
    ['small', 'high'],
  ])
})

test('a device launch starts the remembered harness on its provider-qualified model (#245, #246)', () => {
  const pi = {
    id: 'p',
    family: 'pi',
    name: 'Pi',
    acp: true,
    models: [
      { id: 'opencode-go/mimo-v2.6-flash', displayName: 'MiMo 2.6 Flash', capabilities: [] },
    ],
  }
  const claude = { id: 'c', family: 'claude-code', name: 'Claude', acp: true, models: [] }
  expect(
    deviceLaunchChoice([claude, pi], { harnessId: 'pi', modelId: 'opencode-go/mimo-v2.6-flash' })
  ).toEqual({ installation: pi, modelId: 'opencode-go/mimo-v2.6-flash' })
  // A model this machine no longer lists is dropped, and the harness runs its own default.
  expect(deviceLaunchChoice([pi], { harnessId: 'pi', modelId: 'gone/model' })).toEqual({
    installation: pi,
  })
  // A harness that is no longer here is not substituted by name; the preferred one starts.
  expect(deviceLaunchChoice([pi], { harnessId: 'codex' })?.installation.id).toBe('p')
  expect(deviceLaunchChoice([], {})).toBeUndefined()
})

const reply = (command: DevCommand, value: unknown) =>
  ({
    schemaVersion: 1,
    operation: command.operation,
    requestId: command.requestId,
    ok: true,
    observedAt: '2026-11-01T00:00:00.000Z',
    value,
  }) as unknown as DevReply

test('the panel default model is the workspace default, and launching it takes that model (#76)', async () => {
  const launchFacts = facts()
  const installation = { ...launchFacts.installations[1]!, acp: true }
  // Workspace default is the empty pick: the default harness, with no model named.
  const chosen = deviceLaunchChoice([installation], {})!
  expect(chosen).not.toHaveProperty('modelId')
  expect(chosen.workspaceDefault).toBe(true)
  const input = deviceLaunchInput(launchFacts, chosen, 'Fix it', 'k-panel')
  expect(input).not.toHaveProperty('modelId')
  expect(input).not.toHaveProperty('harnessDefaultModel')
  // A harness picked on its own runs on that harness's own model, never the workspace's.
  const own = deviceLaunchInput(
    launchFacts,
    deviceLaunchChoice([installation], { harnessId: 'pi' })!,
    'Fix it',
    'k-own'
  )
  expect(own).not.toHaveProperty('modelId')
  expect(own.harnessDefaultModel).toBe(true)

  // Through the real conversation model: no model named takes the workspace's stored default.
  const session = {
    id: '00000000-0000-4000-8000-000000000010',
    scope,
    projectId: 'project-1',
    repoId: 'repo-1',
    worktreeId: 'worktree-1',
    lifecycle: 'ready',
    archived: false,
    projection: 'structured',
    generation: 1,
    version: 1,
  }
  const launches: Array<Record<string, unknown>> = []
  const runtime = {
    state: () => ({ status: 'ready' }),
    capabilitySnapshot: async () => ({
      scope,
      granted: [],
      unavailable: [],
      channelGeneration: 1,
      observedAt: '',
    }),
    execute: async (command: DevCommand) => {
      if (command.operation === 'dev.project.list')
        return reply(command, {
          items: [{ id: 'project-1', scope, repoIds: ['repo-1'], lifecycle: 'ready', version: 1 }],
          observedAt: '2026-11-01T00:00:00.000Z',
        })
      if (command.operation === 'dev.session.get') return reply(command, session)
      if (command.operation === 'dev.session.list') return reply(command, { items: [session] })
      if (command.operation === 'dev.session.launchHarness') {
        launches.push(command.body as Record<string, unknown>)
        return reply(command, { id: 'run-1', runtimeSessionId: session.id })
      }
      throw new Error(`unexpected ${command.operation}`)
    },
  } as unknown as DevRuntimeService
  const model = createChatConversationModel(runtime, scope, {
    initialModel: async () => ({ kind: 'model', modelId: 'workspace/stored-model' }),
  })
  await model.launch(session.id, input)
  expect(launches).toHaveLength(1)
  expect(launches[0]).toMatchObject({
    harnessInstallationId: 'inst-pi',
    modelId: 'workspace/stored-model',
    initialPrompt: 'Fix it',
    attachTerminal: false,
  })
})

test('Customize offers no model for a harness whose terminal takes none, and its launch names none', async () => {
  const none = { harness() {}, model() {}, effort() {} }
  const models = [{ id: 'gpt-5', displayName: 'GPT-5', capabilities: [] }]
  const goose = { id: 'inst-goose', family: 'goose', name: 'Goose', acp: false, models }
  const hosted = { ...facts(), local: false, installations: [goose] }
  const offered = (acp: boolean) =>
    launchCustomization({ ...hosted, installations: [{ ...goose, acp }] }, {}, none).modelOptions
  expect(offered(false)).toEqual([])
  expect(offered(true)).toHaveLength(1)

  const created: Record<string, unknown>[] = []
  const sent: Record<string, unknown>[] = []
  const decision = decide({
    client: recorder(sent),
    loadFacts: async () => hosted,
    runtime: runtimeWith([{ ...entry('inst-goose', 'goose'), models }]),
    model: {
      create: async (input: Record<string, unknown>) => (
        created.push(input),
        { runtimeSessionId: 's' }
      ),
    } as never,
  })
  const request = decision.decisionRequest({
    mode: 'customize',
    objective: 'go',
    explicitPins: { harness: { harnessId: 'goose' } },
  })
  // The Control Plane still gets the model it asks for, so nobody is stopped for not picking one.
  await decision.decisionConsumer.client.resolve(request).catch(() => {})
  expect(sent).toHaveLength(1)
  await decision.decisionConsumer.onResolved(
    resolved(request, 'goose', { modelId: 'gpt-5' }),
    request
  )
  expect(created[0]).toMatchObject({ attachTerminal: true, harnessDefaultModel: true })
  expect(created[0]).not.toHaveProperty('modelId')
})
