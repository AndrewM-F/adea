// Andrew, Dec 4: the lead turn's status card above the Agent composer ran wider than the input, and
// the "Couldn't load models" line under it started left of the input. The input box sits in the
// design system's composer frame (centred, at most 56rem, 1rem in), while those rows sat in the
// pane's full gutter. Both now take the box's own frame, so their edges match it at every width.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentSummary, ChannelSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { ConversationSurface } = await import('../../src/conversation-surface')
const { MessageComposer } = await import('../../src/message-composer')
const { CHAT_INPUT_FRAME_CLASS } = await import('@adea-ai/dev-view/chat/chat-input')
const { until } = await import('./until')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const frameTokens = CHAT_INPUT_FRAME_CLASS.split(' ')
const hasFrame = (element: Element | null | undefined) =>
  Boolean(element) && frameTokens.every((token) => element?.classList.contains(token))

/** The nearest ancestor that sets the composer frame's width: the box's container for this row. */
const frameOf = (element: Element | null) => {
  let current = element?.parentElement ?? null
  while (current && !current.classList.contains('max-w-4xl')) current = current.parentElement
  return current
}

test('the input box is laid out in the shared composer frame', () => {
  dispose = render(
    () => (
      <MessageComposer
        agents={[]}
        artifacts={[]}
        channelId="channel-1"
        draft=""
        onDraftChange={() => {}}
        onSubmit={async () => undefined}
        footer={<p data-testid="footer">Couldn’t load models.</p>}
      />
    ),
    document.body
  )
  const box = document.querySelector('[data-slot="chat-composer"]')
  // If the design system changes the box's frame, this names the drift instead of a misaligned row.
  expect(hasFrame(box)).toBe(true)
  const footerFrame = frameOf(document.querySelector('[data-testid="footer"]'))
  expect(footerFrame?.getAttribute('data-slot')).toBe('chat-input-footer')
  expect(footerFrame?.className).toBe(CHAT_INPUT_FRAME_CLASS)
})

const lead = {
  id: 'octy',
  workspaceId: 'w',
  name: 'Octy',
  lifecycleState: 'active',
  isWorkspaceLead: true,
  profile: { state: 'available' },
} as unknown as AgentSummary

const leadChannel = {
  createdAt: '2026-12-04T12:00:00.000Z',
  id: 'c1',
  kind: 'direct_agent',
  agentId: 'octy',
  lifecycleState: 'active',
  participants: [],
  title: 'Octy',
  updatedAt: '2026-12-04T12:00:00.000Z',
  version: 1,
  visibility: 'workspace',
  workspaceId: 'w',
} as unknown as ChannelSummary

const noop = () => undefined
const settled = async () => undefined
const card = () => document.querySelector('section[aria-label="Workspace lead turn"]')
const setupLine = () => document.querySelector('[data-model-setup]')

test('the lead turn card and the model setup line share the input box’s frame', async () => {
  // Every read but the transcript fails, as on a Mac whose agent host does not answer.
  const failure = Object.assign(new Error('unavailable'), { status: 500 })
  const client = new Proxy(
    // No local agent port: the browser path, which reads through the failing methods below.
    { listMessages: async () => ({ messages: [] }), localAgentPort: () => undefined },
    {
      get: (target, key) => {
        // Not a promise or an iterator: only named methods answer.
        if (typeof key !== 'string' || key === 'then') return undefined
        return key in target
          ? target[key as keyof typeof target]
          : async () => Promise.reject(failure)
      },
    }
  ) as never
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  dispose = render(
    () => (
      <QueryClientProvider client={queryClient}>
        <ConversationSurface
          agents={[lead]}
          artifacts={[]}
          channel={leadChannel}
          client={client}
          draft=""
          onDraftChange={noop}
          onOpenDetails={noop}
          onOpenSearch={noop}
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
          workspaceId="w"
        />
      </QueryClientProvider>
    ),
    document.body
  )
  await until(() => card() !== null && setupLine() !== null, 'the lead turn card and setup line')
  expect(setupLine()?.textContent).toContain('Couldn’t load models.')

  const box = document.querySelector('[data-slot="chat-composer"]')
  expect(hasFrame(box)).toBe(true)
  // The card fills its frame: no margin of its own pulls it in or out of the box's edges.
  expect(card()?.className).not.toMatch(/(^|\s)-?m[xse]-/)
  const cardFrame = frameOf(card())
  expect(cardFrame?.getAttribute('data-slot')).toBe('composer-notices')
  expect(cardFrame?.className).toBe(CHAT_INPUT_FRAME_CLASS)
  // The frames are siblings in one composer slot, so equal classes mean equal edges.
  expect(cardFrame?.parentElement).toBe(
    document.querySelector('section[aria-label="Message composer"]')?.parentElement ?? null
  )
  const lineFrame = frameOf(setupLine())
  expect(lineFrame?.getAttribute('data-slot')).toBe('chat-input-footer')
  expect(lineFrame?.className).toBe(CHAT_INPUT_FRAME_CLASS)
})
