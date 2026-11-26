// Settings › Agent models: Threads follow the lead, and a saved model whose provider was removed
// says it needs setup.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type {
  ApiModelConnection,
  ApiModelDefaultsSetInput,
  ApiWorkspaceModelDefaults,
} from '@adea-ai/api-client/model-connections'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { default: LeadModelPane } = await import('../../src/lead-model-pane')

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
  for (let index = 0; index < 5; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

const ref = `mconn_${'c'.repeat(32)}`
const ready = { ready: true, reasonCode: 'READY', remedy: null }
const connection = (status: ApiModelConnection['status']): ApiModelConnection => ({
  connectionRef: ref,
  revision: 1,
  provider: 'opencode-go',
  accountRef: 'opencode-go-key:fixture',
  authKind: 'api_key',
  fundingSource: 'byo_api',
  status,
  models: ['deepseek-v4.1-flash', 'mimo-v2.6-flash'].map((providerModel) => ({
    providerModel,
    readiness:
      status === 'revoked'
        ? { ready: false, reasonCode: 'CONNECTION_REVOKED', remedy: null }
        : ready,
  })) as never,
})
const pick = (providerModel: string) => ({ connectionRef: ref, providerModel })

function mount(
  initial: ApiWorkspaceModelDefaults,
  status: ApiModelConnection['status'],
  workspaceId = 'w-agent-models'
) {
  let defaults = initial
  const saves: ApiModelDefaultsSetInput[] = []
  const client = {
    listModelConnections: async () => ({
      availability: 'available',
      canManage: true,
      target: {
        location: 'local_device',
        harness: 'pi_durable',
        harnessVersion: '1.0.0',
        providerBinding: 'pi_durable_models',
      },
      connections: [connection(status)],
    }),
    getWorkspaceModelDefaults: async () => ({
      availability: 'available',
      canManage: true,
      defaults,
    }),
    setWorkspaceModelDefaults: async (_workspaceId: string, input: ApiModelDefaultsSetInput) => {
      saves.push(input)
      const { expectedRevision, idempotencyKey: _key, ...choices } = input
      defaults = { revision: expectedRevision + 1, ...choices }
      return { defaults }
    },
    listProviderKeys: async () => ({ canManage: true, connections: [] }),
    localAgentPort: () => undefined,
    getWorkspaceLead: async () => {
      throw new Error('not under test')
    },
    ensureWorkspaceLead: async () => {
      throw new Error('not under test')
    },
  }
  const queryClient = new QueryClient()
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <QueryClientProvider client={queryClient}>
        <LeadModelPane client={client as never} workspaceId={workspaceId} />
      </QueryClientProvider>
    ),
    root
  )
  return { saves }
}

const row = (label: string) =>
  [...document.querySelectorAll('[data-slot="model-default-row"]')].find(
    (element) => element.querySelector('span')?.textContent === label
  )!

test('Threads read as following the lead while they use the lead’s model', async () => {
  mount(
    { revision: 1, lead: pick('deepseek-v4.1-flash'), child: pick('deepseek-v4.1-flash') },
    'active'
  )
  await settle()
  const threads = row('Threads')
  expect(threads.textContent).toContain('Same as lead')
  expect(threads.textContent).toContain('deepseek-v4.1-flash')
  expect(row('Lead').textContent).not.toContain('Same as lead')
  expect(document.querySelector('[data-slot="model-setup-required"]')).toBeNull()
})

test('an explicitly different Threads model is shown as itself', async () => {
  mount(
    { revision: 2, lead: pick('deepseek-v4.1-flash'), child: pick('mimo-v2.6-flash') },
    'active'
  )
  await settle()
  const threads = row('Threads')
  expect(threads.textContent).not.toContain('Same as lead')
  expect(threads.textContent).toContain('mimo-v2.6-flash')
})

test('a lead whose provider was removed keeps its model and says setup is required', async () => {
  mount(
    { revision: 3, lead: pick('mimo-v2.6-flash'), child: pick('deepseek-v4.1-flash') },
    'revoked'
  )
  await settle()
  const lead = row('Lead')
  expect(lead.textContent).toContain('mimo-v2.6-flash')
  expect(lead.textContent).toContain('Setup required')
  expect(lead.querySelector('[data-slot="model-setup-required"]')).not.toBeNull()
  // Direct sessions have no saved model: nothing to set up.
  expect(row('Direct sessions').textContent).not.toContain('Setup required')
})

test('a Threads model pinned on this device stays pinned when the lead uses the same model', async () => {
  // A fresh read: the pin comes from storage, the defaults from the machine.
  globalThis.localStorage.setItem(
    'adea.threads-model-pin.w-pinned-threads',
    JSON.stringify(pick('mimo-v2.6-flash'))
  )
  mount(
    { revision: 3, lead: pick('mimo-v2.6-flash'), child: pick('mimo-v2.6-flash') },
    'active',
    'w-pinned-threads'
  )
  await settle()
  const threads = row('Threads')
  expect(threads.textContent).not.toContain('Same as lead')
  expect(threads.textContent).toContain('mimo-v2.6-flash')
})

test('a model names the harness it runs on beside its provider, so OpenCode Go reads as Pi’s', async () => {
  mount({ revision: 5, lead: pick('mimo-v2.6-flash') }, 'active')
  await settle()
  expect(row('Lead').textContent).toContain('OpenCode Go · Pi')
})
