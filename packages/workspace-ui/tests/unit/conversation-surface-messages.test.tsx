// What the open conversation's transcript shows while its messages are read, sent and paged.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { ChannelSummary, OpenedMessage } from '@adea-ai/types'

import type { PrivateContentResolver } from '../../src/platform'

GlobalRegistrator.register()

const { clearRecordedToasts, recordedTitles } = await import('./toast-recorder')
const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { ConversationSurface } = await import('../../src/conversation-surface')
const { promisesSettled, until } = await import('./until')
const { chooseHeaderOption } = await import('./header-options')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  clearRecordedToasts()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const noop = () => undefined
const settled = async () => undefined

// The transcript cache outlives a surface, so each test names a workspace of its own.
let workspaces = 0
const workspace = () => `w-messages-${(workspaces += 1)}`

const channel = (id: string, workspaceId: string) =>
  ({
    createdAt: '2026-08-30T12:00:00.000Z',
    id,
    kind: 'project',
    lifecycleState: 'active',
    participants: [],
    title: `Channel ${id}`,
    updatedAt: '2026-08-30T12:00:00.000Z',
    version: 1,
    visibility: 'workspace',
    workspaceId,
  }) as unknown as ChannelSummary

const message = (
  target: ChannelSummary,
  sequence: number,
  extra: Partial<OpenedMessage> = {}
): OpenedMessage => ({
  artifactIds: [],
  bodyText: `Message ${sequence}`,
  channelId: target.id,
  createdAt: '2026-08-30T12:00:00.000Z',
  deleted: false,
  id: `${target.id}-m${sequence}`,
  mentions: [],
  sender: { kind: 'user', userId: 'me' },
  sequence,
  updatedAt: '2026-08-30T12:00:00.000Z',
  version: 1,
  workspaceId: target.workspaceId,
  ...extra,
})
const range = (target: ChannelSummary, from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => message(target, from + index))

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, reject, resolve }
}

function mount(
  client: object,
  first: ChannelSummary,
  options: Readonly<{
    currentUserId?: string
    onMarkRead?: (sequence: number) => Promise<void>
    onMarkThreadUnread?: () => Promise<void>
    privateContent?: PrivateContentResolver
    onMarkThreadRead?: (rootId: string, sequence: number) => Promise<void>
  }> = {}
) {
  const [open, setOpen] = createSignal(first)
  const [viewer, setViewer] = createSignal(options.currentUserId)
  const [draft, setDraft] = createSignal('')
  // Every pick counts, as in the shell.
  const [target, setTarget] = createSignal<string | null>(null, { equals: false })
  const [thread, setThread] = createSignal<string | null>(null)
  const [threadDraft, setThreadDraft] = createSignal('')
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  dispose = render(
    () => (
      <QueryClientProvider client={queryClient}>
        <ConversationSurface
          agents={[]}
          artifacts={[]}
          channel={open()}
          client={client as never}
          currentUserId={viewer()}
          draft={draft()}
          onDraftChange={setDraft}
          onOpenTask={noop}
          onMarkRead={options.onMarkRead ?? settled}
          onMarkThreadRead={options.onMarkThreadRead ?? settled}
          onMarkThreadUnread={options.onMarkThreadUnread ?? settled}
          onThreadDraftChange={setThreadDraft}
          onThreadChange={setThread}
          privateContent={options.privateContent}
          searchTargetMessageId={target()}
          tasks={[]}
          threadDraft={threadDraft()}
          threadRootMessageId={thread()}
          workspaceId={first.workspaceId}
        />
      </QueryClientProvider>
    ),
    document.body
  )
  const send = async (text: string) => {
    await until(() => document.querySelector('form') !== null, 'the composer')
    setDraft(text)
    await promisesSettled()
    document
      .querySelector('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await promisesSettled()
  }
  const refetch = () =>
    queryClient.refetchQueries({ queryKey: ['workspaces', first.workspaceId] }).then(noop)
  /** As the app reads again: only what is on screen. */
  const refetchShown = () =>
    queryClient
      .refetchQueries({ queryKey: ['workspaces', first.workspaceId], type: 'active' })
      .then(noop)
  return { refetch, refetchShown, send, setOpen, setTarget, setThread, setThreadDraft, setViewer }
}

const transcript = () => document.querySelector<HTMLElement>('[data-conventional-transcript]')!
const rows = () => [...transcript().querySelectorAll<HTMLElement>('[data-message-id]')]
const rowIds = () => rows().map((row) => row.dataset.messageId)
const focusedRow = () => (document.activeElement as HTMLElement | null)?.dataset.messageId
const shown = (text: string) => rows().filter((row) => row.textContent?.includes(text)).length

test('the first message of an empty conversation shows while it is sent', async () => {
  const open = channel('c1', workspace())
  const post = deferred<{ message: OpenedMessage }>()
  const stored: OpenedMessage[] = []
  const surface = mount(
    { createMessage: () => post.promise, listMessages: async () => ({ messages: [...stored] }) },
    open
  )
  await until(
    () => transcript()?.textContent?.includes('What should we work on?') === true,
    'the empty conversation'
  )
  await surface.send('Plan the launch')
  expect(shown('Plan the launch')).toBe(1)
  expect(transcript().textContent).not.toContain('What should we work on?')

  const created = message(open, 1, { bodyText: 'Plan the launch' })
  stored.push(created)
  post.resolve({ message: created })
  await until(() => rowIds().includes(created.id), 'the stored message')
  await promisesSettled()
  expect(shown('Plan the launch')).toBe(1)
})

test('a conversation that cannot be read shows its error alone, not loading as well', async () => {
  const open = channel('c1', workspace())
  mount(
    {
      listMessages: async () => {
        throw new Error('unavailable')
      },
    },
    open
  )
  await until(
    () =>
      [...transcript().querySelectorAll('button')].some((b) =>
        /retry|try again/i.test(b.textContent ?? '')
      ),
    'the error'
  )
  expect(transcript().querySelector('[aria-label="Loading messages"]')).toBeNull()
  expect(transcript().textContent).not.toContain('Loading messages')
})

test('a search hit is scrolled to once, not again for every message that arrives', async () => {
  const open = channel('c1', workspace())
  const stored = range(open, 1, 10)
  const surface = mount({ listMessages: async () => ({ messages: [...stored] }) }, open)
  await until(() => rowIds().length === 10, 'the transcript')
  let scrolls = 0
  const native = HTMLElement.prototype.scrollIntoView
  HTMLElement.prototype.scrollIntoView = () => {
    scrolls += 1
  }
  try {
    surface.setTarget('c1-m2')
    await until(() => scrolls > 0, 'the scroll to the hit')
    await new Promise((resolve) => setTimeout(resolve, 50))
    const landed = scrolls
    stored.push(message(open, 11))
    await surface.refetch()
    await until(() => rowIds().includes('c1-m11'), 'the new message')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(scrolls).toBe(landed)
    // Another hit in the same conversation is scrolled to.
    surface.setTarget('c1-m5')
    await until(() => scrolls > landed, 'the scroll to the next hit')
    await new Promise((resolve) => setTimeout(resolve, 50))
    // Choosing the same hit again goes back to it.
    const next = scrolls
    surface.setTarget(null)
    surface.setTarget('c1-m5')
    await until(() => scrolls > next, 'the second scroll to the same hit')
  } finally {
    HTMLElement.prototype.scrollIntoView = native
  }
})

test('a search hit takes the focus, unless the next message is being typed', async () => {
  const open = channel('c1', workspace())
  const surface = mount({ listMessages: async () => ({ messages: range(open, 1, 10) }) }, open)
  await until(() => rowIds().length === 10, 'the transcript')
  surface.setTarget('c1-m2')
  await until(() => focusedRow() === 'c1-m2', 'the focus on the hit')
  document.querySelector('textarea')!.focus()
  surface.setTarget('c1-m5')
  await until(
    () => document.querySelector('[data-highlighted] [data-message-id="c1-m5"]') !== null,
    'the next hit'
  )
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(document.activeElement === document.querySelector('textarea')).toBe(true)
})

test('switching conversations never marks one read up to the other’s newest message', async () => {
  const workspaceId = workspace()
  const first = channel('c1', workspaceId)
  const second = channel('c2', workspaceId)
  const stored = { c1: range(first, 90, 95), c2: range(second, 1, 5) }
  const marked: number[] = []
  const hasFocus = document.hasFocus
  document.hasFocus = () => true
  try {
    const surface = mount(
      {
        listMessages: async (_workspaceId: string, id: 'c1' | 'c2') => ({ messages: stored[id] }),
      },
      second,
      {
        onMarkRead: async (sequence) => {
          marked.push(sequence)
        },
      }
    )
    await until(() => marked.includes(5), 'the second conversation to be read')
    surface.setOpen(first)
    await until(() => marked.includes(95), 'the first conversation to be read')
    marked.length = 0
    surface.setOpen(second)
    await until(() => rowIds()[0] === 'c2-m1', 'the second conversation again')
    await promisesSettled()
    expect(marked.filter((sequence) => sequence !== 5)).toEqual([])
  } finally {
    document.hasFocus = hasFocus
  }
})

test('a message that arrives before its send is answered shows once', async () => {
  const open = channel('c1', workspace())
  const post = deferred<{ message: OpenedMessage }>()
  const stored = range(open, 1, 2)
  const surface = mount(
    { createMessage: () => post.promise, listMessages: async () => ({ messages: [...stored] }) },
    open
  )
  await until(() => rowIds().length === 2, 'the transcript')
  await surface.send('Ship it')
  expect(shown('Ship it')).toBe(1)
  // The event stream brings the stored copy while the request is still open.
  const created = message(open, 3, { bodyText: 'Ship it' })
  stored.push(created)
  await surface.refetch()
  await until(() => rowIds().includes(created.id), 'the stored copy')
  expect(shown('Ship it')).toBe(1)
  post.resolve({ message: created })
  await promisesSettled()
  expect(rowIds()).toEqual(['c1-m1', 'c1-m2', 'c1-m3'])
})

test('sending the same words again shows the new message while it is sent', async () => {
  const open = channel('c1', workspace())
  const post = deferred<{ message: OpenedMessage }>()
  const stored = [message(open, 1, { bodyText: 'Continue' })]
  const surface = mount(
    { createMessage: () => post.promise, listMessages: async () => ({ messages: [...stored] }) },
    open
  )
  await until(() => rowIds().length === 1, 'the transcript')
  await surface.send('Continue')
  expect(shown('Continue')).toBe(2)
})

/** A client whose conversation is read from `stored`, a page at a time, as the server reads it. */
const paged = (stored: readonly OpenedMessage[], before: () => void = noop) => ({
  listMessages: async (
    _workspaceId: string,
    _channelId: string,
    options: {
      beforeSequence?: number
      limit: number
      threadRootMessageId?: string
      tail?: boolean
    }
  ) => {
    if (options.beforeSequence !== undefined) before()
    const { beforeSequence, threadRootMessageId } = options
    const all = stored.filter(
      (entry) =>
        (beforeSequence === undefined || entry.sequence < beforeSequence) &&
        (!threadRootMessageId || entry.threadRootMessageId === threadRootMessageId)
    )
    if (!options.tail && beforeSequence === undefined) {
      const page = all.slice(0, options.limit)
      return all.length > page.length
        ? { messages: page, nextAfterSequence: page.at(-1)!.sequence }
        : { messages: page }
    }
    const page = all.slice(-options.limit)
    return all.length > page.length
      ? { messages: page, nextBeforeSequence: page[0]!.sequence }
      : { messages: page }
  },
})
const buttonNamed = (name: string) =>
  [...document.querySelectorAll('button')].find((button) => button.textContent?.trim() === name)

test('a conversation whose newest page is all thread replies does not read as empty', async () => {
  const open = channel('c1', workspace())
  const replies = range(open, 2, 120).map((entry) => ({ ...entry, threadRootMessageId: 'c1-m1' }))
  mount(paged([message(open, 1), ...replies]), open)
  await until(
    () => transcript()?.textContent?.includes('Load earlier messages') === true,
    'the control for older history'
  )
  expect(transcript().textContent).not.toContain('What should we work on?')
})

test('loading earlier messages goes past pages that hold only thread replies', async () => {
  const open = channel('c1', workspace())
  const replies = range(open, 41, 460).map((entry) => ({ ...entry, threadRootMessageId: 'c1-m1' }))
  let reads = 0
  mount(
    paged([...range(open, 1, 40), ...replies], () => {
      reads += 1
    }),
    open
  )
  await until(() => buttonNamed('Load earlier messages') !== undefined, 'the control')
  buttonNamed('Load earlier messages')!.click()
  await until(() => rowIds().includes('c1-m40'), 'the newest message')
  // It stops at the first page with a message to show.
  expect(reads).toBe(4)
})

/** A conversation of one message whose thread has filled every page since. */
const buried = (open: ChannelSummary, replies: number) => [
  message(open, 1),
  ...range(open, 2, replies + 1).map((entry) => ({ ...entry, threadRootMessageId: 'c1-m1' })),
]

test('leaving a conversation stops reading its earlier pages', async () => {
  const open = channel('c1', workspace())
  const source = paged(buried(open, 900))
  const held = deferred<void>()
  let reads = 0
  mount(
    {
      listMessages: async (...input: Parameters<typeof source.listMessages>) => {
        if (input[2].beforeSequence !== undefined) {
          reads += 1
          await held.promise
        }
        return source.listMessages(...input)
      },
    },
    open
  )
  await until(() => buttonNamed('Load earlier messages') !== undefined, 'the control')
  buttonNamed('Load earlier messages')!.click()
  await until(() => reads === 1, 'the first page')
  dispose!()
  dispose = undefined
  held.resolve()
  await frames()
  expect(reads).toBe(1)
})

test('looking for a hit that is gone reads a bounded number of pages of thread replies', async () => {
  const open = channel('c1', workspace())
  let reads = 0
  const surface = mount(
    paged(buried(open, 4_500), () => {
      reads += 1
    }),
    open
  )
  await until(() => buttonNamed('Load earlier messages') !== undefined, 'the control')
  surface.setTarget('gone')
  await until(() => reads >= 20, 'the pages')
  await new Promise((resolve) => setTimeout(resolve, 300))
  expect(reads).toBe(20)
})

test('a conversation holding only Octy’s suggested tasks reads like a new one', async () => {
  const open = channel('c1', workspace())
  const suggestion = message(open, 1, { sender: { kind: 'system', systemId: 'octy.suggestion' } })
  mount(paged([suggestion]), open)
  await until(
    () => transcript()?.textContent?.includes('What should we work on?') === true,
    'the opening question'
  )
})

const labels = () =>
  [...transcript().querySelectorAll('[data-message-id]')].map((row) =>
    row.getAttribute('aria-label')
  )

test('another member’s message does not read as the reader’s own', async () => {
  const open = channel('c1', workspace())
  const theirs = message(open, 1, { sender: { kind: 'user', userId: 'someone-else' } })
  const stored = [theirs, message(open, 2)]
  mount(paged(stored), open, { currentUserId: 'me' })
  await until(() => rowIds().length === 2, 'the messages')
  expect(labels()).toEqual(['Teammate', 'You'])

  // A workspace kept on this machine has one person, whatever id wrote the message.
  dispose?.()
  document.body.innerHTML = ''
  const local = channel('c1', workspace())
  mount(
    {
      ...paged(stored.map((entry) => ({ ...entry, workspaceId: local.workspaceId }))),
      hasLocalAgent: () => true,
    },
    local,
    {
      currentUserId: 'me',
    }
  )
  await until(() => rowIds().length === 2, 'the local messages')
  expect(labels()).toEqual(['You', 'You'])
})

test('older messages read before the key arrived open once it does', async () => {
  const open = channel('c1', workspace())
  let keyed = false
  const stored = range(open, 1, 250)
  const source = paged(stored)
  const surface = mount(
    {
      ...source,
      listMessages: async (...input: Parameters<typeof source.listMessages>) => {
        const page = await source.listMessages(...input)
        return {
          ...page,
          messages: page.messages.map((entry) => ({
            ...entry,
            bodySealed: { messageId: entry.id } as never,
            bodyText: keyed ? entry.bodyText : undefined,
          })),
        }
      },
    },
    open
  )
  await until(() => rowIds().length === 24, 'the newest rows')
  surface.setTarget('c1-m20')
  await until(() => rowIds().includes('c1-m20'), 'an old message')
  const old = () => transcript().querySelector('[data-message-id="c1-m20"]')!.textContent
  expect(old()).not.toContain('Message 20')
  keyed = true
  await surface.refetch()
  await until(() => old().includes('Message 20'), 'its text')
  expect(new Set(rowIds()).size).toBe(rowIds().length)
  await until(() => !transcript().textContent!.includes('Private content'), 'every other text')
  expect(transcript().querySelector('[aria-label="Opening private content"]')).toBeNull()
})

test('an older page that cannot be read says so and can be tried again', async () => {
  const open = channel('c1', workspace())
  const failures: string[] = []
  const stored = range(open, 1, 124)
  mount(
    paged(stored, () => {
      failures.push('older page')
      throw new Error('unavailable')
    }),
    open
  )
  await until(() => rowIds().length === 24, 'the newest rows')
  for (let press = 0; press < 12 && failures.length === 0; press += 1) {
    await until(() => buttonNamed('Load earlier messages') !== undefined, 'the control')
    buttonNamed('Load earlier messages')!.click()
    await new Promise((resolve) => setTimeout(resolve, 60))
  }
  expect(failures).toHaveLength(1)
  await until(() => recordedTitles().length > 0, 'the notice')
  expect(recordedTitles()).toEqual(['Earlier messages could not be loaded. Try again.'])
  await until(() => buttonNamed('Load earlier messages') !== undefined, 'the control again')
})

test('a search hit older than the loaded history is loaded and shown', async () => {
  const open = channel('c1', workspace())
  let reads = 0
  const surface = mount(
    paged(range(open, 1, 350), () => {
      reads += 1
    }),
    open
  )
  await until(() => rowIds().length === 24, 'the newest rows')
  surface.setTarget('c1-m120')
  await until(() => rowIds().includes('c1-m120'), 'the hit')
  expect(reads).toBe(2)
})

const threadPanel = () => document.querySelector<HTMLElement>('[data-conventional-thread]')
const replyIds = () =>
  [
    ...(threadPanel()?.querySelectorAll<HTMLElement>(
      '[aria-label="Thread replies"] [data-message-id]'
    ) ?? []),
  ].map((row) => row.dataset.messageId)
const focusedReply = () =>
  document.activeElement?.closest<HTMLElement>('[data-message-id]')?.dataset.messageId
const threadOf = (target: ChannelSummary, replies: number) => [
  message(target, 1),
  ...range(target, 2, replies + 1).map((entry) => ({
    ...entry,
    threadRootMessageId: `${target.id}-m1`,
  })),
]

test('a long thread opens at its newest replies and pages back to the first', async () => {
  const open = channel('c1', workspace())
  const marked: number[] = []
  const hasFocus = document.hasFocus
  document.hasFocus = () => true
  try {
    const surface = mount(paged([...threadOf(open, 130), message(open, 200)]), open, {
      onMarkThreadRead: async (_rootId, sequence) => {
        marked.push(sequence)
      },
    })
    await until(() => rowIds().includes('c1-m200'), 'the transcript')
    surface.setTarget('c1-m1')
    await until(() => rowIds().includes('c1-m1'), 'the thread’s root')
    surface.setThread('c1-m1')
    await until(() => replyIds().length === 100, 'the replies')
    expect(replyIds().at(-1)).toBe('c1-m131')
    // How many there are is not known until the first one is loaded.
    expect(threadPanel()!.querySelector('header')!.textContent).not.toContain('replies')
    await until(() => marked.length > 0, 'the thread to be marked read')
    expect(marked).toEqual([131])
    buttonNamed('Load earlier replies')!.focus()
    buttonNamed('Load earlier replies')!.click()
    await until(() => replyIds().length === 130, 'the first replies')
    expect(replyIds()[0]).toBe('c1-m2')
    expect(threadPanel()!.querySelector('header')!.textContent).toContain('130 replies')
    expect(buttonNamed('Load earlier replies')).toBeUndefined()
    // The pressed button is gone: the keyboard goes on from the first reply.
    await until(() => focusedReply() === 'c1-m2', 'the focus on the first reply')
  } finally {
    document.hasFocus = hasFocus
  }
})

const reply = (id: string) =>
  threadReplies().querySelector(`[data-message-id="${id}"]`)!.textContent

test('earlier replies read before the key arrived open once it does', async () => {
  const open = channel('c1', workspace())
  let keyed = false
  const source = paged([...threadOf(open, 230), message(open, 300)])
  const surface = mount(
    {
      listMessages: async (...input: Parameters<typeof source.listMessages>) => {
        const page = await source.listMessages(...input)
        return {
          ...page,
          messages: page.messages.map((entry) => ({
            ...entry,
            bodySealed: { messageId: entry.id } as never,
            bodyText: keyed ? entry.bodyText : undefined,
          })),
        }
      },
    },
    open
  )
  await until(() => rowIds().includes('c1-m300'), 'the transcript')
  surface.setTarget('c1-m1')
  await until(() => rowIds().includes('c1-m1'), 'the thread’s root')
  surface.setThread('c1-m1')
  await until(() => replyIds().length === 100, 'the newest replies')
  buttonNamed('Load earlier replies')!.click()
  await until(() => replyIds().length === 200, 'the earlier replies')
  buttonNamed('Load earlier replies')!.click()
  await until(() => replyIds().length === 230, 'the first replies')
  expect(reply('c1-m2')).not.toContain('Message 2')
  keyed = true
  await surface.refetch()
  await until(() => reply('c1-m231')!.includes('Message 231'), 'the newest text')
  await until(() => reply('c1-m2')!.includes('Message 2'), 'the first reply’s text')
  await until(
    () => threadReplies().querySelector('[aria-label="Opening private content"]') === null,
    'every other text'
  )
  expect(replyIds()).toHaveLength(230)
})

test('a reply sent in a thread is brought into view', async () => {
  const open = channel('c1', workspace())
  const stored = threadOf(open, 30)
  const source = paged(stored)
  const surface = mount(
    {
      ...source,
      createMessage: async () => {
        const created = { ...message(open, 99), threadRootMessageId: 'c1-m1' }
        stored.push(created)
        return { message: created }
      },
    },
    open
  )
  await until(() => rowIds().includes('c1-m1'), 'the transcript')
  surface.setThread('c1-m1')
  await until(() => replyIds().length === 30, 'the replies')
  const seen: (string | undefined)[] = []
  const native = HTMLElement.prototype.scrollIntoView
  HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
    seen.push(this.dataset.messageId)
  }
  try {
    surface.setThreadDraft('My answer')
    await promisesSettled()
    threadPanel()!
      .querySelector('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await until(() => replyIds().includes('c1-m99'), 'the sent reply')
    await frames()
    expect([...new Set(seen)]).toEqual(['c1-m99'])
  } finally {
    HTMLElement.prototype.scrollIntoView = native
  }
})

test('scrolling to a sent reply stops once the reader scrolls away', async () => {
  const open = channel('c1', workspace())
  const stored = threadOf(open, 30)
  const surface = mount(
    {
      ...paged(stored),
      createMessage: async () => {
        const created = { ...message(open, 99), threadRootMessageId: 'c1-m1' }
        stored.push(created)
        return { message: created }
      },
    },
    open
  )
  await until(() => rowIds().includes('c1-m1'), 'the transcript')
  surface.setThread('c1-m1')
  await until(() => replyIds().length === 30, 'the replies')
  let scrolls = 0
  const native = HTMLElement.prototype.scrollIntoView
  HTMLElement.prototype.scrollIntoView = () => {
    scrolls += 1
    threadReplies().scrollTop = 500
    // The reader goes back up before the next frame.
    queueMicrotask(() => (threadReplies().scrollTop = 200))
  }
  try {
    surface.setThreadDraft('My answer')
    await promisesSettled()
    threadPanel()!
      .querySelector('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await until(() => scrolls > 0, 'the scroll to the sent reply')
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(scrolls).toBe(1)
    expect(threadReplies().scrollTop).toBe(200)
  } finally {
    HTMLElement.prototype.scrollIntoView = native
  }
})

test('a closed thread stops reading its earlier replies again', async () => {
  const open = channel('c1', workspace())
  let keyed = false
  let held: ReturnType<typeof deferred<void>> | undefined
  let rereads = 0
  const source = paged([...threadOf(open, 330), message(open, 400)])
  const surface = mount(
    {
      listMessages: async (...input: Parameters<typeof source.listMessages>) => {
        if (keyed && input[2].threadRootMessageId && input[2].beforeSequence !== undefined) {
          rereads += 1
          await held?.promise
        }
        const page = await source.listMessages(...input)
        return {
          ...page,
          messages: page.messages.map((entry) => ({
            ...entry,
            bodySealed: { messageId: entry.id } as never,
            bodyText: keyed ? entry.bodyText : undefined,
          })),
        }
      },
    },
    open
  )
  await until(() => rowIds().includes('c1-m400'), 'the transcript')
  surface.setTarget('c1-m1')
  await until(() => rowIds().includes('c1-m1'), 'the thread’s root')
  surface.setThread('c1-m1')
  for (const count of [100, 200, 300]) {
    await until(() => replyIds().length === count, `${count} replies`)
    if (count < 300) buttonNamed('Load earlier replies')!.click()
  }
  held = deferred<void>()
  keyed = true
  await surface.refetchShown()
  await until(() => rereads === 1, 'the first page read again')
  surface.setThread(null)
  await until(() => threadPanel() === null, 'the thread to close')
  held.resolve()
  await frames()
  expect(rereads).toBe(1)
})

test('a thread keeps its replies when reading them again fails', async () => {
  const open = channel('c1', workspace())
  const client = paged(threadOf(open, 3))
  let failing = false
  const surface = mount(
    {
      listMessages: async (...input: Parameters<typeof client.listMessages>) => {
        if (failing) throw new Error('unavailable')
        return client.listMessages(...input)
      },
    },
    open
  )
  await until(() => rowIds().length === 1, 'the transcript')
  surface.setThread('c1-m1')
  await until(() => replyIds().length === 3, 'the replies')
  failing = true
  await surface.refetch()
  await promisesSettled()
  expect(replyIds()).toEqual(['c1-m2', 'c1-m3', 'c1-m4'])
})

test('a search hit in a thread is scrolled to once, also when it is an early reply', async () => {
  const open = channel('c1', workspace())
  const stored = threadOf(open, 130)
  const surface = mount(paged(stored), open)
  let scrolls = 0
  const native = HTMLElement.prototype.scrollIntoView
  HTMLElement.prototype.scrollIntoView = () => {
    scrolls += 1
  }
  try {
    await until(() => transcript() !== null, 'the transcript')
    surface.setThread('c1-m1')
    surface.setTarget('c1-m5')
    await until(() => replyIds().includes('c1-m5'), 'the hit')
    await until(() => scrolls > 0, 'the scroll to the hit')
    await new Promise((resolve) => setTimeout(resolve, 50))
    const landed = scrolls
    stored.push({ ...message(open, 300), threadRootMessageId: 'c1-m1' })
    await surface.refetch()
    await until(() => replyIds().includes('c1-m300'), 'the new reply')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(scrolls).toBe(landed)
  } finally {
    HTMLElement.prototype.scrollIntoView = native
  }
})

test('a search hit in a thread does not read back through the conversation for it', async () => {
  const open = channel('c1', workspace())
  // A device workspace lists a conversation without its thread replies.
  const replies = threadOf(open, 3).filter((entry) => entry.threadRootMessageId)
  const rootsOnly = [message(open, 1), ...range(open, 10, 400)]
  const root = message(open, 390)
  const inThread = replies.map((entry) => ({ ...entry, threadRootMessageId: root.id }))
  let older = 0
  const transcriptPages = paged(rootsOnly, () => {
    older += 1
  })
  const threadPages = paged(inThread)
  const surface = mount(
    {
      listMessages: async (...input: Parameters<typeof threadPages.listMessages>) =>
        (input[2].threadRootMessageId ? threadPages : transcriptPages).listMessages(...input),
    },
    open
  )
  await until(() => rowIds().includes('c1-m400'), 'the transcript')
  surface.setThread(root.id)
  surface.setTarget('c1-m3')
  await until(() => replyIds().includes('c1-m3'), 'the hit')
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(older).toBe(0)
  // Closing the thread leaves its hit behind; the conversation never lists it.
  surface.setThread(null)
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(older).toBe(0)
})

/** Gives every element a size, which this DOM does not lay out; the answer takes it back. */
const metric = (name: 'clientHeight' | 'scrollHeight', value: number) => {
  const native = Object.getOwnPropertyDescriptor(HTMLElement.prototype, name)
  Object.defineProperty(HTMLElement.prototype, name, { configurable: true, get: () => value })
  return () => {
    if (native) Object.defineProperty(HTMLElement.prototype, name, native)
    else Reflect.deleteProperty(HTMLElement.prototype, name)
  }
}
const frames = () => new Promise((resolve) => setTimeout(resolve, 80))

const threadReplies = () =>
  threadPanel()!.querySelector<HTMLElement>('[aria-label="Thread replies"]')!
/** Every row 10 high, so a list is as tall as the rows it draws. */
const rowsAreTall = () => {
  const native = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight')
  Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
    configurable: true,
    get(this: HTMLElement) {
      return this.querySelectorAll('[data-message-id]').length * 10
    },
  })
  return () => {
    if (native) Object.defineProperty(HTMLElement.prototype, 'scrollHeight', native)
    else Reflect.deleteProperty(HTMLElement.prototype, 'scrollHeight')
  }
}

test('a thread names the message it replies to without cutting an emoji in half', async () => {
  const open = channel('c1', workspace())
  const stored = [message(open, 1, { bodyText: `${'a'.repeat(55)}😀 and more` })]
  const surface = mount(paged(stored), open)
  await until(() => rowIds().includes('c1-m1'), 'the transcript')
  surface.setThread('c1-m1')
  await until(() => threadPanel()?.querySelector('form') !== null, 'the thread')
  const label = threadPanel()!.querySelector('[aria-label^="Reply to "]')!
  expect(label.getAttribute('aria-label')).toBe(`Reply to ${'a'.repeat(55)}`)
})

test('a thread cut to its newest replies opens at the newest and keeps its place', async () => {
  const open = channel('c1', workspace())
  const restore = rowsAreTall()
  try {
    const surface = mount(paged(threadOf(open, 250)), open)
    await until(() => transcript() !== null, 'the transcript')
    surface.setTarget('c1-m1')
    await until(() => rowIds().includes('c1-m1'), 'the thread’s root')
    surface.setThread('c1-m1')
    await until(() => replyIds().length === 100, 'the replies')
    await until(() => threadReplies().scrollTop > 0, 'the newest reply')
    expect(threadReplies().scrollTop).toBe(1000)
    await new Promise((resolve) => setTimeout(resolve, 200))
    threadReplies().scrollTop = 0
    buttonNamed('Load earlier replies')!.click()
    await until(() => replyIds().length === 200, 'the earlier replies')
    await promisesSettled()
    expect(threadReplies().scrollTop).toBe(1000)
  } finally {
    restore()
  }
})

test('the scroll to a search hit is corrected where it ends, unless the reader took over', async () => {
  const open = channel('c1', workspace())
  let scrolls = 0
  const native = HTMLElement.prototype.scrollIntoView
  HTMLElement.prototype.scrollIntoView = () => {
    scrolls += 1
  }
  try {
    const surface = mount(paged(range(open, 1, 60)), open)
    await until(() => rowIds().includes('c1-m60'), 'the transcript')
    surface.setTarget('c1-m5')
    await until(() => scrolls > 0, 'the scroll to the hit')
    await frames()
    const landed = scrolls
    const scroller = document.querySelector('[data-conventional-transcript]')!
    scroller.dispatchEvent(new Event('scrollend'))
    expect(scrolls).toBeGreaterThan(landed)
    const corrected = scrolls
    scroller.dispatchEvent(new Event('wheel', { bubbles: true }))
    scroller.dispatchEvent(new Event('scrollend'))
    expect(scrolls).toBe(corrected)
  } finally {
    HTMLElement.prototype.scrollIntoView = native
  }
})

const scrollTranscript = async (top: number) => {
  transcript().scrollTop = top
  transcript().dispatchEvent(new Event('scroll'))
  await frames()
}

test('leaving the conversation view keeps the place the reader left, not an earlier one', async () => {
  const workspaceId = workspace()
  const first = channel('c1', workspaceId)
  const second = channel('c2', workspaceId)
  const client = {
    listMessages: async (_workspaceId: string, id: string) => ({
      messages: range(id === 'c1' ? first : second, 1, 10),
    }),
  }
  const restore = [metric('clientHeight', 500), metric('scrollHeight', 5_000)]
  try {
    const surface = mount(client, first)
    await until(() => rowIds()[0] === 'c1-m1', 'the first conversation')
    await frames()
    await scrollTranscript(1_000)
    surface.setOpen(second)
    await until(() => rowIds()[0] === 'c2-m1', 'the second conversation')
    await frames()
    surface.setOpen(first)
    await until(() => rowIds()[0] === 'c1-m1', 'the first conversation again')
    await frames()
    expect(transcript().scrollTop).toBe(1_000)
    await scrollTranscript(2_000)
    // New conversation or the Agents page takes the view's place, then the reader comes back.
    dispose?.()
    document.body.innerHTML = ''
    mount(client, first)
    await until(() => rowIds()[0] === 'c1-m1', 'the first conversation on return')
    await frames()
    expect(transcript().scrollTop).toBe(2_000)
  } finally {
    for (const undo of restore) undo()
  }
})

test('another account in the same window never sees the last one’s messages or place', async () => {
  const open = channel('c1', workspace())
  const restore = [metric('clientHeight', 500), metric('scrollHeight', 5_000)]
  try {
    // The first account was in the group from the start; the second joined at message 6.
    mount({ listMessages: async () => ({ messages: range(open, 1, 10) }) }, open, {
      currentUserId: 'first',
    })
    await until(() => rowIds().length === 10, 'the first account’s conversation')
    await frames()
    await scrollTranscript(1_000)
    dispose?.()
    document.body.innerHTML = ''

    const history = deferred<{ messages: OpenedMessage[] }>()
    mount({ listMessages: () => history.promise }, open, { currentUserId: 'second' })
    await until(() => transcript() !== null, 'the second account’s conversation')
    await frames()
    expect(rowIds()).toEqual([])
    history.resolve({ messages: range(open, 6, 10) })
    await until(() => rowIds().length > 0, 'the second account’s history')
    await frames()
    expect(rowIds()).toEqual(range(open, 6, 10).map(({ id }) => id))
    expect(transcript().scrollTop).not.toBe(1_000)
  } finally {
    for (const undo of restore) undo()
  }
})

test('another account in the same window opens private content for itself', async () => {
  const open = channel('c1', workspace())
  const stored = [message(open, 1, { bodyContentRefId: 'content-account', bodyText: undefined })]
  // The desktop's reader is one object for the life of the window.
  let allowed = true
  const privateContent = {
    read: async () => {
      if (!allowed) throw new Error('refused')
      return { plaintext: 'Only for the first account' }
    },
  } as unknown as PrivateContentResolver
  const client = { listMessages: async () => ({ messages: stored }) }
  mount(client, open, { currentUserId: 'first', privateContent })
  await until(() => shown('Only for the first account') === 1, 'the opened content')
  dispose?.()
  document.body.innerHTML = ''
  allowed = false
  mount(client, open, { currentUserId: 'second', privateContent })
  await until(() => shown('Private content unavailable') === 1, 'the refusal')
  expect(shown('Only for the first account')).toBe(0)
})

test('learning who is signed in keeps the conversation that is already shown', async () => {
  const open = channel('c1', workspace())
  let reads = 0
  const surface = mount(
    {
      listMessages: () => {
        reads += 1
        return reads === 1
          ? Promise.resolve({ messages: range(open, 1, 3) })
          : new Promise(() => undefined)
      },
    },
    open
  )
  await until(() => rowIds().length === 3, 'the conversation')
  const row = rows()[0]
  surface.setViewer('me')
  await promisesSettled()
  expect(rows()[0]).toBe(row!)
  // It is this account's conversation from then on.
  dispose?.()
  document.body.innerHTML = ''
  mount({ listMessages: () => new Promise(() => undefined) }, open, { currentUserId: 'me' })
  await until(() => rowIds().length === 3, 'the remembered conversation')
})

const refused = async () => {
  throw new Error('unavailable')
}
const press = (name: string) =>
  document.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!.click()

test('a mark the person asked for says when it failed; an automatic one stays quiet', async () => {
  const open = channel('c1', workspace())
  const unhandled: unknown[] = []
  const onUnhandled = (error: unknown) => unhandled.push(error)
  process.on('unhandledRejection', onUnhandled)
  const hasFocus = document.hasFocus
  document.hasFocus = () => true
  let automatic = 0
  try {
    const surface = mount(paged(threadOf(open, 2)), open, {
      onMarkRead: () => {
        automatic += 1
        return refused()
      },
      onMarkThreadUnread: refused,
    })
    await until(() => automatic > 0, 'the automatic mark')
    await frames()
    expect(recordedTitles()).toEqual([])
    await chooseHeaderOption('mark-read')
    await until(() => recordedTitles().length === 1, 'the notice for the conversation')
    surface.setThread('c1-m1')
    await until(() => replyIds().length === 2, 'the replies')
    press('Mark thread unread')
    await until(() => recordedTitles().length === 2, 'the notice for the thread')
    await frames()
    expect(recordedTitles()).toEqual([
      'The conversation could not be marked read.',
      'The thread could not be marked unread.',
    ])
    expect(unhandled).toEqual([])
  } finally {
    process.off('unhandledRejection', onUnhandled)
    document.hasFocus = hasFocus
  }
})

test('only new messages are announced: not a conversation as it opens, nor older history', async () => {
  const workspaceId = workspace()
  const one = channel('c-heard-one', workspaceId)
  const two = channel('c-heard-two', workspaceId)
  const stored = new Map([
    [one.id, range(one, 1, 150)],
    [two.id, range(two, 1, 3)],
  ])
  const view = mount(
    {
      listMessages: (from: string, channelId: string, options: never) =>
        paged(stored.get(channelId)!).listMessages(from, channelId, options),
    },
    one
  )
  // What a screen reader reads out: the rows added while the log is live.
  const heard: string[] = []
  const listen = new MutationObserver((changes) => {
    if (transcript()?.getAttribute('aria-live') === 'off') return
    for (const { addedNodes } of changes)
      for (const node of addedNodes)
        if (node instanceof Element)
          for (const row of [node, ...node.querySelectorAll('[data-message-id]')]) {
            const id = row.getAttribute('data-message-id')
            if (id) heard.push(id)
          }
  })
  listen.observe(document.body, { childList: true, subtree: true })
  const quietThenLive = async () => {
    await promisesSettled()
    await new Promise((resolve) => setTimeout(resolve, 1_100))
    expect(transcript().getAttribute('aria-live')).toBe('polite')
  }
  await until(() => transcript() !== null && rows().length > 0, 'the first conversation')
  await quietThenLive()
  const before = rows().length
  buttonNamed('Load earlier messages')!.click()
  await until(() => rows().length > before, 'the earlier messages')
  await quietThenLive()
  view.setOpen(two)
  await until(() => shown('Message 3') > 0 && rows().length === 3, 'the second conversation')
  await quietThenLive()
  expect(heard).toEqual([])

  stored.get(two.id)!.push(...range(two, 4, 4))
  await view.refetch()
  await until(() => rows().length === 4, 'the new message')
  await promisesSettled()
  expect(heard).toEqual([rowIds()[3]!])
  listen.disconnect()
})
