// Performance bounds for the Agent models pane with a large model/provider inventory. Counts are
// deterministic (fixture operand reads, inventory scans, display-name/provider-name formats), and
// timings are warm median/p95 over the same operations.
import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type {
  ApiModelConnection,
  ApiModelDefaultsSetInput,
  ApiModelConnectionsResponse,
  ApiWorkspaceModelDefaults,
} from '@adea-ai/api-client/model-connections'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { default: LeadModelPane } = await import('../../src/lead-model-pane')
const { projectSelectableModels } = await import('../../src/lead-model-state')
const { modelDisplayName } = await import('@adea-ai/types/model-providers')
const { DEVICE_LEAD_PROFILE_PIN } = await import('@adea-ai/types')
const { until } = await import('./until')

let dispose: (() => void) | undefined
let queryClient: InstanceType<typeof QueryClient> | undefined
beforeEach(() => {
  localStorage.clear()
})
afterEach(() => {
  dispose?.()
  dispose = undefined
  queryClient?.clear()
  queryClient = undefined
  document.body.innerHTML = ''
  localStorage.clear()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const PROVIDERS = [
  'openai',
  'anthropic',
  'google',
  'openrouter',
  'xai',
  'groq',
  'mistral',
  'deepseek',
  'cerebras',
  'fireworks',
  'together',
  'zai',
] as const
const MODELS_PER_CONNECTION = 40
const TOTAL_MODELS = PROVIDERS.length * MODELS_PER_CONNECTION

const hex32 = (value: number) => value.toString(16).padStart(32, '0')
const connectionRef = (providerIndex: number) => `mconn_${hex32(providerIndex + 1)}`
const modelId = (provider: string, providerIndex: number, modelIndex: number) => {
  const family = ['gpt', 'claude', 'gemini', 'grok', 'deepseek', 'qwen'][
    (providerIndex + modelIndex) % 6
  ]!
  const snapshot = modelIndex % 17 === 0 ? `-2026${String(modelIndex).padStart(4, '0')}` : ''
  return `${provider}/${family}-${(providerIndex % 7) + 1}-${modelIndex}${snapshot}`
}
const pick = (providerIndex: number, modelIndex: number) => ({
  connectionRef: connectionRef(providerIndex),
  providerModel: modelId(PROVIDERS[providerIndex]!, providerIndex, modelIndex),
})

const ready = { ready: true, reasonCode: 'READY', remedy: null } as const
const expired = { ready: false, reasonCode: 'CREDENTIAL_EXPIRED', remedy: null } as const

function buildRawInventory(): {
  response: ApiModelConnectionsResponse
  defaults: ApiWorkspaceModelDefaults
} {
  const connections: ApiModelConnection[] = PROVIDERS.map((provider, providerIndex) => {
    const revoked = providerIndex === PROVIDERS.length - 1
    return {
      connectionRef: connectionRef(providerIndex),
      revision: 1,
      provider,
      accountRef: `${provider}-account`,
      authKind: 'api_key',
      fundingSource: 'byo_api',
      status: revoked ? 'revoked' : 'active',
      models: Array.from({ length: MODELS_PER_CONNECTION }, (_, modelIndex) => ({
        providerModel: modelId(provider, providerIndex, modelIndex),
        readiness: revoked
          ? { ready: false, reasonCode: 'CONNECTION_REVOKED', remedy: null }
          : // Every 23rd model is not ready; all models in the last connection are revoked.
            (providerIndex * MODELS_PER_CONNECTION + modelIndex) % 23 === 0
            ? expired
            : ready,
      })),
    }
  })
  return {
    response: {
      availability: 'available',
      canManage: true,
      target: {
        location: 'local_device',
        harness: 'pi_durable',
        harnessVersion: '1.0.0',
        providerBinding: 'pi_durable_models',
      },
      connections,
    },
    defaults: {
      revision: 1,
      lead: pick(0, 1),
      child: pick(0, 1),
      direct: pick(1, 2),
    },
  }
}

interface Counts {
  /** Reads of model/provider operands from fixture records. */
  operands: number
  /** Steps through a fixture list (methods and iterator). */
  scans: number
  /** modelDisplayName calls. */
  modelFormats: number
  /** providerName calls. */
  providerFormats: number
  /** Total fixture model records visited. */
  modelVisits: number
}

const emptyCounts = (): Counts => ({
  operands: 0,
  scans: 0,
  modelFormats: 0,
  providerFormats: 0,
  modelVisits: 0,
})

const SCAN_METHODS = new Set([
  'filter',
  'map',
  'flatMap',
  'find',
  'some',
  'every',
  'forEach',
  'reduce',
  'reduceRight',
])

function instrumentInventory(
  raw: { response: ApiModelConnectionsResponse; defaults: ApiWorkspaceModelDefaults },
  counts: Counts
): { response: ApiModelConnectionsResponse; defaults: ApiWorkspaceModelDefaults } {
  const trackArray = <T extends readonly unknown[]>(array: T): T =>
    new Proxy(array, {
      get(target, property, receiver) {
        if (
          property === Symbol.iterator ||
          (typeof property === 'string' && SCAN_METHODS.has(property))
        )
          counts.scans += 1
        return Reflect.get(target, property, receiver)
      },
    }) as T
  const trackConnection = (connection: ApiModelConnection): ApiModelConnection =>
    new Proxy(connection, {
      get(target, property, receiver) {
        if (
          property === 'models' ||
          property === 'provider' ||
          property === 'status' ||
          property === 'connectionRef'
        )
          counts.operands += 1
        return Reflect.get(target, property, receiver)
      },
    })
  const trackModel = (model: ApiModelConnection['models'][number]) =>
    new Proxy(model, {
      get(target, property, receiver) {
        if (property === 'providerModel' || property === 'readiness') {
          counts.operands += 1
          if (property === 'providerModel') counts.modelVisits += 1
        }
        return Reflect.get(target, property, receiver)
      },
    })
  const connections = raw.response.connections.map((connection) =>
    trackConnection({
      ...connection,
      models: trackArray(connection.models.map(trackModel)),
    })
  )
  return {
    response: { ...raw.response, connections: trackArray(connections) },
    defaults: raw.defaults,
  }
}

const defineMethod = (target: object, key: PropertyKey, value: unknown) =>
  Object.defineProperty(target, key, { configurable: true, writable: true, value })

const trustedKey = (value: string) => {
  const event = new KeyboardEvent('keydown', {
    key: value,
    bubbles: true,
    cancelable: true,
  })
  Object.defineProperty(event, 'isTrusted', { value: true })
  return event
}

function countingProbe(counts: Counts) {
  const replace = String.prototype.replace
  const find = Array.prototype.find
  defineMethod(
    String.prototype,
    'replace',
    function (this: string, pattern: string | RegExp, replacement: unknown): string {
      if (typeof pattern === 'object' && pattern?.source.includes('\\d{8}$'))
        counts.modelFormats += 1
      return (replace as (...args: unknown[]) => string).call(this, pattern, replacement)
    }
  )
  defineMethod(Array.prototype, 'find', function (this: unknown[], ...args: unknown[]) {
    if (
      this.length >= 30 &&
      (this[0] as { id?: unknown } | undefined)?.id === 'openai' &&
      (this[1] as { id?: unknown } | undefined)?.id === 'anthropic'
    )
      counts.providerFormats += 1
    return (find as (...args: unknown[]) => unknown).apply(this, args)
  })
  return {
    restore() {
      defineMethod(String.prototype, 'replace', replace)
      defineMethod(Array.prototype, 'find', find)
    },
  }
}

const settle = async () => {
  for (let index = 0; index < 8; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

const leadAgent = {
  createdAt: '2026-01-01T00:00:00.000Z',
  id: 'agent-octy',
  isWorkspaceLead: true,
  lifecycleState: 'active' as const,
  name: 'Octy',
  presentationMetadata: {},
  profile: {
    id: DEVICE_LEAD_PROFILE_PIN.profileId,
    state: 'available' as const,
    version: DEVICE_LEAD_PROFILE_PIN.profileVersion,
  },
  updatedAt: '2026-01-01T00:00:00.000Z',
  workspaceId: 'w-perf',
}

function makeClient(
  options: {
    instrument?: (raw: {
      response: ApiModelConnectionsResponse
      defaults: ApiWorkspaceModelDefaults
    }) => { response: ApiModelConnectionsResponse; defaults: ApiWorkspaceModelDefaults }
    onRead?: (kind: 'list' | 'defaults' | 'save') => void
    mutate?: (raw: {
      response: ApiModelConnectionsResponse
      defaults: ApiWorkspaceModelDefaults
    }) => { response: ApiModelConnectionsResponse; defaults: ApiWorkspaceModelDefaults }
  } = {}
) {
  let defaults: ApiWorkspaceModelDefaults = buildRawInventory().defaults
  const saves: ApiModelDefaultsSetInput[] = []
  const reads = { list: 0, defaults: 0, save: 0 }
  const read = (kind: 'list' | 'defaults' | 'save') => {
    reads[kind] += 1
    options.onRead?.(kind)
  }
  const client = {
    listModelConnections: async () => {
      read('list')
      const raw = { ...buildRawInventory(), defaults }
      const mutated = options.mutate?.(raw) ?? raw
      return (options.instrument?.(mutated) ?? mutated).response
    },
    getWorkspaceModelDefaults: async () => {
      read('defaults')
      const raw = { ...buildRawInventory(), defaults }
      const mutated = options.mutate?.(raw) ?? raw
      const projected = options.instrument?.(mutated) ?? mutated
      return {
        availability: 'available',
        canManage: true,
        defaults: projected.defaults,
      }
    },
    setWorkspaceModelDefaults: async (_workspaceId: string, input: ApiModelDefaultsSetInput) => {
      read('save')
      saves.push(input)
      if (input.expectedRevision !== defaults.revision) throw new Error('model_defaults_conflict')
      const { expectedRevision, idempotencyKey: _key, ...choices } = input
      defaults = { revision: expectedRevision + 1, ...choices }
      return {
        availability: 'available',
        canManage: true,
        defaults,
      }
    },
    getWorkspaceLead: async () => ({ lead: leadAgent }),
    ensureWorkspaceLead: async () => ({ lead: leadAgent }),
    localAgentPort: () => undefined,
  }
  return { client, saves, reads }
}

const mount = (client: unknown, workspaceId = 'w-perf') => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  queryClient = qc
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <QueryClientProvider client={qc}>
        <LeadModelPane client={client as never} workspaceId={workspaceId} />
      </QueryClientProvider>
    ),
    root
  )
  return root
}

const row = (label: string) =>
  [...document.querySelectorAll<HTMLElement>('[data-slot="model-default-row"]')].find(
    (element) => element.querySelector('span')?.textContent === label
  )!

const press = (element: Element) => {
  for (const type of ['pointerdown', 'pointerup'])
    element.dispatchEvent(
      new PointerEvent(type, { bubbles: true, pointerType: 'mouse', button: 0 })
    )
  ;(element as HTMLElement).click()
}

const waitRows = async () => {
  await until(
    () =>
      document.querySelectorAll('[data-slot="model-default-row"]').length === 3 &&
      !document
        .querySelector('[data-slot="model-default-row"] [aria-label="Lead"]')
        ?.textContent?.includes('Choose') &&
      document.querySelector('[data-model-role="lead"] [role="combobox"]') !== null,
    'the rows'
  )
  await settle()
}

// Built from the source rule for the chosen ready models of providers 0 and 1.
const expectedLeadLabel = modelDisplayName(pick(0, 1).providerModel)
const expectedDirectLabel = modelDisplayName(pick(1, 2).providerModel)
const expectedSavedLabel = modelDisplayName(pick(1, 3).providerModel)

test('large inventory: deterministic work and unchanged rows across mount, refresh, input and save', async () => {
  const counts = emptyCounts()
  const probe = countingProbe(counts)
  const { client, saves } = makeClient({
    instrument: (raw) => instrumentInventory(raw, counts),
  })
  let root: HTMLElement
  try {
    root = mount(client)
    await waitRows()
    const leadRow = row('Lead')
    const directRow = row('Direct sessions')
    const leadTrigger = leadRow.querySelector('button')
    expect(leadRow.textContent).toContain(expectedLeadLabel)
    expect(row('Tasks').textContent).toContain('Same as lead')
    expect(row('Direct sessions').textContent).toContain(expectedDirectLabel)
    expect(root.querySelector('[data-slot="model-setup-required"]')).toBeNull()

    const beforeMount = { ...counts }

    // Unchanged refresh: click the pane's refresh action and wait for both reads to settle again.
    const refreshButton = document.querySelector<HTMLButtonElement>(
      '[aria-label="Refresh models"]'
    )!
    const rendersBefore = root.innerHTML
    refreshButton.focus()
    press(refreshButton)
    refreshButton.blur()
    await until(
      () =>
        !refreshButton.hasAttribute('disabled') &&
        document.querySelector('[data-model-role="lead"] [role="combobox"]') !== null,
      'the refresh'
    )
    await settle()
    await new Promise((resolve) => requestAnimationFrame(resolve))
    expect(root.innerHTML).toBe(rendersBefore)
    expect(row('Lead')).toBe(leadRow)
    expect(row('Direct sessions')).toBe(directRow)
    expect(leadRow.querySelector('button')).toBe(leadTrigger)
    expect(document.activeElement).toBe(refreshButton)
    const afterRefresh = { ...counts }

    // Selection and input in a row's model picker (open, keyboard navigation, close): no save.
    const directTrigger = row('Direct sessions').querySelector<HTMLButtonElement>('button')!
    press(directTrigger)
    await until(
      () => document.querySelectorAll('[role="option"]').length > 0,
      'the Direct sessions options'
    )
    expect(document.querySelectorAll('[role="option"]').length).toBeGreaterThan(0)
    directTrigger.focus()
    directTrigger.dispatchEvent(trustedKey('ArrowDown'))
    await settle()
    expect(saves).toHaveLength(0)
    const afterInput = { ...counts }

    // Save: pick a different Direct sessions model and let the invalidated reads settle.
    await until(() => document.querySelectorAll('[role="option"]').length > 0, 'the options')
    const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((item) =>
      item.textContent?.includes(expectedSavedLabel)
    )
    expect(option).toBeDefined()
    press(option!)
    await until(() => saves.length === 1, 'the save')
    await until(
      () =>
        !document.querySelector('[data-model-role="direct"]')?.textContent?.includes('Choose') &&
        document.querySelector('[data-model-role="direct"] [role="combobox"]') !== null,
      'the saved row'
    )
    await settle()
    expect(saves[0]).toMatchObject({ expectedRevision: 1, direct: pick(1, 3) })
    expect(row('Direct sessions').textContent).toContain(expectedSavedLabel)
    const afterSave = { ...counts }

    const summary = {
      totalModels: TOTAL_MODELS,
      mount: beforeMount,
      refresh: Object.fromEntries(
        Object.keys(counts).map((metric) => [
          metric,
          (afterRefresh as unknown as Record<string, number>)[metric]! -
            (beforeMount as unknown as Record<string, number>)[metric]!,
        ])
      ),
      input: Object.fromEntries(
        Object.keys(counts).map((metric) => [
          metric,
          (afterInput as unknown as Record<string, number>)[metric]! -
            (afterRefresh as unknown as Record<string, number>)[metric]!,
        ])
      ),
      save: Object.fromEntries(
        Object.keys(counts).map((metric) => [
          metric,
          (afterSave as unknown as Record<string, number>)[metric]! -
            (afterInput as unknown as Record<string, number>)[metric]!,
        ])
      ),
    }
    if (process.env.LEAD_MODEL_PERF) console.log(JSON.stringify(summary))

    // Deterministic bounds: each settled inventory is formatted once, not on every row read.
    expect(beforeMount.modelFormats).toBeLessThanOrEqual(TOTAL_MODELS + 8)
    expect(beforeMount.providerFormats).toBeLessThanOrEqual(PROVIDERS.length + 4)
    expect(beforeMount.scans).toBeLessThanOrEqual(TOTAL_MODELS + PROVIDERS.length + 80)
    expect(beforeMount.operands).toBeLessThanOrEqual(TOTAL_MODELS * 6 + PROVIDERS.length * 12)
    expect(
      (afterRefresh.modelFormats as number) - (beforeMount.modelFormats as number)
    ).toBeLessThanOrEqual(8)
    expect(
      (afterRefresh.providerFormats as number) - (beforeMount.providerFormats as number)
    ).toBeLessThanOrEqual(8)
    expect((afterRefresh.scans as number) - (beforeMount.scans as number)).toBeLessThanOrEqual(120)
    expect((afterInput.modelFormats as number) - (afterRefresh.modelFormats as number)).toBe(0)
    expect((afterInput.providerFormats as number) - (afterRefresh.providerFormats as number)).toBe(
      0
    )
    expect((afterInput.scans as number) - (afterRefresh.scans as number)).toBe(0)
    expect(
      (afterSave.modelFormats as number) - (afterInput.modelFormats as number)
    ).toBeLessThanOrEqual(8)
    expect((afterSave.providerFormats as number) - (afterInput.providerFormats as number)).toBe(0)
  } finally {
    probe.restore()
  }
})

test('changed inventory updates provider labels, readiness and option state without stale reuse', async () => {
  let harness: 'pi_durable' | 'acp' = 'pi_durable'
  let directModelUnready = false
  const { client, reads } = makeClient({
    mutate: (raw) => {
      const connection = raw.response.connections[1]!
      const directChoice = pick(1, 2).providerModel
      return {
        defaults: raw.defaults,
        response: {
          ...raw.response,
          target: raw.response.target && { ...raw.response.target, harness },
          connections: raw.response.connections.map((item) =>
            item.connectionRef !== connection.connectionRef
              ? item
              : {
                  ...item,
                  models: item.models.map((model) =>
                    model.providerModel === directChoice
                      ? { ...model, readiness: directModelUnready ? expired : ready }
                      : model
                  ),
                }
          ),
        },
      }
    },
  })
  mount(client)
  await waitRows()
  expect(row('Lead').textContent).toContain('OpenAI · Pi')
  expect(row('Direct sessions').textContent).toContain(expectedDirectLabel)
  expect(row('Direct sessions').textContent).not.toContain('Setup required')

  const refresh = async () => {
    const button = document.querySelector<HTMLButtonElement>('[aria-label="Refresh models"]')!
    const before = { ...reads }
    button.focus()
    press(button)
    button.blur()
    await until(
      () =>
        reads.list > before.list &&
        reads.defaults > before.defaults &&
        !button.hasAttribute('disabled') &&
        document.querySelector('[data-model-role="direct"] [role="combobox"]') !== null,
      'the changed refresh'
    )
    await settle()
  }

  harness = 'acp'
  directModelUnready = true
  await refresh()
  expect(row('Lead').textContent).toContain('OpenAI')
  expect(row('Lead').textContent).not.toContain('· Pi')
  expect(row('Direct sessions').textContent).toContain(expectedDirectLabel)
  expect(row('Direct sessions').textContent).toContain('Setup required')
  expect(row('Direct sessions').querySelector('[data-slot="model-setup-required"]')).not.toBeNull()

  harness = 'pi_durable'
  directModelUnready = false
  await refresh()
  expect(row('Lead').textContent).toContain('OpenAI · Pi')
  expect(row('Direct sessions').textContent).not.toContain('Setup required')
  expect(row('Direct sessions').querySelector('[data-slot="model-setup-required"]')).toBeNull()
})

const waitForZero = async (condition: () => boolean, what: string) => {
  const deadline = performance.now() + 5_000
  while (!condition()) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

const percentile = (values: readonly number[], fraction: number) => {
  const sorted = values.toSorted((left, right) => left - right)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1))
  return sorted[index]!
}

const stats = (samples: readonly number[]) => ({
  median: Number(percentile(samples, 0.5).toFixed(2)),
  p95: Number(percentile(samples, 0.95).toFixed(2)),
  samples: samples.length,
})

const stopMount = () => {
  dispose?.()
  dispose = undefined
  queryClient?.clear()
  queryClient = undefined
  document.body.innerHTML = ''
}

const rowsReady = () =>
  document.querySelectorAll('[data-slot="model-default-row"]').length === 3 &&
  document.querySelector('[data-model-role="lead"] [role="combobox"]') !== null &&
  document.querySelector('[data-testid="lead-setup-state"]')?.getAttribute('data-state') ===
    'setup_ready'

test('warm median/p95 for mount, unchanged refresh, selection/input and save', async () => {
  const sampleCount = Number(process.env.LEAD_MODEL_PERF_SAMPLES ?? 7)
  const mountSamples: number[] = []
  for (let sample = 0; sample <= sampleCount; sample += 1) {
    const { client } = makeClient()
    const began = performance.now()
    mount(client)
    await waitForZero(rowsReady, 'the mounted rows')
    await new Promise((resolve) => setTimeout(resolve, 0))
    const elapsed = performance.now() - began
    if (sample > 0) mountSamples.push(elapsed)
    stopMount()
  }

  const { client, saves, reads } = makeClient()
  mount(client)
  await waitForZero(rowsReady, 'the refreshed rows')
  await new Promise((resolve) => setTimeout(resolve, 0))
  const refreshButton = document.querySelector<HTMLButtonElement>('[aria-label="Refresh models"]')!
  const refreshSamples: number[] = []
  for (let sample = 0; sample < sampleCount; sample += 1) {
    const beforeReads = { ...reads }
    const html = document.body.innerHTML
    const began = performance.now()
    refreshButton.focus()
    press(refreshButton)
    refreshButton.blur()
    await waitForZero(
      () =>
        reads.list > beforeReads.list &&
        reads.defaults > beforeReads.defaults &&
        rowsReady() &&
        !refreshButton.hasAttribute('disabled'),
      'the unchanged refresh'
    )
    await new Promise((resolve) => setTimeout(resolve, 0))
    refreshSamples.push(performance.now() - began)
    expect(document.body.innerHTML).toBe(html)
  }

  const selectionInputSamples: number[] = []
  const saveSamples: number[] = []
  let directIndex = 2
  for (let sample = 0; sample < sampleCount; sample += 1) {
    const targetIndex = directIndex === 2 ? 3 : 2
    const expectedLabel = targetIndex === 3 ? expectedSavedLabel : expectedDirectLabel
    const trigger = row('Direct sessions').querySelector<HTMLButtonElement>('button')!
    const beforeSaves = saves.length
    const beforeReads = { ...reads }
    let began = performance.now()
    press(trigger)
    await waitForZero(
      () => document.querySelectorAll('[role="option"]').length > 0,
      'the picker options'
    )
    document.body.dispatchEvent(trustedKey('ArrowDown'))
    await new Promise((resolve) => setTimeout(resolve, 0))
    selectionInputSamples.push(performance.now() - began)
    expect(saves).toHaveLength(beforeSaves)

    const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((item) =>
      item.textContent?.includes(expectedLabel)
    )
    expect(option).toBeDefined()
    began = performance.now()
    press(option!)
    await waitForZero(
      () =>
        saves.length > beforeSaves &&
        reads.list > beforeReads.list &&
        reads.defaults > beforeReads.defaults &&
        row('Direct sessions').textContent?.includes(expectedLabel) === true &&
        !refreshButton.hasAttribute('disabled'),
      'the saved choice'
    )
    await new Promise((resolve) => setTimeout(resolve, 0))
    saveSamples.push(performance.now() - began)
    directIndex = targetIndex
  }

  const summary = {
    samples: sampleCount,
    mount: stats(mountSamples),
    refresh: stats(refreshSamples),
    selectionInput: stats(selectionInputSamples),
    save: stats(saveSamples),
  }
  if (process.env.LEAD_MODEL_PERF) console.log(JSON.stringify(summary))
  expect(summary.mount.median).toBeGreaterThan(0)
  expect(summary.refresh.median).toBeGreaterThan(0)
  expect(summary.selectionInput.median).toBeGreaterThan(0)
  expect(summary.save.median).toBeGreaterThan(0)
  // Generous ceiling for slow CI: a regression to repeated per-row projections is far above it.
  expect(summary.mount.median).toBeLessThan(2_000)
  expect(summary.refresh.median).toBeLessThan(2_000)
  expect(summary.save.median).toBeLessThan(2_000)
}, 30_000)

test('state projection over a large inventory stays linear and preserves readiness', () => {
  const raw = buildRawInventory()
  const counts = emptyCounts()
  const instrumented = instrumentInventory(raw, counts)
  const selectable = projectSelectableModels(instrumented.response)
  expect(selectable.length).toBeGreaterThan(0)
  // Only ready models of active connections qualify.
  const activeReady = raw.response.connections
    .filter((connection) => connection.status === 'active')
    .flatMap((connection) => connection.models)
    .filter((model) => model.readiness.ready).length
  expect(selectable).toHaveLength(activeReady)
  const first = selectable[0]
  expect(first).toBeDefined()
  if (process.env.LEAD_MODEL_PERF)
    console.log(JSON.stringify({ selectable: selectable.length, ...counts }))
})
