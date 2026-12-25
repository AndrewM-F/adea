// The person sends, then opens another conversation (or closes the thread) before the answer is
// in. The message still goes to the conversation it was written in, and once it is there its draft
// is gone, so it never waits to be sent a second time.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentSummary, ChannelSummary, MessageSummary } from '@adea-ai/types'
import type { ComponentProps } from 'solid-js'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { workspaceStore } = await import('@adea-ai/state')
const { ConversationSurface } = await import('../../src/conversation-surface')
const { until } = await import('./until')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  for (const key of Object.keys(workspaceStore.getState().drafts))
    workspaceStore.getState().setDraft(key, '')
})
afterAll(() => GlobalRegistrator.unregister())

type SurfaceProps = ComponentProps<typeof ConversationSurface>

const workspaceId = 'w-switch'
const stamp = '2026-12-20T10:00:00.000Z'
const lead = {
  id: 'agent-lead',
  workspaceId,
  name: 'Octy',
  lifecycleState: 'active',
  isWorkspaceLead: true,
  profile: { id: 'p', state: 'available', version: '1' },
} as unknown as AgentSummary
const channel = (id: string) =>
  ({
    createdAt: stamp,
    id,
    kind: 'direct_agent',
    agentId: lead.id,
    lifecycleState: 'active',
    participants: [],
    title: id,
    updatedAt: stamp,
    version: 1,
    visibility: 'private',
    workspaceId,
  }) as unknown as ChannelSummary
const message = (channelId: string, id: string, sequence: number, bodyText: string) =>
  ({
    id,
    workspaceId,
    channelId,
    bodyText,
    artifactIds: [],
    mentions: [],
    deleted: false,
    sender: { kind: 'user', userId: 'current-user' },
    sequence,
    version: 1,
    createdAt: stamp,
    updatedAt: stamp,
  }) as MessageSummary
const runningTurn = {
  schemaVersion: 'adea-lead-turn/v1',
  intentId: 'intent-first',
  messageId: 'm-c-a',
  state: 'running',
  availability: 'available',
  dispatchId: `dispatch_${'a'.repeat(32)}`,
}

/** A promise the test settles, and whether anything waits on it. */
function gate() {
  const { promise: opened, resolve } = Promise.withResolvers<void>()
  const state = { reached: false }
  return {
    state,
    open: () => resolve(),
    pass: async () => {
      state.reached = true
      await opened
    },
  }
}

function mount(
  gates: Readonly<{
    steer?: () => Promise<void>
    models?: () => Promise<void>
    post?: () => Promise<void>
  }>,
  extra: Partial<SurfaceProps> = {}
) {
  const posted: { channelId: string; bodyText: string }[] = []
  const prepared: string[] = []
  const client = {
    listMessages: async (_workspaceId: string, channelId: string) => ({
      messages: [message(channelId, `m-${channelId}`, 1, 'Plan the launch')],
    }),
    createMessage: async (
      _workspaceId: string,
      channelId: string,
      body: { bodyText: string; leadTurn?: boolean }
    ) => {
      posted.push({ channelId, bodyText: body.bodyText })
      const created = message(channelId, `m-new-${posted.length}`, 2, body.bodyText)
      await gates.post?.()
      return {
        message: created,
        ...(body.leadTurn
          ? { leadTurn: { intentId: `intent-${channelId}`, messageId: created.id } }
          : {}),
      }
    },
    prepareLeadTurn: async (_workspaceId: string, intentId: string) => {
      prepared.push(intentId)
      return { leadTurn: { ...runningTurn, intentId, state: 'prepared', dispatchId: undefined } }
    },
    messageLeadTurn: async () => {
      await gates.steer?.()
      return { outcome: 'delivered' }
    },
    listModelConnections: async () => {
      await gates.models?.()
      throw new Error('unreadable')
    },
    getChannelLeadTurn: async (_workspaceId: string, channelId: string) => ({
      leadTurn: gates.steer && channelId === 'c-a' ? runningTurn : null,
    }),
    getLeadTurnStatus: async () => ({ leadTurn: runningTurn }),
    getLeadTurnProgress: async () => ({ events: [], cursor: 0 }),
    getModelSelectionFunding: async () => ({ funding: { state: 'unavailable' } }),
    localAgentPort: () => undefined,
  }
  const store = workspaceStore.getState()
  const [shown, setShown] = createSignal('c-a')
  const [thread, setThread] = createSignal<string | null>(null)
  // Holds the drafts as the workspace shell does.
  const [drafts, setDrafts] = createSignal<Readonly<Record<string, string>>>({})
  const refresh = () => setDrafts({ ...workspaceStore.getState().drafts })
  const write = (key: string, value: string) => {
    store.setDraft(key, value)
    flush()
    refresh()
  }
  dispose = render(
    () => (
      <QueryClientProvider client={new QueryClient()}>
        <ConversationSurface
          agents={[lead]}
          artifacts={[]}
          channel={channel(shown())}
          client={client as never}
          draft={drafts()[shown()] ?? ''}
          onDraftChange={(value) => write(shown(), value)}
          onOpenTask={() => undefined}
          onMarkRead={async () => undefined}
          onMarkThreadRead={async () => undefined}
          onMarkThreadUnread={async () => undefined}
          onThreadDraftChange={(value) => write(`thread:${thread()}`, value)}
          onThreadChange={setThread}
          searchTargetMessageId={null}
          tasks={[]}
          threadDraft={drafts()[`thread:${thread()}`] ?? ''}
          threadRootMessageId={thread()}
          workspaceId={workspaceId}
          {...extra}
        />
      </QueryClientProvider>
    ),
    document.body
  )
  return {
    posted,
    prepared,
    show: (id: string) => {
      setShown(id)
      flush()
    },
    openThread: (id: string | null) => {
      setThread(id)
      flush()
    },
    write: (key: string, value: string) => {
      write(key, value)
      flush()
    },
    draft: (key: string) => workspaceStore.getState().drafts[key] ?? '',
    field: (id: string) => document.querySelector<HTMLTextAreaElement>(`[id="composer-${id}"]`),
    submit: (id: string) =>
      document
        .querySelector(`[id="composer-${id}"]`)!
        .closest('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
  }
}

const transcript = () => document.querySelector('[data-conventional-transcript]')?.textContent ?? ''
const loaded = () => until(() => transcript().includes('Plan the launch'), 'the transcript')

test('a follow-up the running turn took is posted where it was written', async () => {
  const steer = gate()
  const view = mount({ steer: steer.pass })
  await loaded()
  view.write('c-a', 'Use the blue palette')
  // The controls read the running turn on their own; until then a send would be a turn of its own.
  await until(
    () => document.querySelector('section[aria-label="Workspace lead turn"]') !== null,
    'the running turn'
  )
  await new Promise((resolve) => setTimeout(resolve, 50))
  view.submit('c-a')
  await until(() => steer.state.reached, 'the follow-up to reach the run')
  view.show('c-b')
  steer.open()
  await until(() => view.posted.length === 1, 'the post')
  expect(view.posted).toEqual([{ channelId: 'c-a', bodyText: 'Use the blue palette' }])
  await until(() => view.draft('c-a') === '', 'the sent draft to clear')
})

test('a message still being prepared goes to its conversation after the person opens another', async () => {
  const models = gate()
  const view = mount({ models: models.pass })
  await loaded()
  view.write('c-a', 'Write the brief')
  view.write('c-b', 'Write the brief too')
  view.submit('c-a')
  await until(() => models.state.reached, 'the send to read the models')
  view.show('c-b')
  models.open()
  await until(() => view.posted.length === 1, 'the post')
  expect(view.posted).toEqual([{ channelId: 'c-a', bodyText: 'Write the brief' }])
  await until(() => view.draft('c-a') === '', 'the sent draft to clear')
  expect(view.draft('c-b')).toBe('Write the brief too')
  // Nothing on screen prepares A's turn now, so the send does.
  expect(view.prepared).toEqual(['intent-c-a'])
})

test('a turn sent as the person leaves for another page is still prepared', async () => {
  const post = gate()
  const view = mount({ post: post.pass })
  await loaded()
  view.write('c-a', 'Write the brief')
  view.submit('c-a')
  await until(() => view.posted.length === 1, 'the post')
  dispose?.()
  dispose = undefined
  post.open()
  await until(() => view.prepared.length > 0, 'the turn to be prepared')
  expect(view.prepared).toEqual(['intent-c-a'])
  expect(view.draft('c-a')).toBe('')
})

test('text written in the conversation since the send stays', async () => {
  const post = gate()
  const view = mount({ post: post.pass })
  await loaded()
  view.write('c-a', 'Write the brief')
  view.submit('c-a')
  await until(() => view.posted.length === 1, 'the post')
  view.show('c-b')
  view.write('c-a', 'And the summary')
  post.open()
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(view.draft('c-a')).toBe('And the summary')
})

test('an opening message confirmed after the person opened another conversation is settled, not restored', async () => {
  const post = gate()
  const settled: string[] = []
  const failed: string[] = []
  const view = mount(
    { post: post.pass },
    {
      initialSubmission: {
        channelId: 'c-a',
        submission: {
          artifactIds: [],
          bodyText: 'First words',
          idempotencyKey: 'open-1',
          mentions: [],
        },
      },
      onSubmissionSettled: (channelId) => settled.push(channelId),
      onInitialSubmissionFailed: (channelId) => failed.push(channelId),
    }
  )
  await until(() => view.posted.length === 1, 'the opening post')
  view.show('c-b')
  post.open()
  await until(() => settled.length + failed.length > 0, 'the outcome')
  expect({ settled, failed }).toEqual({ settled: ['c-a'], failed: [] })
})

test('a reply confirmed after its thread was closed leaves no draft behind', async () => {
  const post = gate()
  const view = mount({ post: post.pass })
  await loaded()
  view.openThread('m-c-a')
  await until(() => view.field('thread-m-c-a') !== null, 'the thread composer')
  view.write('thread:m-c-a', 'Agreed')
  view.submit('thread-m-c-a')
  await until(() => view.posted.length === 1, 'the reply')
  view.openThread(null)
  post.open()
  await until(() => view.draft('thread:m-c-a') === '', 'the sent reply to leave the draft')
})
