// Agent view's setup, driven the way a person uses it over a Roam held in memory: when it opens by
// itself and when it must not, each stage reading what is really there, resuming, skipping, and the
// first conversation at its end.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { TooltipProvider } = await import('@adea-ai/ui/components/ui/tooltip')
const { RoamError } = await import('@adea-ai/types/roam/core')
const { clearRecordedToasts, recordedToasts } = await import('./toast-recorder')
const { until } = await import('./until')
const model = await import('../../src/agent-onboarding/model')
const { AgentViewSetup } = await import('../../src/agent-onboarding/agent-view-setup')
const { featuredProviders } = await import('../../src/agent-onboarding/providers-stage')

const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
  clearRecordedToasts()
  flush()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  for (let turn = 0; turn < 8; turn += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0))
    flush()
  }
}
const button = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (each) => (each.getAttribute('aria-label') ?? each.textContent)?.trim() === label
  )
const press = async (label: string) => {
  const found = button(label)
  if (!found) throw new Error(`no ${label} button in: ${document.body.textContent}`)
  found.click()
  await settle()
}
const off = (label: string) => button(label)!.disabled || button(label)!.ariaDisabled === 'true'
const text = () => document.body.textContent ?? ''
const stage = () =>
  document.querySelector('[data-agent-onboarding]')?.getAttribute('data-agent-onboarding')
const reaches = (name: string) => until(() => stage() === name, `the ${name} stage`)

const openai = {
  provider: 'openai',
  type: 'openai',
  name: 'OpenAI',
  method: 'apiKey',
  set: true,
  signInAgain: false,
  configFile: false,
  can: { replace: true, remove: true },
}
const choices = [
  { type: 'zai', name: 'Z.ai', key: true, signIn: false },
  { type: 'groq', name: 'Groq', key: true, signIn: false },
  { type: 'openai', name: 'OpenAI', key: true, signIn: true },
  { type: 'openai-codex', name: 'OpenAI Codex', key: false, signIn: true },
]
const offers = [
  {
    provider: 'openai',
    name: 'OpenAI',
    models: [
      { model: 'gpt-5.5', name: 'GPT-5.5', reasoning: true, contextWindow: 200_000 },
      { model: 'gpt-mini', name: 'GPT Mini', reasoning: false, contextWindow: 32_000 },
    ],
  },
]
const chosen = { provider: 'openai', model: 'gpt-5.5', thinking: 'medium', offered: true }
const nothing = {
  workspace: 'space',
  ready: true,
  providers: [] as { provider: string; name: string }[],
  model: null as null | typeof chosen,
  modelEditable: true,
  session: null,
  tour: { step: null, finished: false } as null | { step: string | null; finished: boolean },
  vault: null as null | { problem: 'missing'; file: string | null },
  workspacePays: false,
}
const everything = {
  ...nothing,
  providers: [{ provider: 'openai', name: 'OpenAI' }],
  model: chosen,
}

function memoryStorage(initial?: object) {
  const values = new Map<string, string>()
  if (initial)
    values.set(model.AGENT_ONBOARDING_STORAGE_KEY, JSON.stringify({ version: 1, ...initial }))
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    saved: () => model.parseAgentOnboarding(values.get(model.AGENT_ONBOARDING_STORAGE_KEY)),
  }
}

/** The setup over one Roam: what its watches say, and the calls it was asked for. */
async function setup(
  options: Readonly<{
    status?: typeof nothing
    providers?: (typeof openai)[]
    host?: object
    storage?: ReturnType<typeof memoryStorage>
    spend?: string
    refuse?: string
    off?: boolean
  }> = {}
) {
  const storage = options.storage ?? memoryStorage()
  const calls: { op: string; input: any }[] = []
  const watchers = new Map<string, Set<any>>()
  const values: Record<string, any> = {
    'setup.status': options.status,
    'spend.watch': {
      state: options.spend ?? 'open',
      spentUsd: 1,
      capUsd: 50,
      unpricedTokens: 0,
    },
    'providers.watch': { providers: options.providers ?? [] },
    'modelTools.status': { available: true, inherited: false, editable: true, on: [] },
  }
  const roam = {
    call: async (op: string, input: any) => {
      calls.push({ op, input })
      if (op === options.refuse) throw new RoamError('forbidden')
      if (op === 'providers.choices') return choices
      if (op === 'setup.models') return offers
      if (op === 'setup.setModel') return { model: { thinking: 'medium', ...input } }
      return null
    },
    watch: (op: string, _input: any, handlers: any) => {
      const all = watchers.get(op) ?? new Set()
      watchers.set(op, all.add(handlers))
      if (values[op]) handlers.onEvent(values[op])
      return () => all.delete(handlers)
    },
  }
  let host: any = options.host ?? { on: true, state: 'ready' }
  const asked: string[] = []
  const started: (string | undefined)[] = []
  const [here] = createSignal(options.off ? undefined : roam)
  const root = document.createElement('div')
  document.body.append(root)
  const view = () => (
    <QueryClientProvider client={new QueryClient()}>
      <TooltipProvider>
        <AgentViewSetup
          roam={here() as never}
          host={async (action) => {
            asked.push(action)
            if (action === 'begin') host = { ...host, waiting: undefined, state: 'starting' }
            if (action === 'retry') host = { on: true, state: 'starting' }
            return host
          }}
          apps={{
            client: { messagingConnections: () => undefined } as never,
            workspaceId: 'w',
            agents: [],
            externalAgents: {} as never,
            onAgentsChanged: () => {},
            onOpenChat: () => {},
          }}
          onStart={(words) => started.push(words)}
          storage={storage}
        >
          <p>The Agents page</p>
        </AgentViewSetup>
      </TooltipProvider>
    </QueryClientProvider>
  )
  let dispose = render(view, root)
  disposers.push(() => dispose())
  await settle()
  return {
    storage,
    calls,
    asked,
    started,
    of: (op: string) => calls.filter((each) => each.op === op).map(({ input }) => input),
    watching: (op: string) => watchers.get(op)?.size ?? 0,
    async emit(op: string, change: object) {
      values[op] = { ...values[op], ...change }
      for (const each of watchers.get(op) ?? []) each.onEvent(values[op])
      await settle()
    },
    async reopen() {
      dispose()
      dispose = render(view, root)
      await settle()
    },
  }
}

describe('what is kept', () => {
  test('anything unreadable is a fresh setup', () => {
    for (const raw of [null, '', '{', '[]', '{"version":2,"status":"completed"}', '"x"'])
      expect(model.parseAgentOnboarding(raw)).toEqual(model.initialAgentOnboarding)
    expect(
      model.parseAgentOnboarding('{"version":1,"status":"in_progress","stage":"gone"}')
    ).toEqual({ version: 1, status: 'in_progress', stage: 'welcome' })
  })

  test('blocked storage still opens a fresh setup', () => {
    const blocked = {
      getItem: () => {
        throw new Error('blocked')
      },
      setItem: () => {
        throw new Error('blocked')
      },
    }
    expect(model.readAgentOnboarding(blocked)).toEqual(model.initialAgentOnboarding)
    expect(() => model.writeAgentOnboarding(model.initialAgentOnboarding, blocked)).not.toThrow()
  })

  test('stages end at the first and the last', () => {
    const first = model.initialAgentOnboarding
    expect(model.backAgentOnboarding(first).stage).toBe('welcome')
    const last = { ...first, stage: 'conversation' as const }
    expect(model.advanceAgentOnboarding(last).stage).toBe('conversation')
  })
})

describe('when it opens by itself', () => {
  test('on a computer where no agent was needed yet, saying what will be downloaded', async () => {
    const on = await setup({ host: { on: true, state: 'off', waiting: true } })
    await reaches('welcome')
    expect(text()).toContain('about 120 MB')
    // Looking at it downloads nothing.
    expect(on.asked).not.toContain('begin')
    await press('Get started')
    expect(stage()).toBe('providers')
    expect(on.asked.filter((action) => action === 'begin')).toHaveLength(1)
    expect(text()).toContain('Getting your agents ready')
  })

  test('when a provider or a model is missing', async () => {
    await setup({ status: nothing })
    await reaches('welcome')
    expect(text()).not.toContain('The Agents page')
  })

  test('never for somebody who has both, now or later', async () => {
    const on = await setup({ status: everything })
    expect(text()).toContain('The Agents page')
    expect(on.storage.saved().status).toBe('completed')
    expect(on.calls).toEqual([])
    // Nothing more is asked of Roam.
    expect(on.watching('setup.status')).toBe(0)
  })

  for (const [why, options] of [
    ['Roam is off', { off: true, status: nothing }],
    ['the list of providers is still being read', { status: { ...nothing, ready: false } }],
    ['the spend cap hides the providers', { status: nothing, spend: 'reached' }],
    [
      'saved keys can’t be read',
      { status: { ...nothing, vault: { problem: 'missing' as const, file: null } } },
    ],
    ['an owner chooses here', { status: { ...nothing, modelEditable: false } }],
    ['a guest has no tour', { status: { ...nothing, tour: null } }],
    [
      'it was skipped on Home or another device',
      { status: { ...nothing, tour: { step: 'provider', finished: true } } },
    ],
  ] as const)
    test(`not while ${why}`, async () => {
      const on = await setup(options as never)
      expect(text()).toContain('The Agents page')
      expect(on.storage.saved().status).toBe('new')
    })

  test('it does not take away a page the person began to use', async () => {
    const on = await setup()
    document.querySelector('p')!.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    await on.emit('setup.status', nothing)
    expect(text()).toContain('The Agents page')
    await on.reopen()
    await reaches('welcome')
  })
})

describe('the stages', () => {
  test('from nothing to a first conversation', async () => {
    const on = await setup({ status: nothing })
    await reaches('welcome')
    await press('Get started')
    expect(document.activeElement?.textContent).toBe('Connect a provider')
    expect(on.of('setup.reach')).toEqual([{ step: 'provider' }])
    await until(() => button('Connect OpenAI') !== undefined, 'the providers')
    expect(off('Continue')).toBe(true)
    await press('Connect OpenAI')
    await until(() => document.querySelector('#roam-provider-key') !== null, 'the key field')
    expect(document.querySelector('[role="dialog"]')!.textContent).toContain('Connect OpenAI')
    expect(document.querySelector('#roam-provider-picker')).toBeNull()

    await on.emit('providers.watch', { providers: [openai] })
    await on.emit('setup.status', { providers: everything.providers })
    expect(button('Connect OpenAI')).toBeUndefined()
    expect(document.querySelector('[data-onboarding-provider="openai"]')!.textContent).toContain(
      'Connected'
    )
    await press('Continue')

    expect(stage()).toBe('model')
    await until(() => text().includes('GPT-5.5'), 'the models')
    // Nothing is chosen for the person.
    expect(on.of('setup.setModel')).toEqual([])
    expect(off('Continue')).toBe(true)
    document.querySelector<HTMLElement>('[role="radio"], input[type="radio"]')!.click()
    await settle()
    expect(on.of('setup.setModel')).toEqual([{ provider: 'openai', model: 'gpt-5.5' }])
    await on.emit('setup.status', { model: chosen })
    expect(text()).toContain('Make images')
    await press('Continue')

    expect(stage()).toBe('apps')
    expect(button('Connect Grok Bot')).toBeDefined()
    expect(button('Connect Telegram')).toBeDefined()
    await press('Continue')

    expect(stage()).toBe('conversation')
    await press('Help me plan my week.')
    expect(on.started).toEqual(['Help me plan my week.'])
    expect(on.storage.saved().status).toBe('completed')
    expect(on.of('setup.finish')).toHaveLength(1)
    expect(text()).toContain('The Agents page')
  })

  test('left anywhere, it goes on there', async () => {
    const on = await setup({
      status: nothing,
      storage: memoryStorage({ status: 'in_progress', stage: 'model' }),
    })
    await reaches('model')
    expect(text()).toContain('Connect a provider first')
    await press('Back')
    expect(stage()).toBe('providers')
    await on.reopen()
    await reaches('providers')
    await press('Skip')
    expect(stage()).toBe('model')
  })

  test('skipped, it leaves the page alone and can be resumed while something is missing', async () => {
    const on = await setup({ status: nothing })
    await reaches('welcome')
    await press('Get started')
    await press('Skip setup')
    expect(on.of('setup.finish')).toHaveLength(1)
    expect(text()).toContain('The Agents page')
    await press('Resume setup')
    await reaches('providers')
    await press('Skip setup')
    await on.emit('setup.status', everything)
    expect(button('Resume setup')).toBeUndefined()
  })

  test('without a provider the last stage starts nothing', async () => {
    const on = await setup({
      status: nothing,
      storage: memoryStorage({ status: 'in_progress', stage: 'conversation' }),
    })
    await reaches('conversation')
    expect(off('New conversation')).toBe(true)
    expect(text()).toContain('They need a provider and a model.')
    await press('Finish')
    expect(on.started).toEqual([])
    expect(on.storage.saved().status).toBe('completed')
  })

  test('a Roam that did not start says why, and is tried again when asked', async () => {
    const on = await setup({
      host: { on: true, state: 'failed', code: 'disk_full' },
      storage: memoryStorage({ status: 'in_progress', stage: 'providers' }),
    })
    await reaches('providers')
    await until(() => text().includes('There isn’t enough free space'), 'the reason')
    await press('Try again')
    expect(on.asked).toContain('retry')
  })

  test('a model that was not saved says so, and stays unchosen', async () => {
    const on = await setup({
      status: { ...everything, model: null },
      refuse: 'setup.setModel',
      storage: memoryStorage({ status: 'in_progress', stage: 'model' }),
    })
    await until(() => text().includes('GPT-5.5'), 'the models')
    document.querySelector<HTMLElement>('[role="radio"], input[type="radio"]')!.click()
    await settle()
    expect(on.of('setup.setModel')).toHaveLength(1)
    expect(recordedToasts.at(-1)).toMatchObject({
      tone: 'error',
      title: 'The model was not saved',
    })
    expect(off('Continue')).toBe(true)
  })

  test('where the workspace pays, a provider of one’s own is optional', async () => {
    await setup({
      status: { ...nothing, workspacePays: true, modelEditable: false },
      storage: memoryStorage({ status: 'in_progress', stage: 'providers' }),
    })
    await reaches('providers')
    expect(text()).toContain('Your workspace pays for its agents.')
    await press('Continue')
    expect(text()).toContain('A workspace owner chooses the model here.')
  })

  test('a sign-in that ran out is renewed from its own row', async () => {
    await setup({
      status: nothing,
      providers: [{ ...openai, method: 'oauth', signInAgain: true }],
      storage: memoryStorage({ status: 'in_progress', stage: 'providers' }),
    })
    await until(() => button('Sign in again') !== undefined, 'the row')
    await press('Sign in again')
    await until(
      () => document.querySelector('[role="dialog"]')?.textContent?.includes('again') === true,
      'the sign-in'
    )
  })
})

test('subscriptions come first, then the best known, and none that is connected', () => {
  const names = (present: (typeof openai)[]) =>
    featuredProviders(choices, present).map(({ type }) => type)
  expect(names([])).toEqual(['openai-codex', 'openai', 'groq'])
  expect(names([openai])).toEqual(['openai-codex', 'groq'])
})
