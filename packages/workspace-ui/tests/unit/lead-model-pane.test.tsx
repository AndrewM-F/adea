// Settings › Agent models: Subtasks follow the lead, and a saved model whose provider was removed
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
const { Toaster, toast } = await import('@adea-ai/ui/components/ui/toast')
const { default: LeadModelPane } = await import('../../src/lead-model-pane')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  toast.clear()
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
      if (input.expectedRevision !== defaults.revision) throw new Error('revision moved')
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
        <Toaster />
      </QueryClientProvider>
    ),
    root
  )
  return {
    saves,
    /** Another window saved these defaults; this pane has not read them. */
    movedElsewhere: (next: ApiWorkspaceModelDefaults) => {
      defaults = next
    },
  }
}

const choose = async (label: string, model: string) => {
  const trigger = row(label).querySelector<HTMLButtonElement>('button')!
  trigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse' }))
  trigger.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse' }))
  trigger.click()
  await settle()
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((element) =>
    element.textContent?.includes(model)
  )!
  option.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse' }))
  option.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse' }))
  option.click()
}

const row = (label: string) =>
  [...document.querySelectorAll('[data-slot="model-default-row"]')].find(
    (element) => element.querySelector('span')?.textContent === label
  )!

test('Subtasks read as following the lead while they use the lead’s model', async () => {
  mount(
    { revision: 1, lead: pick('deepseek-v4.1-flash'), child: pick('deepseek-v4.1-flash') },
    'active'
  )
  await settle()
  const threads = row('Tasks')
  expect(threads.textContent).toContain('Same as lead')
  expect(threads.textContent).toContain('Deepseek V4.1 Flash')
  expect(row('Lead').textContent).not.toContain('Same as lead')
  expect(document.querySelector('[data-slot="model-setup-required"]')).toBeNull()
})

test('Refresh models has focus again once the models are read', async () => {
  mount(
    { revision: 1, lead: pick('deepseek-v4.1-flash'), child: pick('deepseek-v4.1-flash') },
    'active'
  )
  await settle()
  const refresh = document.querySelector<HTMLButtonElement>('[aria-label="Refresh models"]')!
  refresh.focus()
  refresh.click()
  // It is disabled while it reads. A browser takes focus off it then; happy-dom does not.
  refresh.blur()
  await settle()
  await new Promise((resolve) => requestAnimationFrame(resolve))
  expect(document.activeElement).toBe(refresh)
})

test('an explicitly different Subtasks model is shown as itself', async () => {
  mount(
    { revision: 2, lead: pick('deepseek-v4.1-flash'), child: pick('mimo-v2.6-flash') },
    'active'
  )
  await settle()
  const threads = row('Tasks')
  expect(threads.textContent).not.toContain('Same as lead')
  expect(threads.textContent).toContain('Mimo V2.6 Flash')
})

test('a lead whose provider was removed keeps its model and says setup is required', async () => {
  mount(
    { revision: 3, lead: pick('mimo-v2.6-flash'), child: pick('deepseek-v4.1-flash') },
    'revoked'
  )
  await settle()
  const lead = row('Lead')
  expect(lead.textContent).toContain('Mimo V2.6 Flash')
  expect(lead.textContent).toContain('Setup required')
  expect(lead.querySelector('[data-slot="model-setup-required"]')).not.toBeNull()
  // Direct sessions have no saved model: nothing to set up.
  expect(row('Direct sessions').textContent).not.toContain('Setup required')
})

test('a Subtasks model pinned on this device stays pinned when the lead uses the same model', async () => {
  // A fresh read: the pin comes from storage, the defaults from the machine.
  globalThis.localStorage.setItem(
    'adea.subtasks-model-pin.w-pinned-threads',
    JSON.stringify(pick('mimo-v2.6-flash'))
  )
  mount(
    { revision: 3, lead: pick('mimo-v2.6-flash'), child: pick('mimo-v2.6-flash') },
    'active',
    'w-pinned-threads'
  )
  await settle()
  const threads = row('Tasks')
  expect(threads.textContent).not.toContain('Same as lead')
  expect(threads.textContent).toContain('Mimo V2.6 Flash')
})

test('a model names the harness it runs on beside its provider, so OpenCode Go reads as Pi’s', async () => {
  mount({ revision: 5, lead: pick('mimo-v2.6-flash') }, 'active')
  await settle()
  expect(row('Lead').textContent).toContain('OpenCode Go · Pi')
})

test('Retry works after another window saved the models first', async () => {
  const { saves, movedElsewhere } = mount(
    { revision: 1, lead: pick('deepseek-v4.1-flash') },
    'active',
    'w-agent-models-conflict'
  )
  await settle()
  movedElsewhere({
    revision: 4,
    lead: pick('deepseek-v4.1-flash'),
    direct: pick('mimo-v2.6-flash'),
  })
  await choose('Lead', 'Mimo V2.6 Flash')
  await settle()
  expect(document.body.textContent).toContain('Couldn’t save. Try again.')
  ;[...document.querySelectorAll('button')]
    .find((button) => button.textContent?.trim() === 'Retry')!
    .click()
  await settle()
  // The other window's choice is kept; only the lead changes.
  expect(saves.at(-1)).toMatchObject({
    expectedRevision: 4,
    lead: pick('mimo-v2.6-flash'),
    direct: pick('mimo-v2.6-flash'),
  })
})
