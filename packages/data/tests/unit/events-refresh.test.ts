import { expect, test } from 'bun:test'
import { type Query, QueryClient, QueryObserver } from '@tanstack/solid-query'

import { registerReadStateReader } from '../../src/read-state-delta'
import { addressedTurnQueryKeys } from '../../src/addressed-turns'
import {
  createWorkspaceEventSubscription,
  type WorkspaceEventDiagnostic,
  type WorkspaceEventEnvelope,
} from '../../src/events'
import {
  agentQueryKeys,
  artifactQueryKeys,
  channelQueryKeys,
  messageQueryKeys,
  projectQueryKeys,
  readStateQueryKeys,
  taskQueryKeys,
} from '../../src/index'
import { controlPlaneQueryKeys } from '../../src/control-plane'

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
    controlPlaneQueryKeys.providerKeys(workspaceId),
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
  // Plane provider keys have no event coverage and keep their own staleness.
  expect(cache.fetched).toContain(JSON.stringify(channelQueryKeys.list(workspaceId)))
  expect(cache.fetched).toContain(JSON.stringify(taskQueryKeys.list(workspaceId)))
  expect(cache.fetched).not.toContain(
    JSON.stringify(controlPlaneQueryKeys.providerKeys(workspaceId))
  )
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
  expect(cache.fetched).not.toContain(
    JSON.stringify(controlPlaneQueryKeys.providerKeys(workspaceId))
  )
  expect(cache.invalidated()).not.toContain(
    JSON.stringify(controlPlaneQueryKeys.providerKeys(workspaceId))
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
  cache.stop()
  return { asked, pages: cache.fetched.filter((key) => key.includes('"messages"')) }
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

test('a new message the cache already holds as read asks the server nothing again', async () => {
  const cache = openConversationCache()
  holdMessage(cache, { id: 'm-42' }, 42)
  expect(await refetchedAfter(cache, [created(42)])).toEqual({ asked: [], pages: [] })
})

test('a held message that is unread, or a thread reply, still refreshes read state', async () => {
  const unread = openConversationCache()
  holdMessage(unread, { id: 'm-42' }, 41)
  expect(await refetchedAfter(unread, [created(42)])).toEqual({ asked: [openChannel], pages: [] })

  const reply = openConversationCache()
  holdMessage(reply, { id: 'm-42', threadRootMessageId: 'root' }, 42)
  // The open thread does not hold its new reply yet; the tail page does.
  expect(await refetchedAfter(reply, [created(42)])).toEqual({
    asked: [openChannel],
    pages: [JSON.stringify(threadPage)],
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
