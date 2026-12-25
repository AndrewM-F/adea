// New conversation keeps the model the person picked when the machine's models cannot be read again.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { modelConnectionsQueryKeys } = await import('@adea-ai/data/model-connections')
const { NewConversationSurface } = await import('../../src/new-conversation')
const { promisesSettled, until } = await import('./until')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const connectionRef = `mconn_${'a'.repeat(32)}`
const inventory = {
  availability: 'available',
  canManage: true,
  target: {
    location: 'local_device',
    harness: 'pi_durable',
    harnessVersion: '1.0.0',
    providerBinding: 'pi_durable_models',
  },
  connections: [
    {
      connectionRef,
      revision: 1,
      provider: 'anthropic',
      accountRef: `anthropic-key:${'0f'.repeat(16)}`,
      authKind: 'api_key',
      fundingSource: 'byo_api',
      status: 'active',
      models: ['model-default', 'model-picked'].map((providerModel) => ({
        providerModel,
        readiness: { ready: true, reasonCode: 'READY', remedy: null },
        thinkingLevels: ['low', 'medium', 'high'],
      })),
    },
  ],
}
const octy = {
  id: 'lead',
  isWorkspaceLead: true,
  lifecycleState: 'active',
  name: 'Octy',
  profile: { id: 'p', revision: 1, version: '1' },
  status: 'active',
} as unknown as AgentSummary

const pill = (name: string) =>
  document.querySelector<HTMLButtonElement>(`button[aria-label^="${name}: "]`)
const model = () => pill('Model')
const row = (text: string) =>
  [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"], [role="option"]')].find(
    (entry) => entry.textContent?.includes(text)
  )
const press = (item: HTMLElement) => {
  for (const type of ['pointerdown', 'pointerup'])
    item.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: 'mouse', button: 0 }))
  item.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }))
}

test('a picked model stays picked, and is sent, when the models cannot be read again', async () => {
  let fail = false
  const read = async (value: unknown) => {
    if (fail) throw new Error('unreachable')
    return value
  }
  const client = {
    hasLocalAgent: () => true,
    listModelConnections: () => read(inventory),
    getWorkspaceModelDefaults: () =>
      read({
        availability: 'available',
        canManage: true,
        defaults: { revision: 1, lead: { connectionRef, providerModel: 'model-default' } },
      }),
    listProviderKeys: async () => ({ canManage: false, connections: [] }),
    localAgentPort: () => undefined,
  }
  const started: { requestedChoices: { lead?: { providerModel: string } } }[] = []
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  dispose = render(() => {
    const [draft, setDraft] = createSignal('Hello')
    return (
      <QueryClientProvider client={queryClient}>
        <NewConversationSurface
          agents={[octy]}
          artifacts={[]}
          client={client as never}
          draft={draft()}
          onDraftChange={setDraft}
          onStart={async (start) => {
            started.push(start)
          }}
          projects={[]}
          workspaceId="w"
        />
      </QueryClientProvider>
    )
  }, document.body)
  await until(() => model() !== null && !model()!.disabled, 'the model pill')
  press(model()!)
  await until(() => row('Model Picked') !== undefined, 'the models')
  // By name, never the provider's id or the key's internal reference.
  const menu = row('Model Picked')!.parentElement!.textContent!
  expect(menu).toContain('Anthropic')
  expect(menu).not.toContain('anthropic')
  press(row('Model Picked')!)
  await until(() => model()!.textContent!.includes('Model Picked'), 'the pick')

  fail = true
  await queryClient.invalidateQueries({ queryKey: modelConnectionsQueryKeys.all('w') })
  await promisesSettled()
  expect(model()!.textContent).toContain('Model Picked')
  document
    .querySelector('form')!
    .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await until(() => started.length > 0, 'the conversation to start')
  expect(started[0]!.requestedChoices.lead?.providerModel).toBe('model-picked')
})
