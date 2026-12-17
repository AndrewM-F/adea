// #387: an agent that lives with a provider shows where it lives and how far its link got, its chat
// says what became of a message (sent is never answered), and providers are connected from their own
// cards, not from a header button.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { AgentRoster } = await import('../../src/agent-roster')
const { externalDeliveryText } = await import('../../src/external-agent-labels')
const { until } = await import('./until')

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
  unlink: async () => {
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

function mount(withService: boolean, agents: readonly AgentSummary[] = [grok]) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const root = document.createElement('div')
  document.body.append(root)
  mounted.push(
    render(
      () => (
        <QueryClientProvider client={queryClient}>
          <AgentRoster
            agents={agents}
            busy={false}
            onArchive={noop}
            onCreate={noop}
            onMessage={noop}
            onNewConversation={noop}
            onUpdate={noop}
            projects={[]}
            {...(withService ? { externalAgents: service } : {})}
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

  test('where this machine cannot link one (signed in), the cards stay and Connect says why', async () => {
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
    expect(document.body.textContent).toContain("Adea's server never sees the message")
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
      unlink: async (agentId: string) => {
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
})
