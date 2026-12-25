import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { ChannelSummary, OpenedMessage } from '@adea-ai/types'

GlobalRegistrator.register()

// The transcript's scroll-follow reset observes the scroller afresh each time it runs, so the
// number of ResizeObservers created counts the resets.
let observersCreated = 0
const resizeCallbacks = new Set<ResizeObserverCallback>()
const NativeResizeObserver = globalThis.ResizeObserver
globalThis.ResizeObserver = class extends NativeResizeObserver {
  constructor(callback: ResizeObserverCallback) {
    super(callback)
    observersCreated += 1
    resizeCallbacks.add(callback)
  }
}

const { clearRecordedToasts, recordedTitles } = await import('./toast-recorder')
const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { ConversationSurface } = await import('../../src/conversation-surface')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  clearRecordedToasts()
  document.body.innerHTML = ''
})
afterAll(async () => {
  globalThis.ResizeObserver = NativeResizeObserver
  await GlobalRegistrator.unregister()
})

const { promisesSettled, until } = await import('./until')

const noop = () => undefined
const settled = async () => undefined
const refused = async () => {
  throw new Error('unavailable')
}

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

const markThread = () =>
  document.querySelector<HTMLButtonElement>('button[aria-label="Mark thread unread"]')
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

test('a read mark the server refuses is told, for the conversation and for a thread', async () => {
  const root = {
    artifactIds: [],
    bodyText: 'Hello',
    channelId: 'c1',
    createdAt: '2026-08-30T12:00:00.000Z',
    deleted: false,
    id: 'm1',
    mentions: [],
    sender: { kind: 'user', userId: 'someone' },
    sequence: 1,
    updatedAt: '2026-08-30T12:00:00.000Z',
    version: 1,
    workspaceId: 'w',
  }
  const client = {
    listMessages: async (_workspace: string, _channel: string, query?: object) => ({
      messages: query && 'threadRootMessageId' in query ? [] : [root],
    }),
  } as never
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
          onOpenTask={noop}
          onMarkRead={refused}
          onMarkThreadRead={settled}
          onMarkThreadUnread={refused}
          onThreadDraftChange={noop}
          onThreadChange={noop}
          searchTargetMessageId={null}
          tasks={[]}
          threadDraft=""
          threadRootMessageId="m1"
          unread
          workspaceId="w"
        />
      </QueryClientProvider>
    ),
    document.body
  )
  await until(
    () => markReadButton()?.getAttribute('aria-disabled') !== 'true' && markReadButton() !== null,
    'the Mark read button'
  )
  markReadButton()!.click()
  await until(
    () => recordedTitles().includes('The conversation could not be marked read.'),
    'the read failure'
  )
  await until(() => markThread() !== null, 'the thread')
  markThread()!.click()
  await until(
    () => recordedTitles().includes('The thread could not be marked unread.'),
    'the unread failure'
  )
})

const message = (channelId: string, sequence: number) => ({
  artifactIds: [],
  bodyText: `Message ${sequence}`,
  channelId,
  createdAt: '2026-08-30T12:00:00.000Z',
  deleted: false,
  id: `${channelId}-${sequence}`,
  mentions: [],
  sender: { kind: 'agent', agentId: 'a' },
  sequence,
  updatedAt: '2026-08-30T12:00:00.000Z',
  version: 1,
  workspaceId: 'w',
})

test('switching marks a conversation read only by its own messages', async () => {
  const marks: [string, number][] = []
  let answerOther: (() => void) | undefined
  const client = {
    listMessages: (_workspaceId: string, channelId: string) =>
      channelId === 'long'
        ? Promise.resolve({ messages: [message('long', 40)] })
        : new Promise((resolve) => {
            answerOther = () => resolve({ messages: [message('other', 7)] })
          }),
  } as never
  const [open, setOpen] = createSignal(channel('long', 1))
  const queryClient = new QueryClient()
  document.hasFocus = () => true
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
          onMarkRead={async (sequence) => {
            marks.push([open().id, sequence])
          }}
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
  await until(() => marks.length > 0, 'the open conversation to be marked read')
  expect(marks).toEqual([['long', 40]])
  setOpen(channel('other', 1))
  await until(() => answerOther !== undefined, 'the other conversation to load')
  await promisesSettled()
  // Nothing of the other conversation is on screen yet, so nothing of it is read.
  expect(marks).toEqual([['long', 40]])
  answerOther!()
  await until(() => marks.length > 1, 'the other conversation to be marked read')
  expect(marks).toEqual([
    ['long', 40],
    ['other', 7],
  ])
})

const markThreadUnreadButton = () =>
  document.querySelector('button[aria-label="Mark thread unread"]')

test('a thread offers Mark thread unread only where the mark can be kept', async () => {
  const replies = { ...message('c1', 2), threadRootMessageId: 'c1-1' }
  for (const local of [true, false]) {
    const client = {
      hasLocalAgent: () => local,
      listMessages: async (
        _workspaceId: string,
        _channelId: string,
        options?: { threadRootMessageId?: string }
      ) => ({ messages: options?.threadRootMessageId ? [replies] : [message('c1', 1)] }),
    } as never
    dispose = render(
      () => (
        <QueryClientProvider client={new QueryClient()}>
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
            threadRootMessageId="c1-1"
            workspaceId="w"
          />
        </QueryClientProvider>
      ),
      document.body
    )
    await until(() => document.body.textContent!.includes('Message 2'), 'the reply')
    expect(markThreadUnreadButton() !== null).toBe(!local)
    dispose()
    dispose = undefined
  }
})

const openedMessage = (sequence: number) =>
  ({
    artifactIds: [],
    bodyText: `Message ${sequence}`,
    channelId: 'c-newest',
    createdAt: '2026-08-30T12:00:00.000Z',
    deleted: false,
    id: `m${sequence}`,
    mentions: [],
    sender: { kind: 'user', userId: 'u' },
    sequence,
    updatedAt: '2026-08-30T12:00:00.000Z',
    version: 1,
    workspaceId: 'w',
  }) as unknown as OpenedMessage

const rows = () => document.querySelectorAll('[role="log"] [data-message-id]').length
const resized = () => {
  for (const callback of resizeCallbacks) callback([], {} as ResizeObserver)
}

test('rows above are dropped only while the view is at the end, so following is not lost', async () => {
  let newest = 60
  const client = {
    listMessages: async () => ({
      messages: Array.from({ length: newest }, (_, index) => openedMessage(index + 1)),
    }),
  } as never
  const queryClient = new QueryClient()
  dispose = render(
    () => (
      <QueryClientProvider client={queryClient}>
        <ConversationSurface
          agents={[]}
          artifacts={[]}
          channel={channel('c-newest', 1)}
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
  await until(() => rows() > 0, 'the transcript rows')
  const opened = rows()
  const view = document.querySelector<HTMLElement>('[data-conventional-transcript]')!
  const layout = { scrollHeight: 2000, clientHeight: 400, scrollTop: 1600 }
  for (const key of ['scrollHeight', 'clientHeight', 'scrollTop'] as const)
    Object.defineProperty(view, key, {
      configurable: true,
      get: () => layout[key],
      set: (value: number) => {
        layout[key] = value
      },
    })
  const frames: FrameRequestCallback[] = []
  const nativeFrame = globalThis.requestAnimationFrame
  globalThis.requestAnimationFrame = (callback) => frames.push(callback)
  const runFrames = () => {
    for (const frame of frames.splice(0)) frame(0)
  }
  const grow = (height: number) => {
    layout.scrollHeight = height
  }
  try {
    newest = 100
    void queryClient.invalidateQueries()
    await until(() => rows() === opened + 40, 'the rows that arrived')
    grow(4000)
    resized()
    expect(layout.scrollTop).toBe(3600)
    // Another row takes its height before the frame that trims: the view is not at the end yet.
    grow(4090)
    runFrames()
    await promisesSettled()
    expect(rows()).toBe(opened + 40)
    // The scroller pins it, and the trim follows.
    resized()
    expect(layout.scrollTop).toBe(3690)
    runFrames()
    await until(() => rows() === opened, 'the rows above to be dropped')
  } finally {
    globalThis.requestAnimationFrame = nativeFrame
  }
})
