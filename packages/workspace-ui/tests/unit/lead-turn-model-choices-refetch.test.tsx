// The Agent view composer's model pills while the machine's models are read again (a reconnect, the
// machine coming back online, a stale read on mount). The read blanked the lead's models until it
// answered: the Reasoning pill unmounted with its open menu and the model pill turned disabled, so
// a pill clicked just before the read closed at once ("the dropdown menus immediately close").
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { modelConnectionsQueryKeys } = await import('@adea-ai/data/model-connections')
const { LeadTurnModelChoices } = await import('../../src/lead-turn-model-choices')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))
const settle = async () => {
  for (let index = 0; index < 8; index += 1) await tick()
}

const WORKSPACE = 'w-refetch'
const ref = (index: number) => `mconn_${String(index).repeat(32)}`

const inventory = () => ({
  availability: 'available',
  canManage: true,
  target: {
    location: 'local_device',
    harness: 'pi_durable',
    harnessVersion: '1.0.0',
    providerBinding: 'pi_durable_models',
  },
  connections: [0, 1].map((index) => ({
    connectionRef: ref(index),
    revision: 1,
    provider: index === 0 ? 'anthropic' : 'openai',
    accountRef: `account-${index}`,
    authKind: 'api_key',
    fundingSource: index === 0 ? 'byo_api' : 'external_subscription',
    status: 'active',
    models: [1, 2].map((model) => ({
      providerModel: `model-${index}-${model}`,
      readiness: { ready: true, reasonCode: 'READY', remedy: null },
      thinkingLevels: ['low', 'medium', 'high'],
    })),
  })),
})

function mount() {
  const waiting: (() => void)[] = []
  let reads = 0
  const client = {
    // The first read answers at once; every later one waits until the test lets it go.
    listModelConnections: async () => {
      reads += 1
      if (reads > 1) await new Promise<void>((done) => waiting.push(done))
      return inventory()
    },
    getWorkspaceModelDefaults: async () => ({
      availability: 'available',
      canManage: true,
      defaults: { revision: 1, lead: { connectionRef: ref(0), providerModel: 'model-0-1' } },
    }),
    listProviderKeys: async () => ({ canManage: true, connections: [] }),
    localAgentPort: () => undefined,
  }
  const queryClient = new QueryClient()
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(() => {
    const [choices, setChoices] = createSignal({})
    return (
      <QueryClientProvider client={queryClient}>
        <LeadTurnModelChoices
          client={client as never}
          workspaceId={WORKSPACE}
          choices={choices()}
          onChange={setChoices}
        />
      </QueryClientProvider>
    )
  }, root)
  return {
    root,
    reads: () => reads,
    refetch: () =>
      void queryClient.invalidateQueries({ queryKey: modelConnectionsQueryKeys.all(WORKSPACE) }),
    release: () => waiting.splice(0).forEach((done) => done()),
    waiting: () => waiting.length,
  }
}

const pill = (name: string) =>
  document.querySelector<HTMLButtonElement>(`button[aria-label^="${name}: "]`)

test('a read of the models again keeps every pill, its rows and its open menu', async () => {
  const harness = mount()
  await settle()
  const reasoning = pill('Reasoning')!
  expect(reasoning).not.toBeNull()
  reasoning.click()
  await settle()
  const menu = document.querySelector('[role="menu"]')!
  expect(menu).not.toBeNull()
  const row = menu.querySelector('[role="menuitemradio"]')!

  harness.refetch()
  await settle()
  expect(harness.waiting()).toBeGreaterThan(0)
  // The read is in flight: the same pill, menu and row are still there, and the model pill works.
  expect(pill('Reasoning')).toBe(reasoning)
  expect(reasoning.getAttribute('aria-expanded')).toBe('true')
  expect(menu.isConnected).toBe(true)
  expect(row.isConnected).toBe(true)
  expect(pill('Model')?.disabled).toBe(false)
  expect(pill('Model')?.getAttribute('aria-label')).toBe('Model: Default')

  harness.release()
  await settle()
  expect(pill('Reasoning')).toBe(reasoning)
  expect(menu.isConnected).toBe(true)
  expect(row.isConnected).toBe(true)
})

test('the payer menu keeps its rows through a read again', async () => {
  const harness = mount()
  await settle()
  pill('Who pays')!.click()
  await settle()
  const rows = [...document.querySelectorAll('[role="menuitemradio"]')]
  expect(rows.length).toBe(3)
  harness.refetch()
  await settle()
  harness.release()
  await settle()
  for (const row of rows) expect(row.isConnected).toBe(true)
})
