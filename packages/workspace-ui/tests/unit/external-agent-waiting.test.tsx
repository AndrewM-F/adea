// The end of a chat with an agent that lives with a provider, while its answer is awaited.
import { afterAll, afterEach, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { ApiExternalAgentDeliveryStatus } from '@adea-ai/api-client'
import type { AgentSummary, ChannelSummary, OpenedMessage } from '@adea-ai/types'
import type { ExternalAgentWaiting } from '../../src/external-agent-waiting'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { ConversationSurface } = await import('../../src/conversation-surface')
const { ExternalAgentWaitingRow } = await import('../../src/external-agent-waiting')
const { promisesSettled, until } = await import('./until')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  jest.useRealTimers()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const at = '2026-12-29T07:00:00.000Z'
const agent = {
  id: 'agent-grok',
  name: 'Scout',
  lifecycleState: 'active',
  profile: { state: 'available' },
  runsLeadTurns: true,
  workspaceId: 'w-external-waiting',
  external: { provider: 'grok_bot', state: 'ready', webhookSet: true, sharedContext: true },
} as unknown as AgentSummary
const row = () => document.querySelector<HTMLElement>('[data-slot="agent-progress"]')

function mountRow(phase: ExternalAgentWaiting['phase']) {
  jest.useFakeTimers()
  jest.setSystemTime(new Date(at))
  const [shown, setShown] = createSignal(phase)
  dispose = render(
    () => <ExternalAgentWaitingRow name={agent.name} phase={shown()} since={at} />,
    document.body
  )
  return (next: ExternalAgentWaiting['phase']) => {
    setShown(next)
    flush()
  }
}
const pass = (ms: number) => {
  jest.advanceTimersByTime(ms)
  flush()
}

test('once the message is there, the lines take turns from the first one', () => {
  const setPhase = mountRow('sending')
  expect(row()?.textContent).toContain('Sending your message…')
  pass(7_000)
  setPhase('sent')
  expect(row()?.textContent).toContain('Thinking…')
  pass(5_000)
  expect(row()?.textContent).toContain('Working on it…')
  expect(row()?.textContent).toContain('12s')
})

test('after half an hour the icon rests and one line stays', () => {
  mountRow('sent')
  pass(30 * 60_000)
  const line = 'No answer yet. If Scout replies, it shows here.'
  expect(row()?.textContent).toContain(line)
  expect(row()?.querySelector('.workspace-agent-progress--still')).not.toBeNull()
  pass(5_000)
  expect(row()?.textContent).toContain(line)
})

const channel = {
  agentId: agent.id,
  createdAt: at,
  id: 'c1',
  kind: 'direct_agent',
  lifecycleState: 'active',
  participants: [],
  title: 'Scout',
  updatedAt: at,
  version: 1,
  visibility: 'workspace',
  workspaceId: 'w-external-waiting',
} as unknown as ChannelSummary
const message = (sequence: number, extra: Partial<OpenedMessage> = {}): OpenedMessage => ({
  artifactIds: [],
  bodyText: `Message ${sequence}`,
  channelId: channel.id,
  createdAt: at,
  deleted: false,
  id: `m${sequence}`,
  mentions: [],
  sender: { kind: 'user', userId: 'me' },
  sequence,
  updatedAt: at,
  version: 1,
  workspaceId: channel.workspaceId,
  ...extra,
})

const noop = () => undefined
const settled = async () => undefined

test('a chat shows the wait below the messages until the answer is there', async () => {
  const stored = [message(1)]
  const delivery: ApiExternalAgentDeliveryStatus = {
    messageId: 'm1',
    state: 'sent',
    failureCode: null,
    late: false,
  }
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  dispose = render(
    () => (
      <QueryClientProvider client={queryClient}>
        <ConversationSurface
          agents={[agent]}
          artifacts={[]}
          channel={channel}
          client={
            {
              // It still reads sent: the answer reached the chat before the next look at it.
              channelExternalDeliveries: async () => ({ deliveries: [delivery] }),
              listMessages: async () => ({ messages: [...stored] }),
            } as never
          }
          currentUserId="me"
          draft=""
          onDraftChange={noop}
          onOpenTask={noop}
          onMarkRead={settled}
          onMarkThreadRead={settled}
          onMarkThreadUnread={settled}
          onThreadDraftChange={noop}
          onThreadChange={noop}
          searchTargetMessageId={null}
          tasks={[]}
          threadDraft=""
          threadRootMessageId={null}
          workspaceId={channel.workspaceId}
        />
      </QueryClientProvider>
    ),
    document.body
  )
  await until(() => row() !== null, 'the wait')
  const asked = document.querySelector('[data-message-id="m1"]')!
  expect(asked.compareDocumentPosition(row()!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
  expect(row()?.closest('[aria-live]')?.getAttribute('aria-live')).toBe('off')

  stored.push(
    message(2, {
      bodyText: 'Here it is',
      replyToMessageId: 'm1',
      sender: { kind: 'agent', agentId: agent.id },
    })
  )
  await queryClient.refetchQueries({ queryKey: ['workspaces', channel.workspaceId] })
  await promisesSettled()
  await until(() => document.querySelector('[data-message-id="m2"]') !== null, 'the answer')
  expect(row()).toBeNull()
})

for (const provider of ['grok_bot', 'openai_dot'] as const) {
  test(`cloud-workspace ${provider} chat without runsLeadTurns shows progress indicator and history rail`, async () => {
    const cloudAgent = {
      id: `agent-${provider}`,
      name: provider === 'grok_bot' ? 'Grok Bot' : 'OpenAI dot',
      lifecycleState: 'active',
      profile: { state: 'available' },
      workspaceId: 'w-external-waiting',
      external: { provider, state: 'ready', webhookSet: true, sharedContext: true },
    } as unknown as AgentSummary
    const cloudChannel = {
      ...channel,
      id: `c-${provider}`,
      agentId: cloudAgent.id,
      title: cloudAgent.name,
    } as unknown as ChannelSummary
    const stored = [
      message(1, { channelId: cloudChannel.id, bodyText: 'First question' }),
      message(2, {
        channelId: cloudChannel.id,
        bodyText: 'First answer',
        replyToMessageId: 'm1',
        sender: { kind: 'agent', agentId: cloudAgent.id },
      }),
      message(3, { channelId: cloudChannel.id, bodyText: 'Second question' }),
    ]
    const delivery: ApiExternalAgentDeliveryStatus = {
      messageId: 'm3',
      state: 'sent',
      failureCode: null,
      late: false,
    }
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    dispose = render(
      () => (
        <QueryClientProvider client={queryClient}>
          <ConversationSurface
            agents={[cloudAgent]}
            artifacts={[]}
            channel={cloudChannel}
            client={
              {
                channelExternalDeliveries: async () => ({ deliveries: [delivery] }),
                listMessages: async () => ({ messages: [...stored] }),
              } as never
            }
            currentUserId="me"
            draft=""
            onDraftChange={noop}
            onOpenTask={noop}
            onMarkRead={settled}
            onMarkThreadRead={settled}
            onMarkThreadUnread={settled}
            onThreadDraftChange={noop}
            onThreadChange={noop}
            searchTargetMessageId={null}
            tasks={[]}
            threadDraft=""
            threadRootMessageId={null}
            workspaceId={cloudChannel.workspaceId}
          />
        </QueryClientProvider>
      ),
      document.body
    )
    await until(() => row() !== null, 'external agent progress indicator')
    expect(row()?.querySelector(`[data-external-agent-mark="${provider}"]`)).not.toBeNull()
    expect(document.querySelector('header [role="status"]')?.textContent).toBe('Working')
    const railLines = document.querySelectorAll('[data-chat-history-rail] [data-chat-history-line]')
    expect(railLines.length).toBe(2)
  })
}

test('external agent chat shows centered chat skeleton and Opening status while messages load', async () => {
  const grokAgent = {
    id: 'agent-grok-loading',
    name: 'Grok Bot',
    lifecycleState: 'active',
    profile: { state: 'available' },
    workspaceId: 'w-external-waiting',
    external: { provider: 'grok_bot', state: 'ready', webhookSet: true, sharedContext: true },
  } as unknown as AgentSummary
  const grokChannel = {
    ...channel,
    id: 'c-grok-loading',
    agentId: grokAgent.id,
    title: grokAgent.name,
  } as unknown as ChannelSummary
  let resolveMessages!: (value: { messages: OpenedMessage[] }) => void
  const pendingMessages = new Promise<{ messages: OpenedMessage[] }>((resolve) => {
    resolveMessages = resolve
  })
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  dispose = render(
    () => (
      <QueryClientProvider client={queryClient}>
        <ConversationSurface
          agents={[grokAgent]}
          artifacts={[]}
          channel={grokChannel}
          client={
            {
              channelExternalDeliveries: async () => ({ deliveries: [] }),
              listMessages: () => pendingMessages,
            } as never
          }
          currentUserId="me"
          draft=""
          onDraftChange={noop}
          onOpenTask={noop}
          onMarkRead={settled}
          onMarkThreadRead={settled}
          onMarkThreadUnread={settled}
          onThreadDraftChange={noop}
          onThreadChange={noop}
          searchTargetMessageId={null}
          tasks={[]}
          threadDraft=""
          threadRootMessageId={null}
          workspaceId={grokChannel.workspaceId}
        />
      </QueryClientProvider>
    ),
    document.body
  )
  const skeleton = document.querySelector<HTMLElement>(
    '[data-slot="loading-skeleton"][data-shape="chat"]'
  )
  expect(skeleton).not.toBeNull()
  expect(document.querySelector('header [role="status"]')?.textContent).toBe('Opening')
  resolveMessages({ messages: [] })
  await until(
    () => document.querySelector('[data-slot="loading-skeleton"]') === null,
    'skeleton cleared'
  )
})
