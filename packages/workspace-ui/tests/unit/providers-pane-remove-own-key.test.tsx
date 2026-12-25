// A workspace with its own key for a provider also has this computer's key behind it. Removing the
// workspace's key copies the computer's key in, and Octy only runs again once that copy's models
// are set up: the removal disconnected the old key's.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { default: ProvidersPane } = await import('../../src/providers-pane')
const { until } = await import('./until')
type Client = import('@adea-ai/api-client').AgentHqApiClient
type Key = import('@adea-ai/api-client').ApiProviderKey

const own: Key = {
  credentialId: 'crd_01JAAAAAAAAAAAAAAAAAAAAAAA',
  provider: 'openai',
  connectorRef: 'connector:openai',
  status: 'active',
  revision: 1,
  createdAt: '2026-12-20T00:00:00.000Z',
}
const copy: Key = { ...own, credentialId: 'crd_01JBBBBBBBBBBBBBBBBBBBBBBB', source: 'machine' }
const connection = (ref: string, status: string) => ({
  connectionRef: ref,
  provider: 'openai',
  status,
  revision: 1,
  models: [],
})

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
  localStorage.clear()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const button = (name: string) =>
  [...document.querySelectorAll<HTMLElement>('button, [role="menuitem"]')].find(
    (item) => item.getAttribute('aria-label') === name || item.textContent?.trim() === name
  )
const press = async (name: string) => {
  await until(() => Boolean(button(name)), name)
  const item = button(name)!
  for (const type of ['pointerdown', 'pointerup'])
    item.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, pointerType: 'mouse' }))
  item.click()
}

test("removing the workspace's own key sets up models from this computer's key", async () => {
  let keys = [own]
  let connections = [connection('old', 'active')]
  let lead = { connectionRef: 'old', providerModel: 'gpt-5' }
  const registered: string[] = []
  const answers: Record<string, unknown> = {
    listProviderKeys: async () => ({ canManage: true, connections: keys }),
    listModelConnections: async () => ({
      availability: 'available',
      canManage: true,
      target: null,
      connections,
    }),
    getWorkspaceModelDefaults: async () => ({
      availability: 'available',
      canManage: true,
      defaults: { revision: 1, lead },
    }),
    revokeModelConnection: async () => {
      connections = [connection('old', 'revoked')]
      return {}
    },
    revokeProviderKey: async () => {
      keys = []
      return { connection: { ...own, status: 'revoked' } }
    },
    syncMachineProviderKeys: async () => {
      keys = [copy]
      return { inherited: [copy], changed: [copy] }
    },
    createModelConnection: async (_workspace: string, input: { credentialRef: string }) => {
      registered.push(input.credentialRef)
      connections = [...connections, connection('new', 'active')]
      return { connection: connection('new', 'active') }
    },
    setWorkspaceModelDefaults: async (_workspace: string, input: { lead: typeof lead }) => {
      lead = input.lead
      return {}
    },
  }
  const client = new Proxy(answers, {
    get: (target, key) => (typeof key === 'string' ? target[key] : undefined),
  }) as unknown as Client
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(
    () => (
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <ProvidersPane client={client} workspaceId="wsp_remove_own_key" />
      </QueryClientProvider>
    ),
    host
  )

  await press('OpenAI key actions')
  await press('Remove')
  await until(() => Boolean(document.querySelector('[role="alertdialog"]')), 'the question')
  ;[...document.querySelectorAll<HTMLElement>('[role="alertdialog"] button')]
    .find((item) => item.textContent?.trim() === 'Remove')!
    .click()

  await until(() => lead.connectionRef === 'new', "the lead on this computer's key", 1_000)
  expect(registered).toEqual([copy.credentialId])
  // The question and its key are gone: focus is on the same provider's row.
  await until(
    () => document.activeElement === button('OpenAI key actions'),
    'focus on the provider that was changed'
  )
})
