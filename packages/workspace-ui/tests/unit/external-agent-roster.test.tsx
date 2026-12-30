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
  connector: async () => {
    throw new Error('unused')
  },
  renewConnector: async () => {
    throw new Error('unused')
  },
  remove: async () => {
    throw new Error('unused')
  },
}

const refused = async () => {
  throw new Error('external_agent_key_unavailable')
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
  test('the dot sets up what it can from one message, or every step is done by hand', async () => {
    const { ExternalAgentConnectDialog, DOT_SUBSCRIBE_PROMPT, dotSetupPrompt } =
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
    await until(() => button('Manual setup') !== undefined)
    expect(asked).toEqual([{ provider: 'openai_dot', label: 'OpenAI dot' }])
    const url = 'https://adea.test/api/mcp/external-agents'
    const key = `xat_${'k'.repeat(43)}`
    const prompt = dotSetupPrompt(url)
    expect(values()).toEqual([prompt, key])
    expect(prompt).toContain(url)
    expect(prompt).toContain(DOT_SUBSCRIBE_PROMPT)
    expect(prompt).not.toContain('xat_')
    expect(steps()).toEqual([
      'Send this to your dot',
      'Sign in with the connection key',
      'Check the connection',
    ])
    button('Manual setup')!.click()
    await until(() => steps().length === 4, 'the steps by hand')
    expect(values()).toEqual(['ADEA', url, key, DOT_SUBSCRIBE_PROMPT])
    expect(steps()).toEqual([
      'Add ADEA to ChatGPT',
      'Sign in with the connection key',
      'Subscribe your dot',
      'Check the connection',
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
    await until(() => button('Manual setup') !== undefined)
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
  [...document.querySelectorAll('[role=dialog] ol > li')].map(
    (step) => step.querySelector('p')!.textContent
  )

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
            connector: async () => ({ url: 'https://adea.test/mcp', token: 'xat_key' }),
            renewConnector: refused,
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
      'Not delivered: the provider refused it (401/403); check the routine webhook and key'
    )
    expect(document.body.textContent).not.toContain('Waiting for the Bot')
    button('Change webhook')!.click()
    await pass()
    await save()
    expect(calls.saved).toHaveLength(2)
  })

  test('a 404 webhook shows a clear error, a slow check hints at connector sign-in, and ready links can run Test connection', async () => {
    let state: Link = { ...pending, checkFailure: 'WEBHOOK_NOT_FOUND' }
    await checking({
      link: async () => state,
      ping: async () => {
        state = { ...pending, checkFailure: null }
        return state
      },
    })
    await pass(3_000)
    expect(document.body.textContent).toContain('the routine webhook URL was not found (404)')

    // Re-test: after 20s waiting, hint that the connector may not be signed in.
    button('Check again')!.click()
    await pass(21_000)
    expect(document.body.textContent).toContain('Make sure the ADEA connector is signed in')

    // Once answered, shows Connected with round-trip time and offers Test connection.
    state = { ...pending, state: 'ready', checkFailure: null }
    await pass(3_000)
    expect(document.body.textContent).toContain('Connected. The Bot answered through ADEA in ')
    expect(button('Test connection')).not.toBeNull()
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
    for (const setupPrompt of [prompt, GROK_ROUTINE_PROMPT]) {
      expect(setupPrompt).toContain(
        'forward every attachment to the main conversation with WakeParent exactly as given (name, mimeType, sizeBytes, url)'
      )
      expect(setupPrompt).toContain(
        'The main conversation downloads each url right away because the links expire after 15 minutes.'
      )
      expect(setupPrompt).toContain('Attachments without a url remain name/type only.')
      expect(setupPrompt).not.toContain('those are file names only')
    }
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

  test('the key stays there to copy until the Bot answers, and so does the way back', async () => {
    let state: 'pending' | 'ready' = 'pending'
    await checking({ link: async () => ({ ...pending, state }) })
    expect(values()).toEqual(['xat_key'])
    expect(button('Change webhook')).toBeDefined()
    state = 'ready'
    await pass(3_000)
    expect(document.body.textContent).toContain('Connected.')
    expect(values()).toEqual([])
    expect(button('Change webhook')).toBeUndefined()
  })

  test('a link removed elsewhere stops waiting', async () => {
    await checking({ link: async () => ({ ...pending, state: 'revoked' }) })
    await pass(3_000)
    expect(document.body.textContent).toContain('This agent was unlinked. Connect it again.')
    expect(document.body.textContent).not.toContain('Waiting for the Bot')
  })
})

describe('finishing the setup of an agent that still waits', () => {
  const link = {
    agentId: grok.id,
    provider: 'grok_bot' as const,
    state: 'pending' as 'pending' | 'ready',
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
  const connector = { url: 'https://adea.test/mcp', token: 'xat_kept' }
  const finish = async (over: Partial<typeof service> | object) => {
    const made: unknown[] = []
    const removed: string[] = []
    mount(true, [grok, octy], {
      ...service,
      link: async () => link,
      connector: async () => connector,
      connect: async (input: unknown) => {
        made.push(input)
        return {
          agent: { ...grok, id: 'agent-new' },
          link: { ...link, agentId: 'agent-new', webhookSet: false },
          connector: { ...connector, token: 'xat_new' },
        }
      },
      saveWebhook: async () => ({ ...link, agentId: 'agent-new' }),
      remove: async (agentId: string) => void removed.push(agentId),
      ...over,
    })
    await until(() => named('Finish setup') !== undefined, 'the waiting card')
    named('Finish setup')!.click()
    return { made, removed }
  }

  test('shows the kept key again and links nothing; closing leaves the agent', async () => {
    const { made, removed } = await finish({})
    await until(() => values().includes('xat_kept'), 'the key')
    expect(document.body.textContent).toContain('Waiting for the Bot to answer a check')
    named('Change webhook')!.click()
    await until(() => named('Cancel') !== undefined, 'the setup')
    named('Cancel')!.click()
    await until(() => document.querySelector('form [name=url]') === null, 'the sheet to close')
    expect(made).toEqual([])
    expect(removed).toEqual([])
  })

  test('without its webhook it opens on the steps', async () => {
    await finish({ link: async () => ({ ...link, webhookSet: false }) })
    await until(() => values().includes('xat_kept'), 'the key')
    expect(steps()).toHaveLength(4)
  })

  test('one that answered meanwhile reads connected', async () => {
    await finish({ link: async () => ({ ...link, state: 'ready' }) })
    await until(() => document.body.textContent!.includes('Connected. The Bot'), 'the answer')
  })

  test('a key this computer does not hold is replaced by a new one, for the same agent', async () => {
    let renewals = 0
    const { made, removed } = await finish({
      connector: refused,
      link: async () => ({ ...link, webhookSet: false }),
      renewConnector: async () => {
        renewals += 1
        if (renewals === 1) throw new Error('relay_unavailable')
        return { ...connector, token: 'xat_new' }
      },
    })
    await until(() => named('Get a new key') !== undefined, 'the offer')
    expect(renewals).toBe(0)
    named('Get a new key')!.click()
    await promisesSettled()
    await until(() => !named('Get a new key')!.disabled, 'the refusal')
    named('Get a new key')!.click()
    await until(() => values().includes('xat_new'), 'the new key')
    expect(steps()).toHaveLength(4)
    named('Cancel')!.click()
    await promisesSettled()
    expect(made).toEqual([])
    expect(removed).toEqual([])
  })

  test('one connected on another computer is finished there', async () => {
    await finish({ link: refused })
    await until(() => document.body.textContent!.includes('Finish its setup there.'), 'the reason')
    expect(named('Get a new key')).toBeUndefined()
  })

  test('where nothing here can link one, the card offers the chat', async () => {
    mount(false, [grok])
    await until(() => named('Open chat') !== undefined)
    expect(named('Finish setup')).toBeUndefined()
  })
})

const openNew = async () => {
  const removed: string[] = []
  mount(true, [octy], {
    ...service,
    connect: async () => ({
      agent: grok,
      link: { agentId: grok.id, provider: 'grok_bot', state: 'pending', webhookSet: false },
      connector: { url: 'https://adea.test/mcp', token: 'xat_new' },
    }),
    remove: async (agentId: string) => void removed.push(agentId),
  } as never)
  await until(() => button('Connect') !== undefined, 'the card')
  button('Connect')!.click()
  await until(() => values().includes('xat_new'), 'the key')
  return removed
}

describe('closing the sheet of a new link', () => {
  test('takes it back, unless its key was copied: a Bot may be signed in with it', async () => {
    const removed = await openNew()
    named('Cancel')!.click()
    await until(() => removed.length > 0, 'the link to be taken back')
    expect(removed).toEqual([grok.id])
    for (const dispose of mounted.splice(0)) dispose()
    document.body.innerHTML = ''

    const written = spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined)
    const kept = await openNew()
    document.querySelector<HTMLButtonElement>('[aria-label="Copy Connection key"]')!.click()
    named('Cancel')!.click()
    await promisesSettled()
    expect(kept).toEqual([])
    written.mockRestore()
  })
})

const section = () => document.querySelector<HTMLElement>('[data-slot=agent-connection-key]')

const field = () => section()!.querySelector<HTMLInputElement>('input')

describe('the connection key in a linked agent’s settings', () => {
  const connected: AgentSummary = { ...grok, external: { ...grok.external!, state: 'ready' } }
  const link = { agentId: grok.id, provider: 'grok_bot' as const, state: 'ready', webhookSet: true }
  const connector = { url: 'https://adea.test/mcp', token: 'xat_kept' }
  const customize = async (over: object, agent = connected) => {
    mount(true, [agent], {
      ...service,
      link: async () => link,
      connector: async () => connector,
      ...over,
    } as never)
    const label = `Customize ${agent.name}`
    const edit = () => document.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)
    await until(() => edit() !== null, 'the card')
    edit()!.click()
  }

  test('is there once connected: hidden until asked for, and copied without showing it', async () => {
    await customize({})
    await until(() => section() !== null, 'the key')
    expect(field()!.type).toBe('password')
    const written = spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined)
    section()!.querySelector<HTMLButtonElement>('[aria-label="Copy Connection key"]')!.click()
    expect(written).toHaveBeenCalledWith('xat_kept')
    written.mockRestore()
    expect(field()!.type).toBe('password')
    section()!.querySelector<HTMLButtonElement>('[aria-label="Show Connection key"]')!.click()
    await until(() => field()!.type === 'text', 'the key to show')
    expect(field()!.value).toBe('xat_kept')
  })

  test('where it is not kept, a new one is asked for only once confirmed', async () => {
    let renewals = 0
    await customize({
      connector: refused,
      renewConnector: async () => {
        renewals += 1
        return { ...connector, token: 'xat_new' }
      },
    })
    await until(() => section() !== null, 'the section')
    expect(section()!.textContent).toContain('This computer doesn’t have the key.')
    named('Get a new key')!.click()
    await until(() => document.querySelector('[role=alertdialog]') !== null, 'the question')
    expect(document.body.textContent).toContain('is signed out until you sign it in')
    expect(renewals).toBe(0)
    const answers = document.querySelectorAll<HTMLButtonElement>('[role=alertdialog] button')
    ;[...answers].find((entry) => entry.textContent!.includes('Get a new key'))!.click()
    await until(() => field()?.value === 'xat_new', 'the new key')
    expect(renewals).toBe(1)
  })

  test('on another computer it says where the key is', async () => {
    await customize({ link: refused })
    await until(() => section() !== null, 'the section')
    expect(section()!.textContent).toContain('on the computer where this agent was connected')
    expect(named('Get a new key')).toBeUndefined()
  })

  test('an agent that lives here has none', async () => {
    await customize({}, { ...octy, isWorkspaceLead: false })
    await until(() => document.querySelector('[role=dialog]') !== null, 'the dialog')
    await promisesSettled()
    expect(section()).toBeNull()
  })
})

describe('the name an agent has with its provider', () => {
  const ready: AgentSummary = { ...grok, external: { ...grok.external!, state: 'ready' } }
  const customize = async (reportedName: string | null) => {
    const link = { agentId: grok.id, provider: 'grok_bot', state: 'ready', webhookSet: true }
    const calls: string[] = []
    const root = mount(true, [ready], {
      ...service,
      ping: async () => {
        calls.push('ping')
        return link
      },
      link: async () => {
        calls.push('link')
        return { ...link, reportedName }
      },
    })
    await until(() => cards(root).length > 0)
    root.querySelector<HTMLButtonElement>('[aria-label="Customize Research Bot"]')!.click()
    await until(() => named('Use its Grok Bot name') !== undefined, 'the button')
    // The connection key's section reads the link too, when the dialog opens.
    await until(() => calls.length === 1, 'the key section to read the link')
    calls.length = 0
    named('Use its Grok Bot name')!.click()
    await until(() => calls.length === 2, 'the answer to be read')
    await until(() => named('Use its Grok Bot name') !== undefined, 'the button to come back')
    expect(calls).toEqual(['ping', 'link'])
    return document.querySelector<HTMLInputElement>('input[name="name"]')!.value
  }

  test('Customize puts it in the Name field, to be saved', async () => {
    expect(await customize('Scout')).toBe('Scout')
  })

  test('an agent that gives none keeps the name typed here', async () => {
    expect(await customize(null)).toBe('Research Bot')
  })
})
