// Settings › Providers on a computer whose Pi host is not serving (adea Dev on Linux, Dec 20):
// the Add provider dialog's rows ran off its right edge, a failed model setup said no reason, and
// Set up models left a key's row after a reload. happy-dom has no layout, so the dialog checks
// read the classes that keep each row inside it (headless Chromium measured the widths).
import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { recordedToasts, clearRecordedToasts } = await import('./toast-recorder')

const { ApiClientError } = await import('@adea-ai/api-client')
const { render } = await import('@solidjs/web')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { default: ProvidersPane } = await import('../../src/providers-pane')
const { markProviderSetupPending, providerSetupPending } =
  await import('../../src/provider-setup-pending')
const { ModelSetupError, refusalReason, setUpProviderModels } =
  await import('../../src/provider-model-setup')
const { piHostUnansweredText } = await import('../../src/pi-host-status')
const { promisesSettled, until } = await import('./until')
const { onSystem } = await import('./on-system')
type Client = import('@adea-ai/api-client').AgentHqApiClient
type Key = import('@adea-ai/api-client').ApiProviderKey

const WORKSPACE = 'wsp_providers_setup'
const KEY: Key = {
  credentialId: 'crd_opencode_go',
  provider: 'opencode-go',
  connectorRef: 'connector:opencode-go',
  status: 'active',
  revision: 1,
  createdAt: '2026-12-20T00:00:00.000Z',
}

/** What the desktop answers a model call while this computer's Pi host is not serving. */
const hostDown = () => new ApiClientError('local_agent_unavailable', 503, 'local_agent_unavailable')

/** A client whose keys read answers and whose every model call meets a Pi host that is down. */
function downClient(keys: readonly Key[]) {
  const answers: Record<string, unknown> = {
    listProviderKeys: () => Promise.resolve({ canManage: true, connections: keys }),
    listModelConnections: () => Promise.reject(hostDown()),
    getWorkspaceModelDefaults: () => Promise.reject(hostDown()),
  }
  return new Proxy(answers, {
    get: (target, key) => {
      // Not a thenable or an iterable: only named calls answer, and the rest refuse.
      if (typeof key !== 'string' || key === 'then') return undefined
      if (key in target) return target[key]
      return () => Promise.reject(new Error(`not answered: ${key}`))
    },
  }) as unknown as Client
}

const disposers: (() => void)[] = []
function mount(
  client: Client,
  besideRoam = false,
  connections?: Parameters<typeof ProvidersPane>[0]['connections']
) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const host = document.createElement('div')
  document.body.append(host)
  disposers.push(
    render(
      () => (
        <QueryClientProvider client={queryClient}>
          <ProvidersPane
            client={client}
            workspaceId={WORKSPACE}
            besideRoam={besideRoam}
            {...(connections ? { connections } : {})}
          />
        </QueryClientProvider>
      ),
      host
    )
  )
  return host
}

const buttonNamed = (name: string) =>
  [...document.querySelectorAll('button')].find(
    (button) => button.getAttribute('aria-label') === name || button.textContent?.trim() === name
  )

beforeEach(() => localStorage.clear())
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
  clearRecordedToasts()
  localStorage.clear()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

test('beside Pi Roam’s own providers an empty list says which chats it is about', async () => {
  const host = mount(downClient([]), true)
  await until(() => host.textContent?.includes('No provider yet') === true, 'the empty list')
  expect(host.textContent).toContain('chats that don’t use Pi Roam')
  expect(host.textContent).not.toContain('to give your agents a model')
})

test('the Add provider rows stay inside the dialog: one column, text truncates, actions never shrink', async () => {
  mount(downClient([]))
  await until(() => Boolean(buttonNamed('Add provider')), 'the Add provider button')
  buttonNamed('Add provider')!.click()
  await until(() => Boolean(buttonNamed('Add an API key')), 'the dialog')

  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
  // The dialog is a grid: without a minmax(0, 1fr) column its track grows to the rows' text.
  expect(dialog.classList.contains('grid')).toBe(true)
  expect(dialog.classList.contains('grid-cols-1')).toBe(true)

  const rows = [...dialog.querySelectorAll<HTMLElement>('[data-slot="item"]')]
  expect(rows).toHaveLength(2)
  for (const row of rows) {
    const body = row.querySelector<HTMLElement>('[data-slot="item-body"]')!
    expect(body.classList.contains('min-w-0')).toBe(true)
    expect(body.classList.contains('flex-1')).toBe(true)
    // The action keeps its size and its one line.
    const trailing = row.querySelector<HTMLElement>('[data-slot="item-trailing"]')!
    expect(trailing.classList.contains('shrink-0')).toBe(true)
    expect(trailing.querySelector('button')!.className).toContain('whitespace-nowrap')
    // The title keeps one line and gives way only after the text has.
    const title = row.querySelector<HTMLElement>('[data-slot="item-title"]')!
    expect(title.classList.contains('truncate')).toBe(true)
    const [name, text] = [...title.querySelectorAll<HTMLElement>(':scope > span > span')]
    expect([...name!.classList]).toEqual(['max-w-full', 'shrink-0', 'truncate'])
    expect(text!.classList.contains('min-w-0')).toBe(true)
    expect(text!.classList.contains('truncate')).toBe(true)
  }
  expect(rows.map((row) => row.querySelector('[data-slot="item-title"]')!.textContent)).toEqual([
    'Sign inFor Claude Code and Codex sessions',
    'API keyRuns Octy. OpenAI, Anthropic, Gemini, OpenRouter and more',
  ])
})

test('the provider picker has one arrow', async () => {
  mount(downClient([]))
  await until(() => Boolean(buttonNamed('Add provider')), 'the Add provider button')
  buttonNamed('Add provider')!.click()
  await until(() => Boolean(buttonNamed('Add an API key')), 'the dialog')
  buttonNamed('Add an API key')!.click()
  await until(() => Boolean(buttonNamed('Show providers')), 'the picker')
  expect(buttonNamed('Show providers')!.querySelectorAll('svg')).toHaveLength(1)
})

const harness = (harnessId: string, displayName: string) => ({
  harnessId,
  displayName,
  auth: 'required',
})
const signIns = () =>
  [...document.querySelectorAll<HTMLButtonElement>('[aria-label^="Sign in to "]')].filter(
    (button) => button.closest('li')
  )

test('a sign-in abandoned in the browser can be started again, and only the last one counts', async () => {
  const waiting: ((error: Error) => void)[] = []
  const connections = {
    load: async () => ({
      connections: {
        availableHarnesses: [harness('claude-code', 'Claude Code'), harness('codex', 'Codex')],
      },
    }),
    signIn: () => new Promise((_resolve, reject) => waiting.push(reject)),
  } as unknown as Parameters<typeof ProvidersPane>[0]['connections']
  mount(downClient([]), false, connections)
  await until(() => Boolean(buttonNamed('Add provider')), 'the Add provider button')
  buttonNamed('Add provider')!.click()
  await until(() => Boolean(buttonNamed('Sign in')), 'the dialog')
  buttonNamed('Sign in')!.click()
  await until(() => signIns().length === 2, 'both sign-ins')
  signIns()[0]!.click()
  await until(() => waiting.length === 1, 'the first sign-in')
  signIns()[1]!.click()
  await until(() => waiting.length === 2, 'the second sign-in')
  waiting[0]!(new Error('another sign-in was started'))
  await promisesSettled()
  expect(recordedToasts).toEqual([])
  expect(signIns()[1]!.querySelector('[data-slot="spinner"]')).not.toBeNull()
})

test('a harness installed while the page is open can be signed in to', async () => {
  let installed: unknown[] = []
  const connections = {
    load: async () => ({ connections: { availableHarnesses: installed } }),
  } as unknown as Parameters<typeof ProvidersPane>[0]['connections']
  mount(downClient([]), false, connections)
  await until(() => Boolean(buttonNamed('Add provider')), 'the Add provider button')
  await promisesSettled()
  installed = [harness('claude-code', 'Claude Code')]
  buttonNamed('Add provider')!.click()
  await until(() => Boolean(buttonNamed('Sign in')), 'the dialog')
  buttonNamed('Sign in')!.click()
  await until(() => signIns().length === 1, 'the Claude Code sign-in')
})

test('with the Pi host down, a failed setup says so, and Set up models survives a reload', async () => {
  // The key's setup failed earlier (the app was reloaded since); the model list cannot be read.
  markProviderSetupPending(WORKSPACE, KEY.credentialId, true)
  mount(downClient([KEY]))
  await until(() => Boolean(document.querySelector('[data-provider-setup]')), 'Set up models')
  expect(document.body.textContent).toContain('Models not set up')

  document.querySelector<HTMLButtonElement>('[data-provider-setup]')!.click()
  await until(() => recordedToasts.length > 0, 'the toast')
  const said = recordedToasts.map((toast) => `${toast.title} ${toast.description ?? ''}`).join(' ')
  expect(said).toContain(
    "The OpenCode Go key is saved, but this computer's models can't be set up right now. Pi host isn't running."
  )
  expect(said).toContain('Use Set up models on its row to try again.')
  expect(said).not.toContain('could not be set up')
  // Still offered: the setup did not finish.
  expect(providerSetupPending(WORKSPACE, KEY.credentialId)).toBe(true)
  expect(document.querySelector('[data-provider-setup]')).not.toBeNull()
  expect(document.querySelector('[role="alert"]')).toBeNull()
})

test('a key whose setup never failed here is not marked while the model list cannot be read', async () => {
  mount(downClient([KEY]))
  await until(() => document.body.textContent?.includes('OpenCode Go') === true, 'the key row')
  await promisesSettled()
  expect(document.querySelector('[data-provider-setup]')).toBeNull()
})

test('a Pi host that did not answer is READINESS_UNAVAILABLE, named in words', async () => {
  expect(refusalReason(hostDown())).toBe('READINESS_UNAVAILABLE')
  // The desktop bridge passes the refusal as the message.
  expect(piHostUnansweredText(new Error('local_agent_unavailable'))).toBe("Pi host isn't running.")
  onSystem('MacIntel', () =>
    expect(
      piHostUnansweredText(
        new ApiClientError(
          'unavailable',
          503,
          'pi_device_unavailable',
          'credential_store_unavailable'
        )
      )
    ).toBe("Pi host can't open the Keychain. Unlock it, then start the host.")
  )
  expect(piHostUnansweredText(new Error('model inventory unavailable'))).toBeUndefined()

  const failed = await setUpProviderModels(
    {
      inventory: () => Promise.reject(hostDown()),
      defaults: () => Promise.reject(hostDown()),
      register: () => Promise.reject(new Error('not reached')),
      revoke: () => Promise.reject(new Error('not reached')),
      saveDefaults: () => Promise.reject(new Error('not reached')),
      requestId: () => 'req',
    },
    KEY
  ).catch((error: unknown) => error)
  expect(failed).toBeInstanceOf(ModelSetupError)
  expect(failed).toMatchObject({
    stage: 'inventory',
    reason: 'READINESS_UNAVAILABLE',
    hostDown: "Pi host isn't running.",
  })
})

test('pending setups are kept per workspace in this device storage and cleared when done', () => {
  markProviderSetupPending(WORKSPACE, 'crd_a', true)
  markProviderSetupPending(WORKSPACE, 'crd_b', true)
  expect(JSON.parse(localStorage.getItem(`adea.provider-setup-pending.${WORKSPACE}`)!)).toEqual([
    'crd_a',
    'crd_b',
  ])
  expect(providerSetupPending('wsp_other', 'crd_a')).toBe(false)
  markProviderSetupPending(WORKSPACE, 'crd_a', false)
  markProviderSetupPending(WORKSPACE, 'crd_b', false)
  expect(localStorage.getItem(`adea.provider-setup-pending.${WORKSPACE}`)).toBeNull()
  expect(providerSetupPending(WORKSPACE, 'crd_a')).toBe(false)
})
