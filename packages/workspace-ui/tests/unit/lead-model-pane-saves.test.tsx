// Settings › Octy models: a save that another window got ahead of, the way to a found key, and Octy
// switched off here.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type {
  ApiModelConnection,
  ApiModelDefaultsSetInput,
  ApiWorkspaceModelDefaults,
} from '@adea-ai/api-client/model-connections'

GlobalRegistrator.register()

const { recordedTitles, clearRecordedToasts } = await import('./toast-recorder')
const { render } = await import('@solidjs/web')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { default: LeadModelPane } = await import('../../src/lead-model-pane')
const { until } = await import('./until')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  clearRecordedToasts()
  location.hash = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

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

function mount(
  initial: ApiWorkspaceModelDefaults,
  status: ApiModelConnection['status'],
  workspaceId = 'w-agent-models',
  overrides: Record<string, unknown> = {}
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
      if (input.expectedRevision !== defaults.revision) throw new Error('model_defaults_conflict')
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
    ...overrides,
  }
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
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
  return {
    saves,
    /** Another window saves, unseen here. */
    savedElsewhere: (next: ApiWorkspaceModelDefaults) => {
      defaults = next
    },
  }
}

const row = (label: string) =>
  [...document.querySelectorAll('[data-slot="model-default-row"]')].find(
    (element) => element.querySelector('span')?.textContent === label
  )!

const press = (element: Element) => {
  for (const type of ['pointerdown', 'pointerup'])
    element.dispatchEvent(
      new PointerEvent(type, { bubbles: true, pointerType: 'mouse', button: 0 })
    )
  ;(element as HTMLElement).click()
}
const choose = async (label: string, model: string) => {
  press(row(label).querySelector('button[aria-haspopup="listbox"]')!)
  const option = () =>
    [...document.querySelectorAll('[role="option"]')].find((item) =>
      item.textContent?.startsWith(model)
    )
  await until(() => Boolean(option()), `the ${model} option`)
  press(option()!)
}

test('a model that did not save is not left showing as the choice, and picking it again saves', async () => {
  const pane = mount({ revision: 1 }, 'active', 'w-conflict')
  await until(() => row('Lead')?.textContent === 'LeadChoose a model', 'the rows')
  pane.savedElsewhere({ revision: 4 })
  clearRecordedToasts()

  await choose('Direct sessions', 'Mimo V2.6 Flash')
  await until(() => recordedTitles().length === 1, 'the toast')
  expect(recordedTitles()).toEqual(['Couldn’t save. Try again.'])
  await until(
    () => row('Direct sessions').textContent === 'Direct sessionsChoose a model',
    'the row'
  )

  await choose('Direct sessions', 'Mimo V2.6 Flash')
  await until(() => recordedTitles().length === 2, 'the second toast')
  expect(recordedTitles()[1]).toBe('Saved. Direct sessions now use Mimo V2.6 Flash.')
  expect(pane.saves.map((save) => save.expectedRevision)).toEqual([1, 4])
  // The outcome is a toast, never a bar that pushes the rows down.
  expect(document.querySelector('[data-tone]')?.textContent ?? '').not.toContain('save')
})

const savedKey = (source?: 'machine') => ({
  listModelConnections: async () => ({
    availability: 'available',
    canManage: true,
    target: null,
    connections: [],
  }),
  listProviderKeys: async () => ({
    canManage: true,
    connections: [
      {
        credentialId: 'crd_1',
        provider: 'anthropic',
        connectorRef: 'connector:anthropic',
        status: 'active',
        revision: 1,
        createdAt: '2026-12-01T00:00:00.000Z',
        ...(source ? { source } : {}),
      },
    ],
  }),
})
const button = (label: string) =>
  [...document.querySelectorAll('button')].find((item) => item.textContent === label)

test('Review on a found key opens the page that sets it up', async () => {
  mount({ revision: 1 }, 'active', 'w-review', savedKey('machine'))
  await until(() => Boolean(button('Review')), 'Review')
  button('Review')!.click()
  expect(location.hash).toBe('#settings/machine-providers')
  dispose!()
  // A key only this workspace uses is listed under its Overrides.
  mount({ revision: 1 }, 'active', 'w-review-own', savedKey())
  await until(() => Boolean(button('Review')), 'Review')
  button('Review')!.click()
  expect(location.hash).toBe('#settings/workspace-overrides')
})

const off = () =>
  Promise.reject(
    Object.assign(new Error('off'), { code: 'pi_device_unavailable', reason: 'disabled' })
  )

test('with Octy off here, its switch above is the fix: no button leads to another page', async () => {
  mount({ revision: 1 }, 'active', 'w-off', {
    listModelConnections: off,
    getWorkspaceModelDefaults: off,
    listProviderKeys: off,
    // The lead itself has not answered; its own notice would come first.
    getWorkspaceLead: () => new Promise(() => undefined),
  })
  await until(() => document.body.textContent!.includes('Octy is off on this computer.'), 'why')
  expect(button('Open Providers')).toBeUndefined()
  expect(button('Open Octy')).toBeUndefined()
})
