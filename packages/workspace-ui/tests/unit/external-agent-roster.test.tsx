// #387: an agent that lives with a provider shows where it lives and how far its link got, its chat
// says what became of a message (sent is never answered), and Connect agent appears only where this
// machine can link one.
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
const service = {
  connect: async () => {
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
  test('its card names the provider, the link state and the shared memory, not a profile', async () => {
    const root = mount(true)
    await until(() => root.textContent?.includes('Research Bot') ?? false)
    expect(root.textContent).toContain('Grok Bot')
    expect(root.textContent).toContain('Waiting for its first answer')
    expect(root.textContent).toContain('Shares one memory across chats')
    expect(root.textContent).not.toContain('Profile')
    expect(
      [...root.querySelectorAll('button')].some((b) => b.textContent?.trim() === 'Connect agent')
    ).toBe(true)
  })

  test('Connect agent is offered only where this machine can link one', async () => {
    const root = mount(false)
    await until(() => root.textContent?.includes('Research Bot') ?? false)
    expect(
      [...root.querySelectorAll('button')].some((b) => b.textContent?.trim() === 'Connect agent')
    ).toBe(false)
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

  test('a linked provider drops its card and its agent follows ADEA agents', async () => {
    const root = mount(true, [grok, octy])
    await until(() => cards(root).length === 3)
    expect(cards(root).map((card) => card.querySelector('[role="heading"]')?.textContent)).toEqual([
      'Octy',
      'Research Bot',
      'OpenAI dot',
    ])
  })

  test('no provider cards where this machine cannot link one', async () => {
    const root = mount(false, [octy])
    await until(() => root.textContent?.includes('Octy') ?? false)
    expect(cards(root)).toHaveLength(1)
  })

  test('Connect on a card opens the sheet on that provider', async () => {
    const root = mount(true, [octy])
    await until(() => cards(root).length === 3)
    const connect = root.querySelector<HTMLButtonElement>('button[aria-label="Connect OpenAI dot"]')
    connect?.click()
    await until(() =>
      [...document.querySelectorAll('button')].some((b) => b.textContent?.trim() === 'Connect dot')
    )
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
            onClose={() => undefined}
            onConnected={() => undefined}
            onOpenChat={() => undefined}
          />
        ),
        root
      )
    )
    await until(() => document.body.textContent?.includes('OpenAI dot') ?? false)
    const dot = [...document.querySelectorAll<HTMLElement>('[role="radio"]')].find((radio) =>
      document
        .getElementById(radio.getAttribute('aria-describedby') ?? '')
        ?.textContent?.includes('A dot in ChatGPT')
    )!
    dot.click()
    await until(() =>
      [...document.querySelectorAll('button')].some((b) => b.textContent?.includes('Connect dot'))
    )
    const name = document.querySelector<HTMLInputElement>('input[name="label"]')!
    name.value = 'My dot'
    name.dispatchEvent(new Event('input', { bubbles: true }))
    const submit = [...document.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Connect dot')
    )!
    submit.click()
    await until(() => document.body.textContent?.includes('Plugin URL') ?? false)
    expect(asked).toEqual([{ provider: 'openai_dot', label: 'My dot' }])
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
})
