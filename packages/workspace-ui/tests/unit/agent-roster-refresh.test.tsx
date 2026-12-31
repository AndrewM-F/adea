// A roster refresh returns fresh Agent objects with the same fields. Keyed rows must not reproject
// every card for an unchanged answer, but a changed field must still reach its row in place.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { AgentRoster } = await import('../../src/agent-roster')

const mounted: (() => void)[] = []
afterEach(() => {
  for (const dispose of mounted.splice(0)) dispose()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const AGENT_COUNT = 1000

function makeAgent(index: number): AgentSummary {
  const external = index % 100 === 99
  return {
    createdAt: '2026-12-14T00:00:00.000Z',
    id: `agent-${index}`,
    isWorkspaceLead: index === 0,
    lifecycleState: 'active',
    name: `Agent ${index}`,
    presentationMetadata: {},
    profile: { id: 'pfv_profile', state: 'available', version: 'pfv_1' },
    revision: index % 17,
    roleSummary: `Lane ${index}`,
    updatedAt: '2026-12-14T00:00:00.000Z',
    workspaceId: 'workspace-1',
    ...(external
      ? {
          external: {
            provider: 'grok_bot' as const,
            state: 'pending' as const,
            webhookSet: true,
            sharedContext: true,
          },
        }
      : {}),
  }
}

const fixture = Array.from({ length: AGENT_COUNT }, (_, index) => makeAgent(index))
const cloneAgent = (agent: AgentSummary): AgentSummary => ({
  ...agent,
  presentationMetadata: { ...agent.presentationMetadata },
  profile: { ...agent.profile },
  ...(agent.external ? { external: { ...agent.external } } : {}),
})
const cloneAgents = () => fixture.map(cloneAgent)

function countingList(list: readonly AgentSummary[]) {
  let indexReads = 0
  let scanCalls = 0
  const proxy = new Proxy(list as AgentSummary[], {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && /^\d+$/.test(prop)) indexReads += 1
      if (prop === 'filter' || prop === 'flatMap' || prop === 'map') scanCalls += 1
      return Reflect.get(target, prop, receiver)
    },
  })
  return {
    proxy,
    reset: () => {
      indexReads = 0
      scanCalls = 0
    },
    indexReads: () => indexReads,
    scanCalls: () => scanCalls,
  }
}

const noop = async () => undefined
const cards = (root: HTMLElement) => [
  ...root.querySelectorAll<HTMLElement>('.conventional-agent-grid > [role="article"]'),
]

test('a 1,000-agent roster projects a refresh in one list pass and keeps unchanged cards', async () => {
  const [agents, setAgents] = createSignal<readonly AgentSummary[]>([])
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const root = document.createElement('div')
  document.body.append(root)
  mounted.push(
    render(
      () => (
        <QueryClientProvider client={queryClient}>
          <AgentRoster
            agents={agents()}
            busy={false}
            onArchive={noop}
            onCreate={noop}
            onMessage={noop}
            onNewConversation={noop}
            onUpdate={noop}
            projects={[]}
          />
        </QueryClientProvider>
      ),
      root
    )
  )
  mounted.push(() => queryClient.clear())

  const first = countingList(cloneAgents())
  setAgents(first.proxy)
  flush()
  expect(cards(root)).toHaveLength(AGENT_COUNT + 2)
  expect(cards(root)[0]?.getAttribute('aria-labelledby')).toBe('agent-card-agent-0')
  expect(cards(root)[AGENT_COUNT - 10]?.getAttribute('aria-labelledby')).toBe('agent-card-agent-99')
  expect(
    cards(root)
      .slice(-2)
      .map((card) => card.getAttribute('aria-labelledby'))
  ).toEqual(['external-provider-card-grok_bot', 'external-provider-card-openai_dot'])

  const firstCard = cards(root)[0]!
  const firstAction = firstCard.querySelector<HTMLButtonElement>(
    'button[aria-label="Customize Agent 0"]'
  )!
  const connect = root.querySelector<HTMLButtonElement>('button[aria-label="Connect Grok Bot"]')!
  firstAction.focus()

  // An unchanged answer from the server still has fresh objects and arrays.
  const unchanged = countingList(cloneAgents())
  setAgents(unchanged.proxy)
  flush()
  expect(unchanged.indexReads()).toBe(AGENT_COUNT)
  expect(unchanged.scanCalls()).toBe(0)
  expect(cards(root)[0]).toBe(firstCard)
  expect(root.querySelector('button[aria-label="Connect Grok Bot"]')).toBe(connect)
  expect(document.activeElement).toBe(firstAction)

  // One status change updates that card's row in place without remounting it.
  const statusChanged = cloneAgents()
  const target = statusChanged[Math.floor(AGENT_COUNT / 2)]!
  statusChanged[Math.floor(AGENT_COUNT / 2)] = {
    ...target,
    profile: { ...target.profile, state: 'unavailable' },
  }
  const changed = countingList(statusChanged)
  const targetCard = cards(root).find(
    (card) => card.getAttribute('aria-labelledby') === `agent-card-${target.id}`
  )!
  const otherCard = cards(root)[1]!
  const otherText = otherCard.textContent
  setAgents(changed.proxy)
  flush()
  expect(changed.indexReads()).toBe(AGENT_COUNT)
  expect(changed.scanCalls()).toBe(0)
  expect(targetCard.textContent).toContain('Profile unavailable')
  expect(
    cards(root).find((card) => card.getAttribute('aria-labelledby') === `agent-card-${target.id}`)
  ).toBe(targetCard)
  expect(cards(root)[1]).toBe(otherCard)
  expect(cards(root)[1]?.textContent).toBe(otherText)
}, 15_000)
