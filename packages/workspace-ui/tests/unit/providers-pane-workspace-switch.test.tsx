// Adding a key takes several steps (save it, register its models, choose the lead). Switching
// workspace in between must leave them all in the workspace the key was added to.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentHqApiClient, ApiProviderKey } from '@adea-ai/api-client'

GlobalRegistrator.register()

const { createSignal } = await import('solid-js')
const { render } = await import('@solidjs/web')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { default: ProvidersPane } = await import('../../src/providers-pane')
const { promisesSettled, until } = await import('./until')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  localStorage.clear()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const button = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (item) => item.getAttribute('aria-label') === name || item.textContent?.trim() === name
  )

test('a key still being added sets up models in the workspace it was added to', async () => {
  const saving = Promise.withResolvers<void>()
  let adding = false
  const registered: string[] = []
  const defaulted: string[] = []
  const key: ApiProviderKey = {
    credentialId: 'crd_01JAAAAAAAAAAAAAAAAAAAAAAA',
    provider: 'openai',
    connectorRef: 'connector:openai',
    status: 'active',
    revision: 1,
    createdAt: '2026-12-20T00:00:00.000Z',
  }
  const connection = {
    connectionRef: 'new',
    provider: 'openai',
    status: 'active',
    revision: 1,
    models: [],
  }
  const answers: Record<string, unknown> = {
    listProviderKeys: async () => ({ canManage: true, connections: [] }),
    listModelConnections: async () => ({
      availability: 'available',
      canManage: true,
      target: null,
      connections: [],
    }),
    getWorkspaceModelDefaults: async () => ({
      availability: 'available',
      canManage: true,
      defaults: { revision: 1, lead: { connectionRef: 'old', providerModel: 'gpt-5' } },
    }),
    syncMachineProviderKeys: async () => ({ inherited: [], changed: [] }),
    createProviderKey: async () => {
      adding = true
      await saving.promise
      return { connection: key }
    },
    createModelConnection: async (workspaceId: string) => {
      registered.push(workspaceId)
      return { connection }
    },
    setWorkspaceModelDefaults: async (workspaceId: string) => {
      defaulted.push(workspaceId)
      return {}
    },
  }
  const client = new Proxy(answers, {
    get: (target, name) => (typeof name === 'string' ? target[name] : undefined),
  }) as unknown as AgentHqApiClient
  const [workspaceId, setWorkspaceId] = createSignal('studio')
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(
    () => (
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <ProvidersPane client={client} workspaceId={workspaceId()} overrides />
      </QueryClientProvider>
    ),
    host
  )
  await until(() => Boolean(button('Add provider')), 'Add provider')
  button('Add provider')!.click()
  await until(() => Boolean(button('Add an API key')), 'Add an API key')
  button('Add an API key')!.click()
  await until(() => Boolean(document.querySelector('#provider-key')), 'the key field')
  const field = document.querySelector<HTMLInputElement>('#provider-key')!
  field.value = ['sk', 'test', 'aaaaaaaaaaaaaaaaaaaa'].join('-')
  field.dispatchEvent(new Event('input', { bubbles: true }))
  await promisesSettled()
  button('Connect')!.closest('form')!.requestSubmit()
  await until(() => adding, 'the save')

  setWorkspaceId('lab')
  await promisesSettled()
  await until(() => Boolean(button('Add provider')), 'the second workspace')
  saving.resolve()
  await until(() => registered.length > 0, 'the model setup')
  expect(registered).toEqual(['studio'])
  expect(defaulted.filter((id) => id !== 'studio')).toEqual([])
})
