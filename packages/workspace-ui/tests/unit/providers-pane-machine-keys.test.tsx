// Settings › Machines › Providers against a computer that keeps real state: its own keys, the
// workspace's copies of them, the model connections made from a copy and the saved lead.
import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { recordedTitles, clearRecordedToasts } = await import('./toast-recorder')

const { ApiClientError } = await import('@adea-ai/api-client')
const { render } = await import('@solidjs/web')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { default: ProvidersPane } = await import('../../src/providers-pane')
const { pickedProviderKey } = await import('../../src/provider-key-choice')
const { otherWindowSaved } = await import('../../src/other-window-storage')
const { promisesSettled, until } = await import('./until')
type Client = import('@adea-ai/api-client').AgentHqApiClient
type Key = import('@adea-ai/api-client').ApiProviderKey
type Connections = import('../../src/platform').WorkspaceConnectionsService

/** A credential id: the real grammar, so a pick is remembered. */
const id = (letter: string) => `crd_01J${letter.repeat(23)}`
const key = (letter: string, provider: string, name?: string): Key => ({
  credentialId: id(letter),
  provider,
  connectorRef: `connector:${provider}${name ? `:${name}` : ''}`,
  status: 'active',
  revision: 1,
  createdAt: `2026-12-${10 + letter.charCodeAt(0) - 65}T00:00:00.000Z`,
})

/** What the desktop answers a call that needs a Pi host still on its way up. */
const starting = () =>
  new ApiClientError('unavailable', 503, 'pi_device_unavailable', 'host_starting')

function computer(options: { keys?: Key[]; own?: string[]; hostUp?: boolean } = {}) {
  const state = {
    keys: options.keys ?? [],
    /** Providers the workspace has a key of its own for. */
    own: options.own ?? [],
    hostUp: options.hostUp ?? true,
    copies: [] as Key[],
    declined: [] as string[],
    connections: [] as { ref: string; provider: string; from: string; status: string }[],
    lead: undefined as { connectionRef: string; providerModel: string } | undefined,
    secrets: [] as string[],
    /** Held while set: a create answers only once it resolves. */
    gate: undefined as Promise<void> | undefined,
  }
  let made = 0
  const served = () => {
    if (!state.hostUp) throw starting()
  }
  const answers: Record<string, unknown> = {
    listProviderKeys: async (_workspace: string, scope?: string) => {
      // This computer's own keys need no Pi host; the workspace's do.
      if (scope !== 'machine') served()
      return { canManage: true, connections: scope === 'machine' ? state.keys : state.copies }
    },
    createProviderKey: async (
      _workspace: string,
      input: { provider: string; name?: string; secret: string }
    ) => {
      await state.gate
      state.secrets.push(input.secret)
      made += 1
      const connection = key(String.fromCharCode(74 + made), input.provider, input.name)
      if (state.keys.some((entry) => entry.connectorRef === connection.connectorRef))
        throw new ApiClientError('conflict', 409, 'CONNECTOR_REF_IN_USE')
      state.keys = [...state.keys, connection]
      return { connection }
    },
    rotateProviderKey: async (
      _workspace: string,
      credentialId: string,
      input: { expectedRevision: number; secret: string }
    ) => {
      const current = state.keys.find((entry) => entry.credentialId === credentialId)
      if (current?.revision !== input.expectedRevision)
        throw new ApiClientError('conflict', 409, 'REVISION_CONFLICT')
      state.secrets.push(input.secret)
      state.keys = state.keys.map((entry) =>
        entry.credentialId === credentialId ? { ...entry, revision: entry.revision + 1 } : entry
      )
      return { connection: state.keys.find((entry) => entry.credentialId === credentialId) }
    },
    revokeProviderKey: async (_workspace: string, credentialId: string) => {
      const gone = [...state.keys, ...state.copies].find(
        (entry) => entry.credentialId === credentialId
      )!
      state.keys = state.keys.filter((entry) => entry !== gone)
      // As on the desktop: a copy the workspace removed is not made again.
      if (state.copies.includes(gone)) state.declined.push(gone.connectorRef)
      state.copies = state.copies.filter((entry) => entry !== gone)
      return { connection: { ...gone, status: 'revoked' } }
    },
    syncMachineProviderKeys: async () => {
      served()
      const before = state.copies
      state.copies = state.keys
        .filter(
          (entry) =>
            !state.own.includes(entry.provider) && !state.declined.includes(entry.connectorRef)
        )
        .map((entry) => ({
          ...entry,
          credentialId: entry.credentialId.replace('01J', '01K'),
          source: 'machine' as const,
        }))
      return {
        inherited: state.copies,
        changed: state.copies.filter(
          (copy) =>
            !before.some(
              (old) => old.credentialId === copy.credentialId && old.revision === copy.revision
            )
        ),
      }
    },
    listModelConnections: async () => {
      served()
      return {
        availability: 'available',
        canManage: true,
        target: null,
        connections: state.connections.map(({ ref, provider, status }) => ({
          connectionRef: ref,
          provider,
          status,
          revision: 1,
          models: [
            { providerModel: `${provider}-model`, readiness: { ready: true, reasonCode: 'READY' } },
          ],
        })),
      }
    },
    getWorkspaceModelDefaults: async () => {
      served()
      return {
        availability: 'available',
        canManage: true,
        defaults: state.lead ? { revision: 1, lead: state.lead } : null,
      }
    },
    createModelConnection: async (_workspace: string, input: { credentialRef: string }) => {
      served()
      const from = state.copies.find((copy) => copy.credentialId === input.credentialRef)!
      const ref = `made-from-${from.connectorRef}`
      state.connections = [
        ...state.connections.filter((entry) => entry.ref !== ref),
        { ref, provider: from.provider, from: from.credentialId, status: 'active' },
      ]
      return { connection: { connectionRef: ref, provider: from.provider, status: 'active' } }
    },
    revokeModelConnection: async (_workspace: string, input: { connectionRef: string }) => {
      served()
      state.connections = state.connections.map((entry) =>
        entry.ref === input.connectionRef ? { ...entry, status: 'revoked' } : entry
      )
      return {}
    },
    setWorkspaceModelDefaults: async (_workspace: string, input: { lead: typeof state.lead }) => {
      served()
      state.lead = input.lead
      return {}
    },
  }
  const client = new Proxy(answers, {
    get: (target, name) => (typeof name === 'string' ? target[name] : undefined),
  }) as unknown as Client
  const active = () =>
    state.connections.filter((entry) => entry.status === 'active').map((entry) => entry.ref)
  return { state, client, active }
}

const disposers: (() => void)[] = []
let workspaces = 0
function mount(
  client: Client,
  connections?: Connections,
  scope: 'machine' | 'workspace' = 'machine'
) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const host = document.createElement('div')
  document.body.append(host)
  const workspaceId = `wsp_machine_keys_${(workspaces += 1)}`
  disposers.push(
    render(
      () => (
        <QueryClientProvider client={queryClient}>
          <ProvidersPane
            client={client}
            workspaceId={workspaceId}
            scope={scope}
            {...(connections ? { connections } : {})}
          />
        </QueryClientProvider>
      ),
      host
    )
  )
  return { host, queryClient, workspaceId }
}

const named = (name: string) =>
  [...document.querySelectorAll<HTMLElement>('button, [role="menuitem"]')].findLast(
    (item) => item.getAttribute('aria-label') === name || item.textContent?.trim() === name
  )
const close = () => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
}
const press = async (name: string) => {
  await until(() => Boolean(named(name)), name)
  const item = named(name)!
  for (const type of ['pointerdown', 'pointerup'])
    item.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, pointerType: 'mouse' }))
  item.click()
}
const field = (selector: string) => document.querySelector<HTMLInputElement>(selector)
const type = async (selector: string, value: string) => {
  await until(() => Boolean(field(selector)), selector)
  const input = field(selector)!
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await promisesSettled()
}
const inNewKeyField = () => document.activeElement?.getAttribute('aria-label') === 'New OpenAI key'
const submit = (label: string) =>
  document
    .querySelector(`form[aria-label="${label}"]`)!
    .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
const picker = () =>
  document.querySelector<HTMLSelectElement>('select[aria-label="Key for OpenAI"]')
const pick = (credentialId: string) => {
  picker()!.value = credentialId
  picker()!.dispatchEvent(new Event('change', { bubbles: true }))
}
const openAddKey = async () => {
  await press('Add provider')
  await press('Add an API key')
  await until(() => Boolean(field('#provider-key')), 'the key field')
}

/** Never a whole key in the source: secret scanners read the repository. */
const SECRET = ['sk', 'fake', 'for', 'tests'].join('-')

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

test('a key pasted with spaces around it is saved without them', async () => {
  const pc = computer()
  mount(pc.client)
  await openAddKey()
  await type('#provider-key', `  ${SECRET} `)
  submit('Add an API key')
  await until(() => pc.state.secrets.length === 1, 'the key')
  await until(() => Boolean(named('OpenAI key actions')), 'the key row')
  await until(() => !(named('OpenAI key actions') as HTMLButtonElement).disabled, 'idle')
  await press('OpenAI key actions')
  await press('Replace key')
  await type('input[aria-label="New OpenAI key"]', ` ${SECRET}-two `)
  submit('Replace the OpenAI key')
  await until(() => pc.state.secrets.length === 2, 'the new key')
  expect(pc.state.secrets).toEqual([SECRET, `${SECRET}-two`])
})

test('a refused key says why every time Connect is pressed', async () => {
  mount(computer().client)
  await openAddKey()
  submit('Add an API key')
  await until(() => recordedTitles().length === 1, 'the first refusal')
  submit('Add an API key')
  await until(() => recordedTitles().length === 2, 'the second refusal')
})

test('a sign-in that finishes leaves the dialog the person moved on to open', async () => {
  let finish!: () => void
  const connections = {
    load: async () => ({
      connections: { availableHarnesses: [{ harnessId: 'claude-code', auth: 'required' }] },
    }),
    signIn: () =>
      new Promise((resolve) => {
        finish = () =>
          resolve({ availableHarnesses: [{ harnessId: 'claude-code', auth: 'ready' }] })
      }),
  } as unknown as Connections
  mount(computer().client, connections)
  await press('Add provider')
  await press('Sign in with a subscription')
  await press('Sign in to Anthropic')
  await promisesSettled()
  await press('Back')
  await press('Add an API key')
  await type('#provider-key', SECRET)
  finish()
  await until(() => recordedTitles().includes('Signed in to Anthropic.'), 'the sign-in')
  await promisesSettled()
  expect(field('#provider-key')?.value).toBe(SECRET)
})

test('a key saved after its dialog was closed leaves a newly opened one alone', async () => {
  const pc = computer()
  let open!: () => void
  pc.state.gate = new Promise((resolve) => (open = resolve))
  mount(pc.client)
  await openAddKey()
  await type('#provider-key', SECRET)
  submit('Add an API key')
  await promisesSettled()
  document
    .querySelector('[role="dialog"]')!
    .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  await until(() => !field('#provider-key'), 'the dialog to close')
  await openAddKey()
  await type('#provider-key', `${SECRET}-two`)
  open()
  await until(() => recordedTitles().some((title) => title.includes('connected')), 'the first key')
  await promisesSettled()
  expect(field('#provider-key')?.value).toBe(`${SECRET}-two`)
})

test('a new key being typed survives another key changing elsewhere', async () => {
  const pc = computer({ keys: [key('A', 'openai')] })
  const { queryClient } = mount(pc.client)
  await press('OpenAI key actions')
  await press('Replace key')
  await type('input[aria-label="New OpenAI key"]', SECRET)
  pc.state.keys = [...pc.state.keys, key('B', 'groq')]
  await queryClient.invalidateQueries()
  await until(() => Boolean(named('Groq key actions')), 'the other key')
  expect(field('input[aria-label="New OpenAI key"]')?.value).toBe(SECRET)
})

test('choosing a key the workspace does not use says so and keeps the shown choice', async () => {
  const pc = computer({ keys: [key('A', 'openai'), key('B', 'openai', 'work')], own: ['openai'] })
  mount(pc.client)
  await until(() => Boolean(picker()), 'the key picker')
  await promisesSettled()
  expect(picker()!.value).toBe(id('B'))
  pick(id('A'))
  await until(() => recordedTitles().length > 0, 'an answer')
  expect(picker()!.value).toBe(id('B'))
})

test('keys opened before the Pi host serves can be used once it does', async () => {
  const pc = computer({ keys: [key('A', 'openai'), key('B', 'openai', 'work')], hostUp: false })
  const { queryClient, workspaceId } = mount(pc.client)
  await until(() => Boolean(picker()), 'the key picker')
  await promisesSettled()
  pc.state.hostUp = true
  await queryClient.invalidateQueries()
  await until(() => pc.active()[0] === 'made-from-connector:openai:work', 'the key in use')
  await until(() => !picker()!.disabled, 'idle')
  pick(id('A'))
  await until(() => pc.active()[0] === 'made-from-connector:openai', 'the picked key')
  expect(pickedProviderKey(workspaceId, 'openai')).toBe(id('A').replace('01J', '01K'))
})

test('removing the key in use disconnects its models and moves to the next key', async () => {
  const pc = computer({ keys: [key('A', 'openai'), key('B', 'openai', 'work')] })
  mount(pc.client)
  await until(() => pc.active()[0] === 'made-from-connector:openai:work', 'the key in use')
  await press('OpenAI key actions')
  await press('Remove key')
  await until(() => Boolean(document.querySelector('[role="alertdialog"]')), 'the question')
  ;[...document.querySelectorAll<HTMLElement>('[role="alertdialog"] button')]
    .find((item) => item.textContent?.trim() === 'Remove')!
    .click()
  await until(() => pc.active()[0] === 'made-from-connector:openai', 'the next key')
  expect(pc.active()).toEqual(['made-from-connector:openai'])
})

test('a key replaced in another window can be replaced here on the next try', async () => {
  const pc = computer({ keys: [key('A', 'openai')] })
  mount(pc.client)
  await press('OpenAI key actions')
  await press('Replace key')
  await type('input[aria-label="New OpenAI key"]', SECRET)
  pc.state.keys = [{ ...key('A', 'openai'), revision: 2 }]
  submit('Replace the OpenAI key')
  await until(() => recordedTitles().some((title) => title.includes('refreshed')), 'the conflict')
  await promisesSettled()
  await type('input[aria-label="New OpenAI key"]', SECRET)
  submit('Replace the OpenAI key')
  await until(() => pc.state.secrets.length === 1, 'the new key')
})

test('a key picked in another window is the one shown here', async () => {
  const pc = computer({ keys: [key('A', 'openai'), key('B', 'openai', 'work')] })
  const { workspaceId } = mount(pc.client)
  await until(() => Boolean(picker()), 'the key picker')
  pick(id('B'))
  pick(id('A'))
  await until(() => pc.active().length > 0, 'the picked key')
  await until(() => picker()!.value === id('A'), 'the pick')
  const stored = `adea.provider-key.${workspaceId}.openai`
  localStorage.setItem(stored, id('B').replace('01J', '01K'))
  otherWindowSaved({ key: stored })
  await promisesSettled()
  expect(picker()!.value).toBe(id('B'))
})

test('a replacement being typed is dropped when another key takes that one over', async () => {
  const pc = computer({ keys: [key('A', 'openai')] })
  const { queryClient } = mount(pc.client)
  await press('OpenAI key actions')
  await press('Replace key')
  await type('input[aria-label="New OpenAI key"]', SECRET)
  pc.state.keys = [key('B', 'openai', 'work')]
  await queryClient.invalidateQueries()
  await until(() => !field('input[aria-label="New OpenAI key"]'), 'the form to close')
})

test('sign-ins that could not be read at first are read again when Add provider opens', async () => {
  let ready = false
  const connections = {
    load: async () => {
      if (!ready) throw new Error('the desktop runtime is not connected')
      return {
        connections: { availableHarnesses: [{ harnessId: 'claude-code', auth: 'required' }] },
      }
    },
  } as unknown as Connections
  mount(computer().client, connections)
  await until(() => Boolean(named('Add provider')), 'the page')
  await promisesSettled()
  ready = true
  await press('Add provider')
  await press('Sign in with a subscription')
  await until(() => Boolean(named('Sign in to Anthropic')), 'the sign-in')
})

test('a key added just before Settings closes is set up and reported', async () => {
  const pc = computer()
  let open!: () => void
  pc.state.gate = new Promise((resolve) => (open = resolve))
  mount(pc.client)
  await openAddKey()
  await type('#provider-key', SECRET)
  submit('Add an API key')
  await promisesSettled()
  close()
  open()
  await until(() => pc.active().length === 1, 'the models')
  await until(() => recordedTitles().some((title) => title.includes('connected')), 'the outcome')
})

test('a key refused just after Settings closes is reported', async () => {
  const pc = computer()
  let refuse!: () => void
  pc.state.gate = new Promise((_, reject) => {
    refuse = () => reject(new ApiClientError('unavailable', 503, 'machine_keys_unavailable'))
  })
  mount(pc.client)
  await openAddKey()
  await type('#provider-key', SECRET)
  submit('Add an API key')
  await promisesSettled()
  close()
  refuse()
  await until(() => recordedTitles().length > 0, 'the outcome')
})

test("a workspace that removed this computer's key is not said to have its own", async () => {
  const pc = computer({ keys: [key('A', 'openai'), key('B', 'openai', 'work')], own: ['openai'] })
  mount(pc.client)
  await until(() => Boolean(picker()), 'the key picker')
  await promisesSettled()
  pick(id('A'))
  await until(() => recordedTitles().length > 0, 'an answer')
  // The workspace's own list holds no OpenAI key: it gave its copy up, it did not replace it.
  expect(recordedTitles().join(' ')).not.toContain('keeps its own')
})

test('Replace key puts the cursor in the new key field', async () => {
  const pc = computer({ keys: [key('A', 'openai')] })
  mount(pc.client)
  await press('OpenAI key actions')
  await press('Replace key')
  await until(inNewKeyField, 'focus in the new key field')
})

test('the provider picker shows one arrow', async () => {
  mount(computer({ keys: [] }).client)
  await openAddKey()
  expect(named('Show providers')!.querySelectorAll('svg')).toHaveLength(1)
})

test("removing one of this computer's keys from a workspace does not say it left the computer", async () => {
  const pc = computer({ keys: [key('A', 'openai'), key('B', 'openai', 'work')] })
  await (
    pc.client as unknown as { syncMachineProviderKeys: () => Promise<unknown> }
  ).syncMachineProviderKeys()
  mount(pc.client, undefined, 'workspace')
  await press('OpenAI key actions')
  await press('Remove key')
  await until(() => Boolean(document.querySelector('[role="alertdialog"]')), 'the question')
  expect(document.querySelector('[role="alertdialog"]')!.textContent).toContain(
    'This computer keeps the key.'
  )
  await press('Remove')
  await until(() => recordedTitles().includes('OpenAI now uses the Main key.'), 'the next key')
  expect(pc.state.copies.map((copy) => copy.connectorRef)).toEqual(['connector:openai'])
  expect(pc.state.keys).toHaveLength(2)
})

test('closing the new key field returns to the key menu it was opened from', async () => {
  const pc = computer({ keys: [key('A', 'openai')] })
  mount(pc.client)
  await press('OpenAI key actions')
  await press('Replace key')
  await until(inNewKeyField, 'focus in the new key field')
  await press('Cancel')
  await promisesSettled()
  expect(document.activeElement).toBe(named('OpenAI key actions')!)

  await press('OpenAI key actions')
  await press('Replace key')
  await until(inNewKeyField, 'focus in the new key field again')
  await type('input[aria-label="New OpenAI key"]', SECRET)
  submit('Replace the OpenAI key')
  await until(() => !field('input[aria-label="New OpenAI key"]'), 'the field to close')
  expect(document.activeElement).toBe(named('OpenAI key actions')!)
})
