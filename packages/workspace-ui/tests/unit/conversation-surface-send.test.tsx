// A message sent while the conversation's history is not (or no longer) loaded.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { ChannelSummary, OpenedMessage } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { ConversationSurface } = await import('../../src/conversation-surface')
const { promisesSettled, until } = await import('./until')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const at = '2026-08-30T12:00:00.000Z'
const channel = {
  createdAt: at,
  id: 'c1',
  kind: 'project',
  lifecycleState: 'active',
  participants: [],
  title: 'Launch',
  updatedAt: at,
  version: 1,
  visibility: 'workspace',
  workspaceId: 'w-send-history',
} as unknown as ChannelSummary

const message = (sequence: number): OpenedMessage => ({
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
})

const noop = () => undefined
const settled = async () => undefined
const PAGE = 100
const rows = () => [...document.querySelectorAll<HTMLElement>('[data-message-id]')]
const oldestShown = () => Number(rows()[0]?.dataset.messageId?.slice(1))
const earlier = () =>
  [...document.querySelectorAll('button')].find((button) =>
    /earlier/i.test(button.textContent ?? '')
  )

test('a message sent while the history could not be read does not hide the older history', async () => {
  const stored = Array.from({ length: 250 }, (_, index) => message(index + 1))
  let readable = false
  const client = {
    createMessage: async () => {
      const sent = message(stored.length + 1)
      stored.push(sent)
      return { message: sent }
    },
    listMessages: async () => {
      if (!readable) throw new Error('unavailable')
      const page = stored.slice(-PAGE)
      return { messages: page, nextBeforeSequence: page[0]!.sequence }
    },
  }
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  dispose = render(() => {
    const [draft, setDraft] = createSignal('Plan the launch')
    return (
      <QueryClientProvider client={queryClient}>
        <ConversationSurface
          agents={[]}
          artifacts={[]}
          channel={channel}
          client={client as never}
          draft={draft()}
          onDraftChange={setDraft}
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
    )
  }, document.body)
  await until(() => document.querySelector('form') !== null, 'the composer')
  await promisesSettled()
  document
    .querySelector('form')!
    .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await until(() => rows().some((row) => row.dataset.messageId === 'm251'), 'the sent message')

  // The next read works: the newest page, with 151 older messages before it.
  readable = true
  await queryClient.refetchQueries({ queryKey: ['workspaces', channel.workspaceId] })
  await until(() => rows().length > 1, 'the history')
  // Every loaded row is mounted before older history is asked for.
  while (oldestShown() > stored.length - PAGE + 1) {
    const before = oldestShown()
    await until(() => earlier() !== undefined, `the earlier control at ${before}`)
    earlier()!.click()
    await until(() => oldestShown() < before, `rows before ${before}`)
  }
  // Everything loaded is shown, and the 151 older messages can still be asked for.
  await until(() => earlier() !== undefined, 'the control for the older history')
  expect(oldestShown()).toBe(152)
})

test('a message that had arrived before a restart is not said to be unsent, and leaves the field', async () => {
  const { ApiClientError } = await import('@adea-ai/api-client')
  let sends = 0
  const [draft, setDraft] = createSignal('Plan the launch')
  const client = {
    // Sealed anew after the restart, so the server only says that it has this key.
    createMessage: async () => {
      sends += 1
      throw new ApiClientError('Message idempotency conflict', 409, 'conversation_conflict')
    },
    listMessages: async () => ({ messages: [message(1)], nextBeforeSequence: null }),
  }
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  dispose = render(
    () => (
      <QueryClientProvider client={queryClient}>
        <ConversationSurface
          agents={[]}
          artifacts={[]}
          channel={channel}
          client={client as never}
          draft={draft()}
          onDraftChange={setDraft}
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
  await until(() => document.querySelector('form') !== null, 'the composer')
  await promisesSettled()
  document
    .querySelector('form')!
    .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await until(() => draft() === '', 'the empty field')
  expect(sends).toBe(1)
  expect(document.body.textContent).not.toContain('Not sent')
})
