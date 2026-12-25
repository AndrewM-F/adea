// A message typed while earlier ones still wait for a network goes behind them.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { ChannelSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { ConversationSurface } = await import('../../src/conversation-surface')

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 20))
const noop = () => undefined
const settled = async () => undefined
const channel = {
  createdAt: '2026-11-27T21:00:00.000Z',
  id: 'c-one',
  kind: 'direct',
  lifecycleState: 'active',
  participants: [],
  title: 'One',
  updatedAt: '2026-11-27T21:00:00.000Z',
  version: 1,
  visibility: 'private',
  workspaceId: 'w-hold',
} as unknown as ChannelSummary

test('a host that holds a typed message gets it instead of the server', async () => {
  const posted: string[] = []
  const held: string[] = []
  let holds = true
  const [draft, setDraft] = createSignal('Second')
  const client = {
    listMessages: async () => ({ messages: [] }),
    createMessage: async (_workspace: string, _channel: string, body: { bodyText: string }) => {
      posted.push(body.bodyText)
      throw new Error('No server')
    },
    getChannelLeadTurn: async () => ({ leadTurn: null }),
    localAgentPort: noop,
    hasLocalAgent: () => false,
  }
  const dispose = render(
    () => (
      <QueryClientProvider client={new QueryClient()}>
        <ConversationSurface
          agents={[]}
          artifacts={[]}
          channel={channel}
          client={client as never}
          draft={draft()}
          onDraftChange={setDraft}
          onHoldSubmission={async ({ submission }) => {
            if (holds) held.push(submission.bodyText)
            return holds
          }}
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
          workspaceId="w-hold"
        />
      </QueryClientProvider>
    ),
    document.body
  )
  const enter = async () => {
    document
      .querySelector('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await settle()
  }
  for (let turn = 0; turn < 50 && !document.querySelector('form'); turn += 1) await settle()
  await enter()
  expect({ held, posted, draft: draft() }).toEqual({ held: ['Second'], posted: [], draft: '' })
  holds = false
  setDraft('Third')
  await settle()
  await enter()
  expect({ held, posted }).toEqual({ held: ['Second'], posted: ['Third'] })
  dispose()
})
