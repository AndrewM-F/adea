// Settings › Octy › Who pays: the payer menu and its conflict are projected from one inventory
// read, an unchanged refresh keeps the rendered output without revalidating, and every changed
// value still reaches the menu, conflict, and saved payer.
import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { modelConnectionsQueryKeys } = await import('@adea-ai/data/model-connections')
const { OctyPayerSection, defaultOctyHost, octyHostChoices } =
  await import('../../src/octy-settings')
const { payerLabel, payerOptions } = await import('../../src/lead-payer')
const { projectSelectableModels } = await import('../../src/lead-model-state')
const { octyDefaultPayer, setOctyDefaultPayer } = await import('../../src/octy-payer')
const { promisesSettled, until } = await import('./until')

const WS = 'wsp-octy-projection'
const CONNECTION_COUNT = 72
const MODELS_PER_CONNECTION = 3
const PROVIDERS = ['anthropic', 'openai', 'google', 'xai', 'deepseek', 'opencode-go']
const FUNDING = ['byo_api', 'external_subscription', 'hq_managed']

const connectionRef = (index: number) => `mconn_${index.toString(16).padStart(32, '0')}`
const providerModel = (connection: number, model: number) =>
  `${PROVIDERS[connection % PROVIDERS.length]}-family-${connection % 11}-${model}`
const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T

function makeInventory(options?: { connections?: number; funding?: string }) {
  return {
    availability: 'available',
    canManage: true,
    target: {
      location: 'local_device',
      harness: 'pi_durable',
      harnessVersion: '1.0.0',
      providerBinding: 'pi_durable_models',
    },
    connections: Array.from(
      { length: options?.connections ?? CONNECTION_COUNT },
      (_connection, index) => {
        const provider = PROVIDERS[index % PROVIDERS.length]!
        const fundingSource = options?.funding ?? FUNDING[index % FUNDING.length]!
        const accountRef =
          index % 5 === 0 ? `${provider}-key:${'a'.repeat(32)}` : `acct-${index % 17}`
        return {
          connectionRef: connectionRef(index),
          revision: 1,
          provider,
          accountRef,
          authKind: 'api_key',
          fundingSource,
          status: index % 37 === 36 ? 'revoked' : 'active',
          models: Array.from({ length: MODELS_PER_CONNECTION }, (_, model) => ({
            providerModel: providerModel(index, model),
            readiness:
              (index * 7 + model + 1) % 23 === 0
                ? {
                    ready: false,
                    reasonCode: 'MODEL_UNAVAILABLE',
                    remedy: { action: 'choose_available_model', message: 'Not ready' },
                  }
                : { ready: true, reasonCode: 'READY', remedy: null },
            ...(model === 0 ? { thinkingLevels: ['low', 'medium', 'high'] } : {}),
          })),
        }
      }
    ),
  }
}

function makeDefaults(connection = 0, model = 0, thinkingLevel?: string) {
  return {
    availability: 'available',
    canManage: true,
    defaults: {
      revision: 4,
      lead: {
        connectionRef: connectionRef(connection),
        providerModel: providerModel(connection, model),
        ...(thinkingLevel ? { thinkingLevel } : {}),
      },
    },
  }
}

function makeClient(inventory: unknown, defaults: unknown) {
  return {
    listModelConnections: async () => inventory as never,
    getWorkspaceModelDefaults: async () => defaults as never,
    piHostSwitch: async () => ({ status: 'running', enabled: true, spendCapUsd: '50' }),
    setPiHostSpendCap: async (_workspaceId: string, capUsd: string) => ({
      status: 'running',
      enabled: true,
      spendCapUsd: capUsd,
    }),
  }
}

let dispose: (() => void) | undefined
beforeEach(() => {
  localStorage.clear()
  setOctyDefaultPayer(WS, undefined)
  flush()
})
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  localStorage.clear()
  setOctyDefaultPayer(WS, undefined)
  flush()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const press = (element: Element) => {
  for (const type of ['pointerdown', 'pointerup'])
    element.dispatchEvent(
      new PointerEvent(type, { bubbles: true, pointerType: 'mouse', button: 0 })
    )
  ;(element as HTMLElement).click()
}

const trigger = (root: HTMLElement) =>
  root.querySelector<HTMLButtonElement>('button[aria-label="Default payer"]')!

async function mountPayer(client: unknown) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, structuralSharing: false } },
  })
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <QueryClientProvider client={queryClient}>
        <OctyPayerSection client={client as never} workspaceId={WS} />
      </QueryClientProvider>
    ),
    root
  )
  await until(() => {
    const queries = queryClient
      .getQueryCache()
      .findAll({ queryKey: modelConnectionsQueryKeys.all(WS) })
    const list = queries.find((query) => query.queryKey[3] === 'list')
    const defaults = queries.find((query) => query.queryKey[3] === 'defaults')
    return list?.state.status === 'success' && defaults?.state.status === 'success'
  }, 'the model queries')
  await promisesSettled()
  flush()
  const queries = queryClient
    .getQueryCache()
    .findAll({ queryKey: modelConnectionsQueryKeys.all(WS) })
  return {
    root,
    queryClient,
    listKey: queries.find((query) => query.queryKey[3] === 'list')!.queryKey,
    defaultsKey: queries.find((query) => query.queryKey[3] === 'defaults')!.queryKey,
  }
}

const menuOptions = () =>
  [...document.querySelectorAll<HTMLElement>('[role="option"]')].map(
    (option) => option.textContent ?? ''
  )

const openMenu = async (root: HTMLElement) => {
  press(trigger(root))
  await until(() => document.querySelectorAll('[role="option"]').length > 0, 'the payer menu')
}

const pick = async (root: HTMLElement, label: string) => {
  await openMenu(root)
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((item) =>
    item.textContent?.includes(label)
  )
  if (!option) throw new Error(`No payer option ${label}`)
  press(option)
  await promisesSettled()
  flush()
}

interface WorkCounts {
  calls: Record<string, number>
  regexTests: number
}

async function countWork(run: () => Promise<void>): Promise<WorkCounts> {
  const methods = [
    'filter',
    'map',
    'find',
    'findIndex',
    'some',
    'every',
    'flatMap',
    'join',
    'includes',
    'slice',
    'sort',
    'toSorted',
  ]
  const originals = new Map<string, unknown>()
  const calls: Record<string, number> = {}
  for (const method of methods) {
    const original = (Array.prototype as unknown as Record<string, unknown>)[method]
    originals.set(method, original)
    ;(Array.prototype as unknown as Record<string, unknown>)[method] = function (
      ...args: unknown[]
    ) {
      calls[method] = (calls[method] ?? 0) + 1
      return (original as (...outside: unknown[]) => unknown).apply(this, args)
    }
  }
  const regexPrototype = RegExp.prototype as unknown as Record<string, unknown>
  const originalTest = regexPrototype.test
  let regexTests = 0
  regexPrototype.test = function (this: RegExp, ...args: unknown[]) {
    regexTests += 1
    return (originalTest as (...outside: unknown[]) => boolean).apply(this, args)
  }
  try {
    await run()
  } finally {
    for (const method of methods)
      (Array.prototype as unknown as Record<string, unknown>)[method] = originals.get(method)
    regexPrototype.test = originalTest
  }
  return { calls, regexTests }
}

test('the payer menu lists the projected options and selecting one updates conflict and storage', async () => {
  setOctyDefaultPayer(WS, 'external_subscription')
  flush()
  const inventory = makeInventory()
  const mounted = await mountPayer(makeClient(inventory, makeDefaults()))

  const expected = [
    { label: payerLabel(undefined), detail: 'Whoever pays for the lead model' },
    ...payerOptions(projectSelectableModels(inventory)).map((option) => ({
      label: option.label,
      detail: option.detail,
    })),
  ]
  await openMenu(mounted.root)
  const options = menuOptions()
  expect(options).toHaveLength(expected.length)
  expected.forEach((option, index) => {
    expect(options[index]).toContain(option.label)
    expect(options[index]).toContain(option.detail)
  })

  // The lead is paid by API key; asking for a subscription warns before anything runs.
  expect(trigger(mounted.root).textContent).toBe('Your subscription')
  const conflict = mounted.root.querySelector('[data-payer-conflict]')
  expect(conflict).not.toBeNull()
  expect(conflict?.textContent).toContain(
    `${providerModel(0, 0)} is paid with your api key, so ADEA will refuse to prepare this turn. Pick a model paid with your subscription.`
  )

  const apiKeyOption = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((item) =>
    item.textContent?.includes('Your API key')
  )!
  press(apiKeyOption)
  await promisesSettled()
  flush()
  expect(octyDefaultPayer(WS)).toBe('byo_api')
  expect(trigger(mounted.root).textContent).toBe('Your API key')
  expect(mounted.root.querySelector('[data-payer-conflict]')).toBeNull()
  expect(mounted.root.textContent).not.toContain('will refuse to prepare')

  await pick(mounted.root, 'Your subscription')
  expect(octyDefaultPayer(WS)).toBe('external_subscription')
  expect(mounted.root.querySelector('[data-payer-conflict]')).not.toBeNull()
})

test('a saved payer the inventory no longer offers stays selected and labelled', async () => {
  setOctyDefaultPayer(WS, 'external_subscription')
  flush()
  const inventory = makeInventory({ funding: 'byo_api' })
  const mounted = await mountPayer(makeClient(inventory, makeDefaults()))
  expect(trigger(mounted.root).textContent).toBe('Your subscription')
  await openMenu(mounted.root)
  const options = menuOptions()
  expect(options).toHaveLength(3)
  expect(options[0]).toContain(payerLabel(undefined))
  expect(options[1]).toContain(payerLabel('byo_api'))
  expect(options[2]).toContain('Your subscription')
  expect(options[2]).toContain('Not ready on this computer')
})

test('an unchanged refresh reuses the projection, while changed inventory and defaults still update', async () => {
  setOctyDefaultPayer(WS, 'external_subscription')
  flush()
  const inventory = makeInventory()
  const defaults = makeDefaults(0, 0, 'high')
  const client = makeClient(inventory, defaults)
  const mounted = await mountPayer(client)
  const beforeText = mounted.root.textContent
  const beforeTrigger = trigger(mounted.root)
  const beforeConflict = mounted.root.querySelector('[data-payer-conflict]')
  expect(beforeConflict).not.toBeNull()

  const freshInventory = clone(inventory)
  const freshDefaults = clone(defaults)
  const counts = await countWork(async () => {
    mounted.queryClient.setQueryData(mounted.listKey, freshInventory)
    mounted.queryClient.setQueryData(mounted.defaultsKey, freshDefaults)
    flush()
    await promisesSettled()
  })
  expect(mounted.queryClient.getQueryState(mounted.listKey)?.data).toBe(freshInventory)
  // The fresh equal objects must not be revalidated into projected options again.
  expect(counts.regexTests).toBeLessThanOrEqual(5)
  expect(counts.calls.find ?? 0).toBeLessThanOrEqual(5)
  expect(counts.calls.filter ?? 0).toBeLessThanOrEqual(5)
  expect(counts.calls.some ?? 0).toBeLessThanOrEqual(5)
  expect(counts.calls.every ?? 0).toBeLessThanOrEqual(5)
  expect(mounted.root.textContent).toBe(beforeText)
  expect(trigger(mounted.root)).toBe(beforeTrigger)
  expect(mounted.root.querySelector('[data-payer-conflict]')).toBe(beforeConflict)

  // A different lead model (paid by subscription) clears the conflict.
  mounted.queryClient.setQueryData(mounted.defaultsKey, makeDefaults(1, 1))
  flush()
  await promisesSettled()
  expect(mounted.root.querySelector('[data-payer-conflict]')).toBeNull()
  expect(mounted.root.textContent).not.toContain('will refuse to prepare')

  // Restoring the lead model brings the conflict back; making it not ready clears it again.
  mounted.queryClient.setQueryData(mounted.defaultsKey, clone(defaults))
  flush()
  await promisesSettled()
  expect(mounted.root.querySelector('[data-payer-conflict]')).not.toBeNull()
  const notReady = clone(inventory)
  notReady.connections[0]!.models[0]!.readiness = {
    ready: false,
    reasonCode: 'MODEL_UNAVAILABLE',
    remedy: { action: 'choose_available_model', message: 'Not ready' },
  }
  mounted.queryClient.setQueryData(mounted.listKey, notReady)
  flush()
  await promisesSettled()
  expect(mounted.root.querySelector('[data-payer-conflict]')).toBeNull()
  mounted.queryClient.setQueryData(mounted.listKey, clone(inventory))
  flush()
  await promisesSettled()
  expect(mounted.root.querySelector('[data-payer-conflict]')).not.toBeNull()

  // Defaults that are no longer available are not used to name a conflict.
  mounted.queryClient.setQueryData(mounted.defaultsKey, {
    ...clone(defaults),
    availability: 'unavailable',
  })
  flush()
  await promisesSettled()
  expect(mounted.root.querySelector('[data-payer-conflict]')).toBeNull()
})

test('host choices keep every matching own-device entry first in input order, others sorted by name', () => {
  const ownA = { deviceId: 'own', name: 'Zed' }
  const ownB = { deviceId: 'own', name: 'Alpha' }
  const other = { deviceId: 'other', name: 'Beta' }
  expect(octyHostChoices([other, ownA, ownB], 'own')).toEqual([
    { value: 'own', label: 'This computer', detail: 'Zed' },
    { value: 'own', label: 'This computer', detail: 'Alpha' },
    { value: 'other', label: 'Beta' },
    { value: '\u0000add-machine', label: 'Add machine' },
    { value: 'off', label: 'Off', detail: 'Octy runs nowhere' },
  ])
  expect(defaultOctyHost([ownA], '')).toBe('own')
  expect(defaultOctyHost([other, ownA], 'missing')).toBeUndefined()
})
