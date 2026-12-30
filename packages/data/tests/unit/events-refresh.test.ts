import { expect, test } from 'bun:test'
import { type Query, QueryClient, QueryObserver } from '@tanstack/solid-query'

import { registerReadStateReader } from '../../src/read-state-delta'
import { addressedTurnQueryKeys } from '../../src/addressed-turns'
import {
  createWorkspaceEventSubscription,
  refreshLocalConversation,
  type WorkspaceEventDiagnostic,
  type WorkspaceEventEnvelope,
} from '../../src/events'
import {
  accountQueryKeys,
  agentQueryKeys,
  artifactQueryKeys,
  channelQueryKeys,
  messageQueryKeys,
  projectQueryKeys,
  readStateQueryKeys,
  taskQueryKeys,
} from '../../src/index'
import { modelConnectionsQueryKeys } from '../../src/model-connections'

const workspaceId = 'aaaaaaaa-1111-4111-8111-111111111111'
const url = `/api/v1/workspaces/${workspaceId}/events`
const self = 'user-self'
const openChannel = 'channel-open'
const otherChannel = 'channel-other'

const settle = () => new Promise((resolve) => setTimeout(resolve, 20))

function envelope(
  workspaceSequence: number,
  eventType: string,
  payload: Record<string, unknown>
): WorkspaceEventEnvelope {
  return {
    aggregateId: null,
    aggregateType: eventType.split('.')[0]!,
    actor: null,
    eventId: `event-${workspaceSequence}`,
    eventType,
    occurredAt: '2026-11-12T00:00:00.000Z',
    payload,
    schemaVersion: 1,
    workspaceSequence,
  }
}

function frame(data: unknown, id: string, event = 'workspace.event') {
  return `id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

function memoryStorage() {
  const values = new Map<string, string>()
  return {
    getItem: (key: string) => values.get(key) ?? null,
    removeItem: (key: string) => void values.delete(key),
    setItem: (key: string, value: string) => void values.set(key, value),
  }
}

/** One stream response per connection; later connections hang open until aborted. */
function scriptedFetch(responses: ReadonlyArray<readonly string[] | number>) {
  const requested: string[] = []
  let connection = 0
  const fetchImpl = (async (target: string, init?: RequestInit) => {
    requested.push(target)
    const script = responses[connection]
    connection += 1
    if (typeof script === 'number') return new Response(null, { status: script })
    const encoder = new TextEncoder()
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const value of script ?? []) controller.enqueue(encoder.encode(value))
          if (script) controller.close()
          else init?.signal?.addEventListener('abort', () => controller.close())
        },
      }),
      { status: 200 }
    )
  }) as unknown as typeof fetch
  return { fetchImpl, requested }
}

/**
 * A cache shaped like an open group conversation: its tail and thread pages and
 * addressed turns are observed, another channel's tail was visited earlier, and
 * the workspace lists the shell mounts are observed too.
 */
function openConversationCache() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } })
  const observed = [
    messageQueryKeys.page(workspaceId, openChannel, { limit: 100, tail: true }),
    messageQueryKeys.page(workspaceId, openChannel, { limit: 100, threadRootMessageId: 'root' }),
    addressedTurnQueryKeys.list(workspaceId, openChannel),
    channelQueryKeys.list(workspaceId),
    readStateQueryKeys.detail(workspaceId),
    projectQueryKeys.list(workspaceId),
    taskQueryKeys.list(workspaceId),
    agentQueryKeys.list(workspaceId),
    artifactQueryKeys.list(workspaceId),
    modelConnectionsQueryKeys.list(workspaceId),
  ]
  const fetched: string[] = []
  const unsubscribes: Array<() => void> = []
  const data = (key: readonly unknown[]) =>
    key.includes('messages')
      ? { messages: [{ id: `${String(key[3])}-m1` }] }
      : key.includes('read-state')
        ? {
            readState: [
              {
                channelId: openChannel,
                lastReadSequence: 41,
                latestTopLevelSequence: 41,
                manuallyUnread: false,
                threads: [],
              },
            ],
          }
        : []
  for (const queryKey of observed) {
    queryClient.setQueryData(queryKey, data(queryKey))
    const observer = new QueryObserver(queryClient, {
      queryFn: async () => {
        fetched.push(JSON.stringify(queryKey))
        return data(queryKey)
      },
      queryKey,
    })
    unsubscribes.push(observer.subscribe(() => undefined))
  }
  // Visited earlier, no longer on screen.
  queryClient.setQueryData(messageQueryKeys.page(workspaceId, otherChannel, { tail: true }), {
    messages: [{ id: 'other-m1' }],
  })
  queryClient.setQueryData(addressedTurnQueryKeys.list(workspaceId, otherChannel), {})
  const invalidated = () =>
    queryClient
      .getQueryCache()
      .getAll()
      .filter((query: Query) => query.state.isInvalidated)
      .map((query) => JSON.stringify(query.queryKey))
      .toSorted()
  return {
    fetched,
    invalidated,
    queryClient,
    stop: () => unsubscribes.forEach((unsubscribe) => unsubscribe()),
  }
}

test('one incoming message refetches only the open conversation and read state, never the list', async () => {
  const cache = openConversationCache()
  const storage = memoryStorage()
  // Resuming: the stream has a cursor, so no connect-time list refresh runs.
  storage.setItem(`adea:workspace-events-resume:${workspaceId}`, 'cmVzdW1l.c2ln')
  storage.setItem(`adea:workspace-events-cursor:${workspaceId}`, '41')
  const { fetchImpl } = scriptedFetch([
    [
      frame(
        envelope(42, 'message.created', {
          actorUserId: 'someone-else',
          channelId: openChannel,
          messageId: 'm-42',
          sequence: 42,
        }),
        'NDI.c2ln'
      ),
      // Another member reading the channel changes none of this reader's state.
      frame(
        envelope(43, 'channel.read', { actorUserId: 'someone-else', channelId: openChannel }),
        'NDM.c2ln'
      ),
    ],
  ])
  const subscription = createWorkspaceEventSubscription({
    fetchImpl,
    queryClient: cache.queryClient,
    schedule: () => () => undefined,
    selfUserId: () => self,
    storage,
    url,
    workspaceId,
  })
  await settle()
  subscription.stop()

  expect(cache.fetched.toSorted()).toEqual(
    [
      messageQueryKeys.page(workspaceId, openChannel, { limit: 100, tail: true }),
      messageQueryKeys.page(workspaceId, openChannel, { limit: 100, threadRootMessageId: 'root' }),
      addressedTurnQueryKeys.list(workspaceId, openChannel),
      // No changed-conversations reader is registered here, so the whole read state is read.
      readStateQueryKeys.detail(workspaceId),
    ]
      .map((key) => JSON.stringify(key))
      .toSorted()
  )
  // The other channel's transcript and turns, Projects, Tasks, Agents,
  // Artifacts and the Control Plane provider keys are untouched.
  expect(cache.invalidated()).not.toContain(
    JSON.stringify(messageQueryKeys.page(workspaceId, otherChannel, { tail: true }))
  )
  expect(cache.invalidated()).not.toContain(
    JSON.stringify(addressedTurnQueryKeys.list(workspaceId, otherChannel))
  )
  cache.stop()
})

/** A stream resumed at 41 that delivers one new message in the open channel. */
function oneNewMessage() {
  const storage = memoryStorage()
  storage.setItem(`adea:workspace-events-resume:${workspaceId}`, 'cmVzdW1l.c2ln')
  storage.setItem(`adea:workspace-events-cursor:${workspaceId}`, '41')
  const { fetchImpl } = scriptedFetch([
    [
      frame(
        envelope(42, 'message.created', {
          actorUserId: 'someone-else',
          channelId: openChannel,
          messageId: 'm-42',
          sequence: 42,
        }),
        'NDI.c2ln'
      ),
    ],
  ])
  return { fetchImpl, schedule: () => () => undefined, selfUserId: () => self, storage, url }
}

test('a message that arrives while a conversation first loads is read once the load lands', async () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } })
  const queryKey = messageQueryKeys.page(workspaceId, openChannel, { limit: 100, tail: true })
  let reads = 0
  let answerFirst: (() => void) | undefined
  const queryFn = () => {
    reads += 1
    // The first read left before the message was written, and answers after its event.
    return reads === 1
      ? new Promise((resolve) => {
          answerFirst = () => resolve({ messages: [{ id: 'm-41' }] })
        })
      : Promise.resolve({ messages: [{ id: 'm-41' }, { id: 'm-42' }] })
  }
  const unsubscribe = new QueryObserver(queryClient, { queryFn, queryKey }).subscribe(
    () => undefined
  )
  const subscription = createWorkspaceEventSubscription({
    ...oneNewMessage(),
    queryClient,
    workspaceId,
  })
  await settle()
  expect(reads).toBe(1)
  answerFirst!()
  await settle()
  expect(queryClient.getQueryData<{ messages: { id: string }[] }>(queryKey)?.messages).toEqual([
    { id: 'm-41' },
    { id: 'm-42' },
  ])
  expect(reads).toBe(2)
  subscription.stop()
  unsubscribe()
})

test('a page prefetched while a message arrives is not kept as current', async () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } })
  const queryKey = messageQueryKeys.page(workspaceId, openChannel, { limit: 100, tail: true })
  let answer: (() => void) | undefined
  void queryClient.prefetchQuery({
    queryFn: () =>
      new Promise((resolve) => {
        answer = () => resolve({ messages: [{ id: 'm-41' }] })
      }),
    queryKey,
  })
  const subscription = createWorkspaceEventSubscription({
    ...oneNewMessage(),
    queryClient,
    workspaceId,
  })
  await settle()
  answer!()
  await settle()
  expect(queryClient.getQueryState(queryKey)).toMatchObject({
    data: { messages: [{ id: 'm-41' }] },
    isInvalidated: true,
  })
  subscription.stop()
})

test("an agent's message on this machine shows its conversation unread with no event stream", async () => {
  const cache = openConversationCache()
  registerReadStateReader(
    cache.queryClient,
    workspaceId,
    async (channelIds) =>
      ({
        readState: channelIds.map((channelId) => ({ channelId, unread: true, threads: [] })),
      }) as never
  )
  await refreshLocalConversation(cache.queryClient, workspaceId, openChannel)
  const { readState } = cache.queryClient.getQueryData<{
    readState: { channelId: string; unread?: boolean }[]
  }>(readStateQueryKeys.detail(workspaceId))!
  expect(readState.find(({ channelId }) => channelId === openChannel)?.unread).toBe(true)
})

test("an agent's message on this machine asks Adea for nothing", async () => {
  const { queryClient } = openConversationCache()
  registerReadStateReader(queryClient, workspaceId, async () => ({ readState: [] }) as never)
  let reads = 0
  const stops = [accountQueryKeys.summary, accountQueryKeys.inbox({})].map((queryKey) => {
    queryClient.setQueryData(queryKey, {})
    return new QueryObserver(queryClient, {
      queryFn: async () => {
        reads += 1
        return {}
      },
      queryKey,
    }).subscribe(() => undefined)
  })
  await refreshLocalConversation(queryClient, workspaceId, openChannel)
  await settle()
  expect(reads).toBe(0)
  for (const stop of stops) stop()
})

test('a conversation begun in another window of this machine joins the list, which is read only then', async () => {
  const { queryClient } = openConversationCache()
  registerReadStateReader(queryClient, workspaceId, async () => ({ readState: [] }) as never)
  const queryKey = channelQueryKeys.list(workspaceId)
  queryClient.setQueryData(queryKey, [{ id: openChannel }])
  let reads = 0
  const stop = new QueryObserver(queryClient, {
    queryFn: async () => {
      reads += 1
      return [{ id: openChannel }, { id: 'channel-begun' }]
    },
    queryKey,
    staleTime: Infinity,
  }).subscribe(() => undefined)
  await refreshLocalConversation(queryClient, workspaceId, openChannel)
  await settle()
  expect(reads).toBe(0)
  await refreshLocalConversation(queryClient, workspaceId, 'channel-begun')
  await settle()
  await refreshLocalConversation(queryClient, workspaceId, 'channel-begun')
  await settle()
  expect(reads).toBe(1)
  stop()
})

test("a new message reads only its conversation's read state and merges it in", async () => {
  const cache = openConversationCache()
  const storage = memoryStorage()
  storage.setItem(`adea:workspace-events-resume:${workspaceId}`, 'cmVzdW1l.c2ln')
  storage.setItem(`adea:workspace-events-cursor:${workspaceId}`, '41')
  const asked: (readonly string[])[] = []
  registerReadStateReader(cache.queryClient, workspaceId, async (channelIds) => {
    asked.push(channelIds)
    return {
      readState: [
        {
          channelId: openChannel,
          lastReadSequence: 41,
          latestTopLevelSequence: 43,
          manuallyUnread: false,
          threads: [],
        },
      ],
    } as never
  })
  const { fetchImpl } = scriptedFetch([
    [
      frame(
        envelope(42, 'message.created', {
          actorUserId: 'someone-else',
          channelId: openChannel,
          messageId: 'm-42',
          sequence: 42,
        }),
        'NDI.c2ln'
      ),
      frame(
        envelope(43, 'message.created', {
          actorUserId: 'someone-else',
          channelId: openChannel,
          messageId: 'm-43',
          sequence: 43,
        }),
        'NDM.c2ln'
      ),
    ],
  ])
  const subscription = createWorkspaceEventSubscription({
    fetchImpl,
    queryClient: cache.queryClient,
    schedule: () => () => undefined,
    selfUserId: () => self,
    storage,
    url,
    workspaceId,
  })
  await settle()
  subscription.stop()

  // Changed-conversations reads of the open conversation alone, and no whole-workspace read.
  expect(asked.length).toBeGreaterThan(0)
  for (const ids of asked) expect(ids).toEqual([openChannel])
  expect(cache.fetched).not.toContain(JSON.stringify(readStateQueryKeys.detail(workspaceId)))
  expect(cache.fetched).not.toContain(JSON.stringify(channelQueryKeys.list(workspaceId)))
  const readState = cache.queryClient.getQueryData<{
    readState: { channelId: string; latestTopLevelSequence: number }[]
  }>(readStateQueryKeys.detail(workspaceId))
  expect(readState?.readState).toEqual([
    expect.objectContaining({ channelId: openChannel, latestTopLevelSequence: 43 }),
  ])
  cache.stop()
})

test("the reader's own mark is skipped once its mutation wrote the result", async () => {
  const cache = openConversationCache()
  const storage = memoryStorage()
  storage.setItem(`adea:workspace-events-resume:${workspaceId}`, 'cmVzdW1l.c2ln')
  storage.setItem(`adea:workspace-events-cursor:${workspaceId}`, '43')
  const { fetchImpl } = scriptedFetch([
    [
      frame(
        envelope(44, 'channel.read', { actorUserId: self, channelId: openChannel }),
        'NDQ.c2ln'
      ),
      // A mark the cache does not show yet (another device) still refreshes.
      frame(
        envelope(45, 'channel.unread', { actorUserId: self, channelId: openChannel }),
        'NDU.c2ln'
      ),
    ],
  ])
  const subscription = createWorkspaceEventSubscription({
    fetchImpl,
    queryClient: cache.queryClient,
    schedule: () => () => undefined,
    selfUserId: () => self,
    storage,
    url,
    workspaceId,
  })
  await settle()
  subscription.stop()
  expect(cache.fetched).toEqual([JSON.stringify(readStateQueryKeys.detail(workspaceId))])
  cache.stop()
})

test('a cursorless connect refreshes lists read before it, once, and keeps the position', async () => {
  const cache = openConversationCache()
  const storage = memoryStorage()
  const { fetchImpl, requested } = scriptedFetch([
    [frame({ workspaceSequence: 9 }, 'OQ.c2ln', 'workspace.position')],
    [],
  ])
  let retry: (() => void) | undefined
  const subscription = createWorkspaceEventSubscription({
    fetchImpl,
    now: () => Date.now() + 1_000,
    queryClient: cache.queryClient,
    schedule: (run) => {
      retry = run
      return () => undefined
    },
    storage,
    url,
    workspaceId,
  })
  await settle()
  // Every observed, event-covered list predates the connect; the Control
  // Plane model connections have no event coverage and keep their own staleness.
  expect(cache.fetched).toContain(JSON.stringify(channelQueryKeys.list(workspaceId)))
  expect(cache.fetched).toContain(JSON.stringify(taskQueryKeys.list(workspaceId)))
  expect(cache.fetched).not.toContain(JSON.stringify(modelConnectionsQueryKeys.list(workspaceId)))
  expect(subscription.appliedSequence()).toBe(9)
  const before = cache.fetched.length

  // The reconnect carries the position's cursor, so nothing refreshes again.
  retry?.()
  await settle()
  expect(requested[1]).toBe(`${url}?cursor=OQ.c2ln`)
  expect(cache.fetched).toHaveLength(before)
  subscription.stop()
  cache.stop()
})

test('a revoked session or a refused credential stops retrying until resumed', async () => {
  for (const script of [
    [['event: stream_unavailable\ndata: {"reason":"session-revoked"}\n\n']],
    [401],
  ] as const) {
    const scheduled: number[] = []
    const diagnostics: WorkspaceEventDiagnostic[] = []
    const { fetchImpl, requested } = scriptedFetch([...script, []])
    const subscription = createWorkspaceEventSubscription({
      fetchImpl,
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
      queryClient: new QueryClient(),
      schedule: (_run, delayMs) => {
        scheduled.push(delayMs)
        return () => undefined
      },
      storage: memoryStorage(),
      url,
      workspaceId,
    })
    await settle()
    expect(scheduled).toEqual([])
    expect(diagnostics.some((entry) => entry.event === 'stopped')).toBe(true)
    // An explicit reconnect (or a return to the document) tries once more.
    subscription.reconnect()
    await settle()
    expect(requested).toHaveLength(2)
    subscription.stop()
  }
})

test("a network's sign-in page is not a refusal: the stream tries again", async () => {
  const scheduled: number[] = []
  const events: string[] = []
  const subscription = createWorkspaceEventSubscription({
    // What a hotel's or an office's proxy answers in place of Adea.
    fetchImpl: (async () =>
      new Response('<h1>Sign in to use this network</h1>', {
        headers: { 'content-type': 'text/html; charset=utf-8' },
        status: 403,
      })) as unknown as typeof fetch,
    onDiagnostic: ({ event }) => events.push(event),
    queryClient: new QueryClient(),
    schedule: (_run, delayMs) => {
      scheduled.push(delayMs)
      return () => undefined
    },
    url,
    workspaceId,
  })
  await settle()
  expect(events).not.toContain('stopped')
  expect(scheduled).toHaveLength(1)
  subscription.stop()
})

test('draining still reconnects with backoff', async () => {
  const scheduled: number[] = []
  const { fetchImpl } = scriptedFetch([
    ['event: stream_unavailable\ndata: {"reason":"draining"}\n\n'],
  ])
  const subscription = createWorkspaceEventSubscription({
    fetchImpl,
    queryClient: new QueryClient(),
    schedule: (_run, delayMs) => {
      scheduled.push(delayMs)
      return () => undefined
    },
    storage: memoryStorage(),
    url,
    workspaceId,
  })
  await settle()
  expect(scheduled).toHaveLength(1)
  subscription.stop()
})

test('a gap leaves subtrees no event describes to their own staleness', async () => {
  const cache = openConversationCache()
  const storage = memoryStorage()
  storage.setItem(`adea:workspace-events-resume:${workspaceId}`, 'cmVzdW1l.c2ln')
  storage.setItem(`adea:workspace-events-cursor:${workspaceId}`, '40')
  const { fetchImpl } = scriptedFetch([
    [frame(envelope(45, 'task.created', { taskId: 't' }), 'NDU.c2ln')],
  ])
  const subscription = createWorkspaceEventSubscription({
    fetchImpl,
    queryClient: cache.queryClient,
    schedule: () => () => undefined,
    storage,
    url,
    workspaceId,
  })
  await settle()
  subscription.stop()
  // Active queries refetch at once; inactive ones are marked stale.
  expect(cache.fetched).toContain(JSON.stringify(taskQueryKeys.list(workspaceId)))
  expect(cache.fetched).toContain(JSON.stringify(channelQueryKeys.list(workspaceId)))
  expect(cache.invalidated()).toContain(
    JSON.stringify(messageQueryKeys.page(workspaceId, otherChannel, { tail: true }))
  )
  expect(cache.fetched).not.toContain(JSON.stringify(modelConnectionsQueryKeys.list(workspaceId)))
  expect(cache.invalidated()).not.toContain(
    JSON.stringify(modelConnectionsQueryKeys.list(workspaceId))
  )
  cache.stop()
})

/** Applies `events` as one stream chunk to an open conversation and answers what was refetched. */
async function refetchedAfter(
  cache: ReturnType<typeof openConversationCache>,
  events: readonly WorkspaceEventEnvelope[]
) {
  const storage = memoryStorage()
  storage.setItem(`adea:workspace-events-resume:${workspaceId}`, 'cmVzdW1l.c2ln')
  storage.setItem(`adea:workspace-events-cursor:${workspaceId}`, '41')
  const asked: string[] = []
  registerReadStateReader(cache.queryClient, workspaceId, async (channelIds) => {
    asked.push(...channelIds)
    return { readState: [] } as never
  })
  const { fetchImpl } = scriptedFetch([[events.map((event) => frame(event, 'NDI.c2ln')).join('')]])
  const account = { inbox: 0, summary: 0 }
  cache.queryClient.setQueryData(accountQueryKeys.summary, {})
  cache.queryClient.setQueryData(accountQueryKeys.inbox({}), {})
  const stopSummary = new QueryObserver(cache.queryClient, {
    queryKey: accountQueryKeys.summary,
    queryFn: async () => {
      account.summary += 1
      return {}
    },
  }).subscribe(() => undefined)
  const stopInbox = new QueryObserver(cache.queryClient, {
    queryKey: accountQueryKeys.inbox({}),
    queryFn: async () => {
      account.inbox += 1
      return {}
    },
  }).subscribe(() => undefined)
  const subscription = createWorkspaceEventSubscription({
    fetchImpl,
    queryClient: cache.queryClient,
    schedule: () => () => undefined,
    selfUserId: () => self,
    storage,
    url,
    workspaceId,
  })
  await settle()
  subscription.stop()
  stopSummary()
  stopInbox()
  cache.stop()
  return {
    asked,
    inbox: account.inbox,
    pages: cache.fetched.filter((key) => key.includes('"messages"')),
    summary: account.summary,
  }
}

const tailPage = messageQueryKeys.page(workspaceId, openChannel, { limit: 100, tail: true })
const threadPage = messageQueryKeys.page(workspaceId, openChannel, {
  limit: 100,
  threadRootMessageId: 'root',
})
const created = (workspaceSequence: number) =>
  envelope(workspaceSequence, 'message.created', {
    actorUserId: self,
    channelId: openChannel,
    messageId: `m-${workspaceSequence}`,
    sequence: workspaceSequence,
  })
/** What the sender's window holds once its send refetched the page and its read mark settled. */
function holdMessage(
  cache: ReturnType<typeof openConversationCache>,
  message: Readonly<Record<string, unknown>>,
  lastReadSequence: number
) {
  cache.queryClient.setQueryData(tailPage, { messages: [message] })
  cache.queryClient.setQueryData(readStateQueryKeys.detail(workspaceId), {
    readState: [
      {
        channelId: openChannel,
        lastReadSequence,
        latestTopLevelSequence: 42,
        manuallyUnread: false,
        threads: [],
      },
    ],
  })
}

test('a new held and read message skips transcript and detailed read-state reads', async () => {
  const cache = openConversationCache()
  holdMessage(cache, { id: 'm-42' }, 42)
  expect(await refetchedAfter(cache, [created(42)])).toEqual({
    asked: [],
    inbox: 1,
    pages: [],
    summary: 1,
  })
})

// Another window/device using the same account can independently load messages and read
// state before the delayed stream event. Its account projections have not been refreshed
// by a local send or read mutation. Actor identity alone cannot identify the sender window.
test('a same-account message already held as read still refreshes independent account projections', async () => {
  const cache = openConversationCache()
  holdMessage(cache, { id: 'm-42' }, 42)
  expect(
    await refetchedAfter(cache, [
      created(42),
      envelope(43, 'channel.read', { actorUserId: self, channelId: openChannel }),
    ])
  ).toEqual({ asked: [], inbox: 1, pages: [], summary: 1 })
})

test("another member's held, read message still refreshes independent account projections", async () => {
  const cache = openConversationCache()
  holdMessage(cache, { id: 'm-42' }, 42)
  expect(
    await refetchedAfter(cache, [
      envelope(42, 'message.created', {
        actorUserId: 'someone-else',
        channelId: openChannel,
        messageId: 'm-42',
        sequence: 42,
      }),
    ])
  ).toEqual({ asked: [], inbox: 1, pages: [], summary: 1 })
})

test('an unheld message still refreshes the account summary and inbox', async () => {
  const cache = openConversationCache()
  const result = await refetchedAfter(cache, [created(42)])
  expect(result).toMatchObject({ asked: [openChannel], inbox: 1, summary: 1 })
  expect(result.pages).toContain(JSON.stringify(tailPage))
})

test('a held message that is unread, or a thread reply, still refreshes read state', async () => {
  const unread = openConversationCache()
  holdMessage(unread, { id: 'm-42' }, 41)
  expect(await refetchedAfter(unread, [created(42)])).toEqual({
    asked: [openChannel],
    inbox: 1,
    pages: [],
    summary: 1,
  })

  const reply = openConversationCache()
  holdMessage(reply, { id: 'm-42', threadRootMessageId: 'root' }, 42)
  // The open thread does not hold its new reply yet; the tail page does.
  expect(await refetchedAfter(reply, [created(42)])).toEqual({
    asked: [openChannel],
    inbox: 1,
    pages: [JSON.stringify(threadPage)],
    summary: 1,
  })
})

test('a held page is read again, once, when the same chunk brings messages it does not hold', async () => {
  const cache = openConversationCache()
  holdMessage(cache, { id: 'm-42' }, 42)
  const { pages } = await refetchedAfter(cache, [created(42), created(43), created(44)])
  expect(pages.filter((key) => key === JSON.stringify(tailPage))).toHaveLength(1)
})

test('a held page that is stale is read again', async () => {
  const cache = openConversationCache()
  holdMessage(cache, { id: 'm-42' }, 42)
  await cache.queryClient.invalidateQueries({ queryKey: tailPage, refetchType: 'none' })
  const { pages } = await refetchedAfter(cache, [created(42)])
  expect(pages).toContain(JSON.stringify(tailPage))
})

test('an edit or a deletion refreshes a page that holds the message', async () => {
  for (const eventType of ['message.updated', 'message.deleted']) {
    const cache = openConversationCache()
    holdMessage(cache, { id: 'm-42' }, 42)
    const { pages } = await refetchedAfter(cache, [
      created(42),
      envelope(43, eventType, { actorUserId: self, messageId: 'm-42' }),
    ])
    expect(pages).toContain(JSON.stringify(tailPage))
  }
})

test('a list whose refresh failed while the server was away is read once it is back', async () => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  })
  let away = true
  const reads: string[] = []
  const stops = [taskQueryKeys.list(workspaceId), projectQueryKeys.list(workspaceId)].map(
    (queryKey) => {
      queryClient.setQueryData(queryKey, ['before'])
      return new QueryObserver(queryClient, {
        queryFn: async () => {
          reads.push(String(queryKey[2]))
          if (away) throw new Error('unreachable')
          return ['after']
        },
        queryKey,
      }).subscribe(() => undefined)
    }
  )
  const storage = memoryStorage()
  storage.setItem(`adea:workspace-events-resume:${workspaceId}`, 'cmVzdW1l.c2ln')
  storage.setItem(`adea:workspace-events-cursor:${workspaceId}`, '41')
  // The event arrives, the server goes away under its refresh, and the stream drops.
  const { fetchImpl, requested } = scriptedFetch([
    [frame(envelope(42, 'task.updated', {}), 'NDI.c2ln')],
    [],
    [],
  ])
  const retries: Array<() => void> = []
  const subscription = createWorkspaceEventSubscription({
    fetchImpl,
    queryClient,
    schedule: (run) => {
      retries.push(run)
      return () => undefined
    },
    storage,
    url,
    workspaceId,
  })
  await settle()
  expect(reads).toEqual(['tasks'])
  away = false
  // The cursor is past the event, so nothing replays it.
  retries.shift()!()
  await settle()
  expect(requested[1]).toBe(`${url}?cursor=NDI.c2ln`)
  expect(queryClient.getQueryData<string[]>(taskQueryKeys.list(workspaceId))).toEqual(['after'])
  // Only the failed read is repeated, and only once.
  retries.shift()!()
  await settle()
  expect(reads).toEqual(['tasks', 'tasks'])
  subscription.stop()
  for (const stop of stops) stop()
})

for (const [name, resume] of [
  ['its first connection', undefined],
  ['a resumed connection', 'cmVzdW1l.c2ln'],
] as const)
  test(`a list that could not be read before ${name} is read once the server answers`, async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    })
    let away = true
    const reads: string[] = []
    // The window opened offline: its first reads fail, so there is no data to show yet.
    const observe = (queryKey: readonly unknown[], failure: () => Error) =>
      new QueryObserver(queryClient, {
        queryFn: async () => {
          reads.push(String(queryKey[2]))
          if (away) throw failure()
          return ['after']
        },
        queryKey,
      }).subscribe(() => undefined)
    const stops = [
      observe(taskQueryKeys.list(workspaceId), () => new TypeError('Failed to fetch')),
      // The server's own refusal is an answer: a connection does not ask again.
      observe(projectQueryKeys.list(workspaceId), () =>
        Object.assign(new Error('Forbidden'), { status: 403 })
      ),
    ]
    const storage = memoryStorage()
    if (resume) {
      storage.setItem(`adea:workspace-events-resume:${workspaceId}`, resume)
      storage.setItem(`adea:workspace-events-cursor:${workspaceId}`, '41')
    }
    await settle()
    expect(reads).toEqual(['tasks', 'projects'])
    away = false
    const { fetchImpl } = scriptedFetch([[]])
    const subscription = createWorkspaceEventSubscription({
      fetchImpl,
      queryClient,
      schedule: () => () => undefined,
      storage,
      url,
      workspaceId,
    })
    await settle()
    expect(queryClient.getQueryData<string[]>(taskQueryKeys.list(workspaceId))).toEqual(['after'])
    expect(reads).toEqual(['tasks', 'projects', 'tasks'])
    subscription.stop()
    for (const stop of stops) stop()
  })

test('a conversation read in another window while its new message is counted does not stay unread', async () => {
  const cache = openConversationCache()
  const storage = memoryStorage()
  storage.setItem(`adea:workspace-events-resume:${workspaceId}`, 'cmVzdW1l.c2ln')
  storage.setItem(`adea:workspace-events-cursor:${workspaceId}`, '41')
  // The changed-conversation read left the server before the mark, and answers after its event.
  let answer: (() => void) | undefined
  registerReadStateReader(cache.queryClient, workspaceId, async () => {
    await new Promise<void>((resolve) => (answer = resolve))
    return {
      readState: [
        {
          channelId: openChannel,
          lastReadSequence: 41,
          latestTopLevelSequence: 42,
          manuallyUnread: false,
          threads: [],
          topLevelUnreadCount: 1,
        },
      ],
    } as never
  })
  const { fetchImpl } = scriptedFetch([
    [
      frame(
        envelope(42, 'message.created', {
          actorUserId: 'someone-else',
          channelId: openChannel,
          messageId: 'm-42',
          sequence: 42,
        }),
        'NDI.c2ln'
      ),
      frame(
        envelope(43, 'channel.read', { actorUserId: self, channelId: openChannel }),
        'NDM.c2ln'
      ),
    ],
  ])
  const subscription = createWorkspaceEventSubscription({
    fetchImpl,
    queryClient: cache.queryClient,
    schedule: () => () => undefined,
    selfUserId: () => self,
    storage,
    url,
    workspaceId,
  })
  await settle()
  expect(subscription.appliedSequence()).toBe(43)
  answer!()
  await settle()
  subscription.stop()
  const readState = cache.queryClient.getQueryData<{
    readState: { topLevelUnreadCount?: number }[]
  }>(readStateQueryKeys.detail(workspaceId))
  expect(readState?.readState[0]?.topLevelUnreadCount ?? 0).toBe(0)
  cache.stop()
})
