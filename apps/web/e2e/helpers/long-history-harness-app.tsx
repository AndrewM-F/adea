import './harness.css'
import { AgentHqApiClient } from '@adea-ai/api-client'
import type { ChannelSummary } from '@adea-ai/types'
import { render } from '@solidjs/web'
import { QueryClient, QueryClientProvider } from '@tanstack/solid-query'
import { createSignal } from 'solid-js'

import { ConversationSurface } from '../../../../packages/workspace-ui/src/conversation-surface'

// A conversation of 600 messages whose second newest has a thread of 250 replies, served in pages.
const NOW = '2026-12-25T00:00:00.000Z'
const channel = {
  createdAt: NOW,
  id: 'channel',
  kind: 'project',
  lifecycleState: 'active',
  participants: [],
  title: 'Long history',
  updatedAt: NOW,
  version: 1,
  visibility: 'workspace',
  workspaceId: 'workspace',
} as unknown as ChannelSummary
const message = (id: string, sequence: number, threadRootMessageId?: string) => ({
  artifactIds: [],
  // Rows of different heights: one that was never drawn has only a guessed height.
  bodyText: `${id}. ${'Readable words. '.repeat((sequence % 5) * 6 + 2)}`,
  channelId: channel.id,
  createdAt: NOW,
  deleted: false,
  id,
  mentions: [],
  sender: { kind: 'user', userId: sequence % 2 ? 'me' : 'someone' },
  sequence,
  threadRootMessageId,
  updatedAt: NOW,
  version: 1,
  workspaceId: channel.workspaceId,
})
const roots = Array.from({ length: 600 }, (_, index) => message(`row-${index + 1}`, index + 1))
const replies = Array.from({ length: 250 }, (_, index) =>
  message(`reply-${index + 1}`, index + 1001, 'row-599')
)

const client = new AgentHqApiClient({
  baseUrl: '/api',
  fetchImpl: async () => Response.json({}, { status: 404 }),
})
Object.assign(client, {
  listMessages: async (
    _workspaceId: string,
    _channelId: string,
    options: { beforeSequence?: number; limit: number; threadRootMessageId?: string }
  ) => {
    const { beforeSequence = Infinity, limit, threadRootMessageId } = options
    const all = (threadRootMessageId ? replies : roots).filter(
      ({ sequence }) => sequence < beforeSequence
    )
    const messages = all.slice(-limit)
    return {
      messages,
      ...(all.length > limit ? { nextBeforeSequence: messages[0]!.sequence } : {}),
    }
  },
})

const nothing = () => undefined
const done = async () => undefined
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })

function App() {
  const [target, setTarget] = createSignal<string | null>(null)
  const [thread, setThread] = createSignal<string | null>(null)
  Object.assign(window, { openHit: setTarget, openThread: setThread })
  return (
    <QueryClientProvider client={queryClient}>
      <main class="h-dvh">
        <ConversationSurface
          agents={[]}
          artifacts={[]}
          channel={channel}
          client={client}
          currentUserId="me"
          draft=""
          onDraftChange={nothing}
          onMarkRead={done}
          onMarkThreadRead={done}
          onMarkThreadUnread={done}
          onOpenTask={nothing}
          onThreadChange={setThread}
          onThreadDraftChange={nothing}
          searchTargetMessageId={target()}
          tasks={[]}
          threadDraft=""
          threadRootMessageId={thread()}
          workspaceId={channel.workspaceId}
        />
      </main>
    </QueryClientProvider>
  )
}

render(() => <App />, document.querySelector('#harness-root')!)
