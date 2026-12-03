import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { ChannelSummary } from '@adea-ai/types'

GlobalRegistrator.register()

// The transcript's scroll-follow reset observes the scroller afresh each time it runs, so the
// number of ResizeObservers created counts the resets.
let observersCreated = 0
const NativeResizeObserver = globalThis.ResizeObserver
globalThis.ResizeObserver = class extends NativeResizeObserver {
  constructor(callback: ResizeObserverCallback) {
    super(callback)
    observersCreated += 1
  }
}

const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { ConversationSurface } = await import('../../src/conversation-surface')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  globalThis.ResizeObserver = NativeResizeObserver
  await GlobalRegistrator.unregister()
})

const { promisesSettled, until } = await import('./until')

const noop = () => undefined
const settled = async () => undefined

const channel = (id: string, version: number) =>
  ({
    createdAt: '2026-08-30T12:00:00.000Z',
    id,
    kind: 'project',
    lifecycleState: 'active',
    participants: [],
    title: `Channel ${id}`,
    updatedAt: `2026-08-30T12:00:0${version}.000Z`,
    version,
    visibility: 'workspace',
    workspaceId: 'w',
  }) as unknown as ChannelSummary

test('a refetched copy of the open channel does not reset the transcript; a switch does', async () => {
  const client = {
    listMessages: async () => ({ messages: [] }),
  } as never
  const [open, setOpen] = createSignal(channel('c1', 1))
  const queryClient = new QueryClient()
  dispose = render(
    () => (
      <QueryClientProvider client={queryClient}>
        <ConversationSurface
          agents={[]}
          artifacts={[]}
          channel={open()}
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
  await until(() => observersCreated > 0, 'the transcript to start following its scroller')
  await promisesSettled()
  const transcript = document.querySelector('[data-conventional-transcript]')
  expect(transcript).not.toBeNull()
  const afterMount = observersCreated

  // The channel list refetches after every message and hands over a new copy of the open channel.
  setOpen(channel('c1', 2))
  setOpen(channel('c1', 3))
  await promisesSettled()
  expect(observersCreated).toBe(afterMount)
  expect(transcript?.isConnected).toBe(true)

  setOpen(channel('c2', 1))
  await until(() => observersCreated > afterMount, 'the reset for the other channel')
})

const markReadButton = () =>
  document.querySelector<HTMLButtonElement>('button[aria-label="Mark conversation read"]')

test('Mark read is disabled, Already read, while the conversation is read', async () => {
  const client = { listMessages: async () => ({ messages: [] }) } as never
  const [unread, setUnread] = createSignal<boolean | undefined>(false)
  const queryClient = new QueryClient()
  dispose = render(
    () => (
      <QueryClientProvider client={queryClient}>
        <ConversationSurface
          agents={[]}
          artifacts={[]}
          channel={channel('c1', 1)}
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
          unread={unread()}
          workspaceId="w"
        />
      </QueryClientProvider>
    ),
    document.body
  )
  await until(() => markReadButton() !== null, 'the Mark read button')
  expect(markReadButton()?.dataset.conversationReadState).toBe('read')
  expect(markReadButton()?.getAttribute('aria-disabled')).toBe('true')
  setUnread(true)
  await promisesSettled()
  expect(markReadButton()?.dataset.conversationReadState).toBe('unread')
  expect(document.querySelector('button[aria-label="Mark conversation unread"]')).toBeNull()
})
