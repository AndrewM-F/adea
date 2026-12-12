// Settings › Machines › Octy on This computer: Agent models load from this computer's Pi host while
// no machine is connected for the workspace over the relay (a signed-in desktop whose relay has not
// connected one yet), instead of "this workspace's machine isn't connected".
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentHqModelConnectionsClient } from '@adea-ai/api-client/model-connections'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { AgentHqApiClient } = await import('@adea-ai/api-client')
const { default: LeadModelPane } = await import('../../src/lead-model-pane')
const { WorkspaceMachineLink } = await import('../../src/workspace-machine-link')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  for (let index = 0; index < 10; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

const ref = `mconn_${'d'.repeat(32)}`
const thisComputer = {
  listModelConnections: async () => ({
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
        connectionRef: ref,
        revision: 1,
        provider: 'opencode-go',
        accountRef: 'opencode-go-key:fixture',
        authKind: 'api_key',
        fundingSource: 'byo_api',
        status: 'active',
        models: [
          {
            providerModel: 'deepseek-v4.1-flash',
            readiness: { ready: true, reasonCode: 'READY', remedy: null },
          },
        ],
      },
    ],
  }),
  getWorkspaceModelDefaults: async () => ({
    availability: 'available',
    canManage: true,
    defaults: { revision: 1, lead: { connectionRef: ref, providerModel: 'deepseek-v4.1-flash' } },
  }),
} as unknown as AgentHqModelConnectionsClient

function mount(models?: AgentHqModelConnectionsClient) {
  // Signed in, with no local agent port and no relay connection: Adea answers nothing here.
  const client = new AgentHqApiClient({
    baseUrl: 'https://adea.test/api',
    fetchImpl: async () => Response.json({ code: 'unavailable' }, { status: 503 }),
  })
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <WorkspaceMachineLink
          client={client}
          workspaceId="w-octy"
          {...(models ? { thisMachineModels: models } : {})}
        />
        <LeadModelPane client={client} workspaceId="w-octy" />
      </QueryClientProvider>
    ),
    root
  )
  return client
}

const leadRow = () =>
  [...document.querySelectorAll('[data-slot="model-default-row"]')].find(
    (element) => element.querySelector('span')?.textContent === 'Lead'
  )

test('Octy on This computer reads the models from this computer when no machine is connected', async () => {
  mount(thisComputer)
  await settle()
  expect(leadRow()?.textContent).toContain('deepseek-v4.1-flash')
  expect(leadRow()?.textContent).not.toContain('Unavailable')
})

test('without this computer’s models the rows stay unavailable', async () => {
  mount()
  await settle()
  expect(leadRow()?.textContent).toContain('Unavailable')
})

test('leaving the page stops reading this computer’s models', async () => {
  const client = mount(thisComputer)
  await settle()
  dispose?.()
  dispose = undefined
  await expect(client.listModelConnections('w-octy')).rejects.toThrow()
})

test('a page mounted again still reads this computer’s models after the old page is gone', async () => {
  // Settings re-keys the Octy page when its machine list reloads: the new page registers this
  // computer's models before the old one is cleaned up, and Refresh models must still find them.
  const { createSignal, Show } = await import('solid-js')
  const client = new AgentHqApiClient({
    baseUrl: 'https://adea.test/api',
    fetchImpl: async () => Response.json({ code: 'unavailable' }, { status: 503 }),
  })
  const [page, setPage] = createSignal({ suffix: '' })
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <Show when={page()} keyed>
          {(current) => (
            <WorkspaceMachineLink
              client={client}
              workspaceId={`w-octy${current.suffix}`}
              thisMachineModels={thisComputer}
            />
          )}
        </Show>
      </QueryClientProvider>
    ),
    root
  )
  await settle()
  setPage({ suffix: '' })
  await settle()
  await expect(client.listModelConnections('w-octy')).resolves.toMatchObject({
    availability: 'available',
  })
})
