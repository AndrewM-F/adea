// #387: an agent that lives with a provider shows where it lives and how far its link got, its chat
// says what became of a message (sent is never answered), and providers are connected from their own
// cards, not from a header button.
import { afterAll, afterEach, beforeEach, describe, expect, jest, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { AgentSummary } from '@adea-ai/types'
import type { ComponentProps } from 'solid-js'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { AgentRoster } = await import('../../src/agent-roster')
const { PI_DURABLE_MODEL_TARGET } = await import('@adea-ai/api-client/model-projections')
const { externalDeliveryText } = await import('../../src/external-agent-labels')
const { promisesSettled, until } = await import('./until')

const mounted: (() => void)[] = []
afterEach(() => {
  for (const dispose of mounted.splice(0)) dispose()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const noop = async () => undefined
const connectCalls: unknown[] = []
const service = {
  connect: async (input: unknown) => {
    connectCalls.push(input)
    throw new Error('unused')
  },
  saveWebhook: async () => {
    throw new Error('unused')
  },
  link: async () => {
    throw new Error('unused')
  },
  ping: async () => {
    throw new Error('unused')
  },
  remove: async () => {
    throw new Error('unused')
  },
}

const grok: AgentSummary = {
  createdAt: '2026-12-14T00:00:00.000Z',
  id: 'agent-grok',
  lifecycleState: 'active',
  name: 'Research Bot',
  presentationMetadata: {},
  profile: { id: 'octy', state: 'available', version: '1' },
  runsLeadTurns: true,
  keepsMemory: false,
  external: { provider: 'grok_bot', state: 'pending', webhookSet: true, sharedContext: true },
  updatedAt: '2026-12-14T00:00:00.000Z',
  workspaceId: 'workspace-1',
}

const octy: AgentSummary = {
  ...grok,
  id: 'agent-octy',
  name: 'Octy',
  external: undefined,
  isWorkspaceLead: true,
}

function mount(
  withService: boolean,
  agents: readonly AgentSummary[] | (() => readonly AgentSummary[]) = [grok],
  linking: ComponentProps<typeof AgentRoster>['externalAgents'] = service,
  models?: Readonly<{ client: AgentHqApiClient; workspaceId: string }>
) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const root = document.createElement('div')
  document.body.append(root)
  mounted.push(
    render(
      () => (
        <QueryClientProvider client={queryClient}>
          <AgentRoster
            agents={typeof agents === 'function' ? agents() : agents}
            busy={false}
            onArchive={noop}
            onCreate={noop}
            onMessage={noop}
            onNewConversation={noop}
            onUpdate={noop}
            projects={[]}
            {...(models ? { models } : {})}
            {...(withService ? { externalAgents: linking } : {})}
          />
        </QueryClientProvider>
      ),
      root
    )
  )
  mounted.push(() => queryClient.clear())
  return root
}

describe('an agent that lives with a provider', () => {
  test('its card shows the provider mark and the link state, not a profile or project', async () => {
    const root = mount(true)
    await until(() => root.textContent?.includes('Research Bot') ?? false)
    expect(root.textContent).toContain('Waiting')
    const linked = cards(root).find((card) => card.textContent?.includes('Research Bot'))
    expect(linked?.querySelector('[data-external-agent-mark="grok_bot"]')).toBeTruthy()
    expect(root.textContent).not.toContain('Profile')
    expect(root.textContent).not.toContain('Project')
  })

  test('the header holds only New Agent: connecting happens on the provider cards', async () => {
    const root = mount(true)
    await until(() => root.textContent?.includes('Research Bot') ?? false)
    const header = root.querySelector('header')
    expect(
      [...(header?.querySelectorAll('button') ?? [])].map((b) => b.textContent?.trim())
    ).toEqual(['New Agent'])
  })

  test('a delivery reads exactly as far as it got', () => {
    const at = (state: 'queued' | 'sent' | 'answered' | 'failed' | 'cancelled', extra = {}) =>
      externalDeliveryText({ messageId: 'm', state, failureCode: null, late: false, ...extra })
    expect(at('queued')).toBe('Queued')
    expect(at('sent')).toBe('Sent. Waiting for an answer.')
    expect(at('answered')).toBe('Answered')
    expect(at('answered', { late: true })).toBe('Answered late')
    expect(at('failed', { failureCode: 'RATE_LIMITED' })).toBe(
      'Not delivered: the provider is limiting runs right now'
    )
    expect(at('failed', { failureCode: 'SOMETHING_NEW' })).toBe(
      'Not delivered: it could not be sent'
    )
    expect(externalDeliveryText(undefined)).toBeUndefined()
  })
})

const cards = (root: HTMLElement) => [
  ...root.querySelectorAll<HTMLElement>('.conventional-agent-grid > [role="article"]'),
]

describe('the providers an agent can be linked from', () => {
  test('each unlinked provider gets a not-connected card after ADEA agents', async () => {
    const root = mount(true, [octy])
    await until(() => cards(root).length === 3)
    const [first, ...rest] = cards(root)
    expect(first?.textContent).toContain('Octy')
    expect(rest.map((card) => card.dataset.connected)).toEqual(['false', 'false'])
    expect(rest.map((card) => card.querySelector('[role="heading"]')?.textContent)).toEqual([
      'Grok Bot',
      'OpenAI dot',
    ])
    for (const card of rest) expect(card.textContent).toContain('Not connected')
    expect(root.textContent).not.toContain('Meta Muse')
  })

  test('a connected provider drops its card and its agent follows ADEA agents', async () => {
    const ready: AgentSummary = { ...grok, external: { ...grok.external!, state: 'ready' } }
    const root = mount(true, [ready, octy])
    await until(() => cards(root).length === 3)
    expect(cards(root).map((card) => card.querySelector('[role="heading"]')?.textContent)).toEqual([
      'Octy',
      'Research Bot',
      'OpenAI dot',
    ])
  })

  test('a link still waiting for its setup keeps the provider card', async () => {
    const root = mount(true, [grok, octy])
    await until(() => cards(root).length === 4)
    expect(cards(root).map((card) => card.querySelector('[role="heading"]')?.textContent)).toEqual([
      'Octy',
      'Research Bot',
      'Grok Bot',
      'OpenAI dot',
    ])
  })

  test('reading the agents again keeps the provider cards, and the focus on them', async () => {
    const [agents, setAgents] = createSignal<readonly AgentSummary[]>([octy])
    const root = mount(true, agents)
    await until(() => cards(root).length === 3)
    const connect = root.querySelector<HTMLButtonElement>('button[aria-label="Connect Grok Bot"]')!
    connect.focus()
    setAgents([
      { ...octy, updatedAt: '2026-12-15T00:00:00.000Z' },
      { ...grok, id: 'agent-new' },
    ])
    await until(() => cards(root).length === 4)
    expect(document.activeElement === connect).toBe(true)
  })

  test('where nothing here can link one (a browser), the cards stay and Connect says why', async () => {
    const root = mount(false, [octy])
    await until(() => cards(root).length === 3)
    const providers = cards(root).filter((card) => card.hasAttribute('data-provider-card'))
    expect(
      providers.map((card) =>
        card.querySelector('[data-external-agent-mark]')?.getAttribute('data-external-agent-mark')
      )
    ).toEqual(['grok_bot', 'openai_dot'])
    const connect = root.querySelector<HTMLButtonElement>('button[aria-label="Connect Grok Bot"]')
    expect(connect?.getAttribute('aria-disabled')).toBe('true')
    connect?.click()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(document.querySelector('[role="dialog"]')).toBeNull()
  })

  test('Connect on a card links that provider at once: no provider picker', async () => {
    const root = mount(true, [octy])
    await until(() => cards(root).length === 3)
    const connect = root.querySelector<HTMLButtonElement>('button[aria-label="Connect OpenAI dot"]')
    connectCalls.length = 0
    connect?.click()
    await until(() => connectCalls.length === 1, 'the link to be made')
    expect(connectCalls).toEqual([{ provider: 'openai_dot', label: 'OpenAI dot' }])
    expect(document.querySelector('[role="radio"]')).toBeNull()
    expect(document.querySelector('input[name="label"]')).toBeNull()
  })
})

const named = (text: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (button) => button.textContent?.trim() === text
  )
const signInOffer = () =>
  [...document.querySelectorAll('button')].find((each) => each.textContent === 'Sign in')

describe('connecting while nobody is signed in', () => {
  test('Connect says it needs an account and offers the sign-in, without trying to link', async () => {
    const { Toaster } = await import('@adea-ai/ui/components/ui/toast')
    let signIns = 0
    const signedOut = { ...service, signIn: () => void (signIns += 1) }
    mounted.push(render(() => <Toaster position="bottom-right" />, document.body))
    const root = mount(true, [octy], signedOut)
    await until(() => cards(root).length === 3)
    connectCalls.length = 0
    root.querySelector<HTMLButtonElement>('button[aria-label="Connect Grok Bot"]')?.click()
    await until(() => signInOffer() !== undefined, 'the sign-in offer')
    expect(document.body.textContent).toContain('Connecting Grok Bot needs an ADEA account.')
    signInOffer()!.click()
    expect(signIns).toBe(1)
    expect(connectCalls).toEqual([])
    expect(document.querySelector('[role="dialog"]')).toBeNull()
  })
})

describe('connecting an OpenAI dot', () => {
  test('gives the plugin URL, the key for the sign-in page and the line to ask the dot', async () => {
    const { ExternalAgentConnectDialog, DOT_SUBSCRIBE_PROMPT } =
      await import('../../src/external-agent-connect')
    const asked: unknown[] = []
    const dotService = {
      ...service,
      connect: async (input: unknown) => {
        asked.push(input)
        return {
          agent: { ...grok, id: 'agent-dot', name: 'My dot' },
          link: {
            agentId: 'agent-dot',
            provider: 'openai_dot' as const,
            state: 'pending' as const,
            webhookSet: false,
            capabilities: {
              sharedContext: true,
              progress: false,
              cancel: false,
              multipleAgents: true,
              replyNeedsApproval: true,
              inbound: 'mcp_events' as const,
            },
          },
          connector: {
            url: 'https://adea.test/api/mcp/external-agents',
            token: `xat_${'k'.repeat(43)}`,
          },
        }
      },
    }
    const root = document.createElement('div')
    document.body.append(root)
    mounted.push(
      render(
        () => (
          <ExternalAgentConnectDialog
            open
            service={dotService}
            provider="openai_dot"
            onClose={() => undefined}
            onConnected={() => undefined}
            onOpenChat={() => undefined}
          />
        ),
        root
      )
    )
    await until(() => document.body.textContent?.includes('Plugin URL') ?? false)
    expect(asked).toEqual([{ provider: 'openai_dot', label: 'OpenAI dot' }])
    const values = [...document.querySelectorAll<HTMLInputElement>('input[readonly]')].map(
      (input) => input.value
    )
    expect(values).toEqual([
      'https://adea.test/api/mcp/external-agents',
      `xat_${'k'.repeat(43)}`,
      DOT_SUBSCRIBE_PROMPT,
    ])
    expect(document.body.textContent).toContain('ADEA’s server never sees the message')

    // The button's tick says it copied; so does its name.
    const written = spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined)
    const copy = document.querySelector<HTMLButtonElement>('[aria-label="Copy Connection key"]')!
    copy.click()
    await until(() => copy.getAttribute('aria-label') === 'Copied Connection key')
    expect(written).toHaveBeenCalledWith(`xat_${'k'.repeat(43)}`)
    written.mockRestore()
  })

  test('Cancel before the setup is handed over removes the link Connect made', async () => {
    const { ExternalAgentConnectDialog } = await import('../../src/external-agent-connect')
    const unlinked: string[] = []
    let closed = false
    const dotService = {
      ...service,
      connect: async () => ({
        agent: { ...grok, id: 'agent-dot', name: 'OpenAI dot' },
        link: {
          agentId: 'agent-dot',
          provider: 'openai_dot' as const,
          state: 'pending' as const,
          webhookSet: false,
          capabilities: {
            sharedContext: true,
            progress: false,
            cancel: false,
            multipleAgents: true,
            replyNeedsApproval: true,
            inbound: 'mcp_events' as const,
          },
        },
        connector: { url: 'https://adea.test/api/mcp/external-agents', token: 'xat_key' },
      }),
      remove: async (agentId: string) => {
        unlinked.push(agentId)
        return { agentId } as never
      },
    }
    const root = document.createElement('div')
    document.body.append(root)
    mounted.push(
      render(
        () => (
          <ExternalAgentConnectDialog
            open
            service={dotService}
            provider="openai_dot"
            onClose={() => (closed = true)}
            onConnected={() => undefined}
            onOpenChat={() => undefined}
          />
        ),
        root
      )
    )
    await until(() => document.body.textContent?.includes('Plugin URL') ?? false)
    ;[...document.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent?.trim() === 'Cancel')
      ?.click()
    await until(() => closed, 'the sheet to close')
    expect(unlinked).toEqual(['agent-dot'])
  })

  test('each check of the connection keeps the buttons, and the answer is announced', async () => {
    const { ExternalAgentConnectDialog } = await import('../../src/external-agent-connect')
    const link = {
      agentId: 'agent-dot',
      provider: 'openai_dot' as const,
      state: 'pending' as 'pending' | 'ready',
      webhookSet: true,
      capabilities: {
        sharedContext: true,
        progress: false,
        cancel: false,
        multipleAgents: true,
        replyNeedsApproval: true,
        inbound: 'mcp_events' as const,
      },
    }
    let state: 'pending' | 'ready' = 'pending'
    let checks = 0
    const dotService = {
      ...service,
      connect: async () => ({
        agent: { ...grok, id: 'agent-dot', name: 'OpenAI dot' },
        link,
        connector: { url: 'https://adea.test/api/mcp/external-agents', token: 'xat_key' },
      }),
      link: async () => {
        checks += 1
        return { ...link, state }
      },
    }
    // The poll runs by hand, not by the clock.
    const { setTimeout } = globalThis
    let poll: (() => void) | undefined
    const root = document.createElement('div')
    document.body.append(root)
    try {
      mounted.push(
        render(
          () => (
            <ExternalAgentConnectDialog
              open
              service={dotService}
              provider="openai_dot"
              onClose={() => undefined}
              onConnected={() => undefined}
              onOpenChat={() => undefined}
            />
          ),
          root
        )
      )
      await until(() => named('Check connection') !== undefined, 'the setup')
      globalThis.setTimeout = ((run: () => void, ms?: number) => {
        if (ms !== 3_000) return setTimeout(run, ms)
        poll = run
        return 0
      }) as unknown as typeof setTimeout
      named('Check connection')!.focus()
      named('Check connection')!.click()
      await until(() => named('Open chat') !== undefined, 'the check')
      await until(
        () => document.activeElement?.closest('[role="dialog"]') !== null,
        'focus in the next step'
      )
      const openChat = named('Open chat')!
      const status = openChat.closest('[role="dialog"]')!.querySelector('[role="status"]')!
      expect(status.textContent).toContain('Waiting for the dot')
      openChat.focus()
      const first = poll!
      first()
      await until(() => checks === 1 && poll !== first, 'the first check')
      state = 'ready'
      poll!()
      await until(() => status.textContent!.includes('Connected.'), 'the answer in the same status')
      expect(status.isConnected).toBe(true)
      expect(document.activeElement === openChat).toBe(true)
    } finally {
      globalThis.setTimeout = setTimeout
    }
  })
})

const cardText = (id: string) =>
  document.querySelector(`[aria-labelledby="agent-card-${id}"]`)?.textContent ?? ''

test('Octy reads Needs setup, not Ready, while the workspace has no provider', async () => {
  const client = {
    listModelConnections: async () => ({
      availability: 'available',
      canManage: true,
      target: PI_DURABLE_MODEL_TARGET,
      connections: [],
    }),
  } as unknown as AgentHqApiClient
  mount(false, [octy, grok], undefined, { client, workspaceId: 'workspace-1' })
  await until(() => cardText('agent-octy').includes('Needs setup'), 'the needs-setup status')
  expect(cardText('agent-octy')).not.toContain('Ready')
  // An agent that lives with a provider does not run on this machine's models.
  expect(cardText('agent-grok')).not.toContain('Needs setup')
})

test('Octy reads Ready once a model can run', async () => {
  const client = {
    listModelConnections: async () => ({
      availability: 'available',
      canManage: true,
      target: PI_DURABLE_MODEL_TARGET,
      connections: [
        {
          connectionRef: `mconn_${'1'.repeat(32)}`,
          revision: 1,
          authKind: 'api_key',
          fundingSource: 'byo_api',
          provider: 'openai',
          accountRef: 'acct',
          status: 'active',
          models: [
            {
              providerModel: 'gpt-5.5',
              readiness: { ready: true, reasonCode: 'READY', remedy: null },
            },
          ],
        },
      ],
    }),
  } as unknown as AgentHqApiClient
  mount(false, [octy], undefined, { client, workspaceId: 'workspace-1' })
  await promisesSettled()
  expect(document.body.textContent).toContain('Ready')
  expect(document.body.textContent).not.toContain('Needs setup')
})

describe('taking back a link whose setup was not finished', () => {
  test('removes the agent it made, then has the roster read again', async () => {
    const { externalAgentService } = await import('../../src/external-agent-labels')
    const calls: string[] = []
    const client = {
      archiveAgent: async (workspaceId: string, agentId: string) => {
        calls.push(`archive ${workspaceId} ${agentId}`)
        return { archived: true as const }
      },
    }
    await externalAgentService(client as never, 'workspace-1', () => calls.push('read')).remove(
      'agent-dot'
    )
    expect(calls).toEqual(['archive workspace-1 agent-dot', 'read'])
  })
})

const button = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (entry) => entry.textContent?.trim() === label
  )

const pass = (ms = 0) => jest.advanceTimersByTimeAsync(ms)

/** What the sheet gives to copy, in order. */
const values = () =>
  [...document.querySelectorAll<HTMLInputElement>('input[readonly], textarea[readonly]')].map(
    (field) => field.value
  )

/** The titles of the setup's steps, in order. */
const steps = () =>
  [...document.querySelectorAll('form ol > li')].map((step) => step.querySelector('p')!.textContent)

describe('checking a link after its setup', () => {
  const pending = {
    agentId: 'agent-grok',
    provider: 'grok_bot' as const,
    state: 'pending' as const,
    webhookSet: true,
    capabilities: {
      sharedContext: true,
      progress: false,
      cancel: false,
      multipleAgents: true,
      replyNeedsApproval: true,
      inbound: 'device_webhook' as const,
    },
  }
  type Link = Omit<typeof pending, 'state'> & {
    state: 'pending' | 'ready' | 'revoked'
    checkFailure?: string | null
  }
  beforeEach(() => {
    jest.useFakeTimers()
  })
  afterEach(() => {
    jest.useRealTimers()
  })

  /** The sheet with its webhook saved, waiting for the Bot to answer the check. */
  async function checking(over: { link?: () => Promise<Link>; ping?: () => Promise<Link> }) {
    const { ExternalAgentConnectDialog } = await import('../../src/external-agent-connect')
    const calls = { link: 0, ping: 0, saved: [] as unknown[] }
    const root = document.createElement('div')
    document.body.append(root)
    const dispose = render(
      () => (
        <ExternalAgentConnectDialog
          open
          service={{
            connect: async () => ({
              agent: grok,
              link: pending,
              connector: { url: 'https://adea.test/mcp', token: 'xat_key' },
            }),
            saveWebhook: async (_agentId, webhook) => {
              calls.saved.push(webhook)
              return pending
            },
            link: () => {
              calls.link += 1
              return over.link?.() ?? Promise.resolve(pending)
            },
            ping: () => {
              calls.ping += 1
              return over.ping?.() ?? Promise.resolve(pending)
            },
            remove: async () => pending,
          }}
          provider="grok_bot"
          onClose={() => undefined}
          onConnected={() => undefined}
          onOpenChat={() => undefined}
        />
      ),
      root
    )
    mounted.push(dispose)
    await pass()
    const save = async (key = 'routine-key') => {
      const form = document.querySelector('form')!
      form.querySelector<HTMLInputElement>('[name=url]')!.value = 'https://grok.test/hook'
      form.querySelector<HTMLInputElement>('[name=key]')!.value = key
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      await pass()
    }
    await save()
    expect(document.body.textContent).toContain('Waiting for the Bot to answer a check')
    return { calls, dispose, save }
  }

  test('an answer read slowly is not undone by an older read that lands after it', async () => {
    const reads: ((link: Link) => void)[] = []
    await checking({ link: () => new Promise((resolve) => reads.push(resolve)) })
    await pass(3_000)
    await pass(3_000)
    const [first, second] = reads
    ;(second ?? first)!({ ...pending, state: 'ready' })
    await pass()
    first!(pending)
    await pass(3_000)
    expect(document.body.textContent).toContain('Connected.')
  })

  test('each look at the link leaves the buttons in place', async () => {
    await checking({})
    const open = button('Open chat')!
    await pass(3_000)
    expect(button('Open chat')).toBe(open)
  })

  test('Check again answered after the sheet closed starts no more looking', async () => {
    const answers: ((link: Link) => void)[] = []
    const { calls, dispose } = await checking({
      ping: () => new Promise((resolve) => answers.push(resolve)),
    })
    button('Check again')!.click()
    await pass()
    dispose()
    answers[0]!(pending)
    await pass()
    const before = calls.link
    await pass(30_000)
    expect(calls.link).toBe(before)
  })

  test('a check the provider refused says so, and the webhook can be entered again', async () => {
    const { calls, save } = await checking({
      link: async () => ({ ...pending, checkFailure: 'WEBHOOK_REFUSED' }),
    })
    await pass(3_000)
    expect(document.body.textContent).toContain(
      'Not delivered: the provider refused it; check the routine webhook'
    )
    expect(document.body.textContent).not.toContain('Waiting for the Bot')
    button('Change webhook')!.click()
    await pass()
    await save()
    expect(calls.saved).toHaveLength(2)
  })

  test('the Bot sets itself up from one message, or every step is done by hand', async () => {
    const { grokSetupPrompt, GROK_ROUTINE_PROMPT } =
      await import('../../src/external-agent-connect')
    await checking({ link: async () => ({ ...pending, checkFailure: 'WEBHOOK_REFUSED' }) })
    // The refused check brings the setup back.
    await pass(3_000)
    button('Change webhook')!.click()
    await pass()
    const prompt = grokSetupPrompt('https://adea.test/mcp')
    expect(values()).toEqual([prompt, 'xat_key'])
    expect(prompt).toContain('https://adea.test/mcp')
    expect(prompt).toContain('Create a routine named ADEA with a webhook trigger')
    expect(prompt).not.toContain('xat_')
    expect(steps()).toEqual([
      'Send this to your Bot',
      'Give it the connection key',
      'Paste the routine’s webhook',
      'Check the connection',
    ])
    const url = document.querySelector<HTMLInputElement>('form [name=url]')!
    url.value = 'https://grok.test/hook'
    button('Manual setup')!.click()
    await pass()
    expect(values()).toEqual([
      'ADEA',
      'https://adea.test/mcp',
      'Authorization',
      'Bearer xat_key',
      GROK_ROUTINE_PROMPT,
    ])
    expect(steps()).toEqual([
      'Add ADEA to Grok',
      'Create the routine',
      'Paste the routine’s webhook',
      'Check the connection',
    ])
    // What was pasted stays when the way is switched.
    expect(document.querySelector<HTMLInputElement>('form [name=url]')!.value).toBe(
      'https://grok.test/hook'
    )
  })

  test('the routine key can be pasted as the whole header Grok copies', async () => {
    const { calls, save } = await checking({
      link: async () => ({ ...pending, checkFailure: 'WEBHOOK_REFUSED' }),
    })
    for (const pasted of ['Authorization: Bearer routine-key', ' Bearer routine-key ']) {
      await pass(3_000)
      button('Change webhook')!.click()
      await pass()
      await save(pasted)
    }
    expect(calls.saved).toEqual(
      Array.from({ length: 3 }, () => ({ url: 'https://grok.test/hook', key: 'routine-key' }))
    )
  })

  test('a link removed elsewhere stops waiting', async () => {
    await checking({ link: async () => ({ ...pending, state: 'revoked' }) })
    await pass(3_000)
    expect(document.body.textContent).toContain('This agent was unlinked. Connect it again.')
    expect(document.body.textContent).not.toContain('Waiting for the Bot')
  })
})
