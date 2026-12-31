import { describe, expect, test } from 'bun:test'
import { QueryClient, QueryObserver } from '@tanstack/solid-query'

import {
  cachedMessageChannel,
  createWorkspaceEventSubscription,
  type WorkspaceEventEnvelope,
} from '../../src/events'
import { accountQueryKeys, messageQueryKeys, readStateQueryKeys } from '../../src/query-keys'

const workspaceId = 'workspace-index'
const url = `/api/v1/workspaces/${workspaceId}/events`

const tailPage = (channelId: string) =>
  messageQueryKeys.page(workspaceId, channelId, { limit: 100, tail: true })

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

function memoryStorage() {
  const values = new Map<string, string>()
  values.set(`adea:workspace-events-resume:${workspaceId}`, 'cmVzdW1l.c2ln')
  return {
    getItem: (key: string) => values.get(key) ?? null,
    removeItem: (key: string) => void values.delete(key),
    setItem: (key: string, value: string) => void values.set(key, value),
  }
}

function resetInvalidated(queryClient: QueryClient) {
  for (const query of queryClient.getQueryCache().getAll())
    if (query.state.isInvalidated) query.setState({ isInvalidated: false })
}

function invalidatedKeys(queryClient: QueryClient): string[] {
  return queryClient
    .getQueryCache()
    .getAll()
    .filter((query) => query.state.isInvalidated)
    .map((query) => JSON.stringify(query.queryKey))
    .toSorted()
}

/** Applies one stream chunk with real timers and returns the sorted invalidated query keys. */
async function invalidatedAfterChunk(
  queryClient: QueryClient,
  events: readonly WorkspaceEventEnvelope[]
): Promise<string[]> {
  resetInvalidated(queryClient)
  const body = events
    .map(
      (event, index) =>
        `id: ${Buffer.from(String(index + 1)).toString('base64url')}.c2ln\nevent: workspace.event\ndata: ${JSON.stringify(event)}\n\n`
    )
    .join('')
  const encoder = new TextEncoder()
  const fetchImpl = (async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(body))
          controller.close()
        },
      }),
      { status: 200 }
    )) as unknown as typeof fetch
  let resolveDone: (() => void) | undefined
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve
  })
  const subscription = createWorkspaceEventSubscription({
    fetchImpl,
    onDiagnostic: (diagnostic) => {
      if (diagnostic.event === 'disconnected') resolveDone?.()
    },
    queryClient,
    schedule: () => () => undefined,
    storage: memoryStorage(),
    url,
    workspaceId,
  })
  await done
  subscription.stop()
  await new Promise((resolve) => setTimeout(resolve, 0))
  return invalidatedKeys(queryClient)
}

function indexedCache() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retry: false } },
  })
  for (const key of [
    readStateQueryKeys.detail(workspaceId),
    accountQueryKeys.summary,
    accountQueryKeys.inbox({}),
  ])
    queryClient.setQueryData(key, {})
  return queryClient
}

describe('cached message index', () => {
  test('resolves cached message channels without rescanning pages and follows cache changes', () => {
    const queryClient = new QueryClient()
    const cache = queryClient.getQueryCache()
    const pageA = tailPage('channel-a')
    const pageB = tailPage('channel-b')
    queryClient.setQueryData(pageA, {
      messages: [{ id: 'm-a' }, { id: 'm-shared' }],
    })
    queryClient.setQueryData(pageB, {
      messages: [{ id: 'm-shared' }, { id: 'm-b' }],
    })
    // The first lookup builds the index from the cache, then resolves in constant time.
    expect(cachedMessageChannel(queryClient, workspaceId, 'm-a')).toBe('channel-a')
    expect(cachedMessageChannel(queryClient, workspaceId, 'm-b')).toBe('channel-b')
    expect(cachedMessageChannel(queryClient, workspaceId, 'm-shared')).toBe('channel-a')
    expect(cachedMessageChannel(queryClient, workspaceId, 'missing')).toBeUndefined()

    let traversals = 0
    const findAll = cache.findAll.bind(cache)
    const getAll = cache.getAll.bind(cache)
    cache.findAll = ((...args: Parameters<typeof findAll>) => {
      traversals += 1
      return findAll(...args)
    }) as typeof cache.findAll
    cache.getAll = (() => {
      traversals += 1
      return getAll()
    }) as typeof cache.getAll
    // A cached lookup must not walk the cache at all (no findAll or getAll).
    const lookup = (messageId: string) => {
      const before = traversals
      const channelId = cachedMessageChannel(queryClient, workspaceId, messageId)
      expect(traversals).toBe(before)
      return channelId
    }

    for (let index = 0; index < 100; index++)
      expect(lookup(index % 2 ? 'm-a' : 'm-b')).toBe(index % 2 ? 'channel-a' : 'channel-b')

    // A newly added page is indexed from its cache event, not from a lookup scan.
    const pageC = tailPage('channel-c')
    queryClient.setQueryData(pageC, { messages: [{ id: 'm-c' }] })
    expect(lookup('m-c')).toBe('channel-c')

    // Updates and removals keep the index in sync; earlier cache insertion wins duplicates.
    queryClient.setQueryData(pageA, { messages: [{ id: 'm-a' }] })
    expect(lookup('m-shared')).toBe('channel-b')
    queryClient.setQueryData(pageB, { messages: [{ id: 'm-b' }] })
    expect(lookup('m-shared')).toBeUndefined()
    queryClient.setQueryData(pageB, { messages: [{ id: 'm-shared' }] })
    expect(lookup('m-shared')).toBe('channel-b')
    queryClient.setQueryData(pageA, { messages: [{ id: 'm-shared' }] })
    expect(lookup('m-shared')).toBe('channel-a')

    queryClient.removeQueries({ queryKey: pageA, exact: true })
    expect(lookup('m-shared')).toBe('channel-b')
    queryClient.removeQueries({ queryKey: pageB, exact: true })
    expect(lookup('m-shared')).toBeUndefined()
    queryClient.removeQueries({ queryKey: pageC, exact: true })
    // Removing the last page dropped the workspace index; the next lookup rebuilds once from cache.
    const beforeRebuild = traversals
    queryClient.setQueryData(pageA, { messages: [{ id: 'm-rebuilt' }] })
    expect(cachedMessageChannel(queryClient, workspaceId, 'm-rebuilt')).toBe('channel-a')
    expect(traversals).toBe(beforeRebuild + 1)
  })

  test('a page someone is looking at stays in the index while its observers come and go', async () => {
    const queryClient = indexedCache()
    const shown = tailPage('channel-a')
    const other = tailPage('channel-b')
    queryClient.setQueryData(shown, { messages: [{ id: 'm-a' }] })
    queryClient.setQueryData(other, { messages: [{ id: 'm-b' }] })
    // The first lookup builds the index; the page is then mounted, refetched and unmounted.
    expect(cachedMessageChannel(queryClient, workspaceId, 'm-a')).toBe('channel-a')
    const observer = new QueryObserver(queryClient, { queryKey: shown, enabled: false })
    const stop = observer.subscribe(() => undefined)
    expect(cachedMessageChannel(queryClient, workspaceId, 'm-a')).toBe('channel-a')
    queryClient.setQueryData(shown, { messages: [{ id: 'm-a' }, { id: 'm-new' }] })
    expect(cachedMessageChannel(queryClient, workspaceId, 'm-new')).toBe('channel-a')
    // Someone else's edit and deletion name only the message, and still refresh the open page.
    for (const eventType of ['message.updated', 'message.deleted'])
      expect(
        await invalidatedAfterChunk(queryClient, [
          envelope(1, eventType, { actorUserId: 'someone-else', messageId: 'm-a' }),
        ])
      ).toContain(JSON.stringify(shown))
    stop()
    expect(cachedMessageChannel(queryClient, workspaceId, 'm-a')).toBe('channel-a')
  })

  test('malformed pages and non-message queries stay out of the index', () => {
    const queryClient = new QueryClient()
    queryClient.setQueryData(tailPage('channel-a'), {
      messages: [null, { id: 7 }, { id: 'm-1' }, { id: 'm-1' }],
    })
    queryClient.setQueryData(tailPage('channel-b'), {
      notMessages: [{ id: 'm-1' }],
    })
    queryClient.setQueryData(messageQueryKeys.list(workspaceId, 'channel-c'), {
      messages: [{ id: 'm-list' }],
    })
    queryClient.setQueryData(messageQueryKeys.detail(workspaceId, 'm-detail'), {
      message: { id: 'm-detail' },
    })
    expect(cachedMessageChannel(queryClient, workspaceId, 'm-1')).toBe('channel-a')
    expect(cachedMessageChannel(queryClient, workspaceId, '7')).toBeUndefined()
    expect(cachedMessageChannel(queryClient, workspaceId, 'm-list')).toBe('channel-c')
    expect(cachedMessageChannel(queryClient, workspaceId, 'm-detail')).toBeUndefined()
  })

  test('message update, delete and create invalidations use the indexed channel', async () => {
    const queryClient = indexedCache()
    const pageA = tailPage('channel-a')
    const pageB = tailPage('channel-b')
    const pageC = tailPage('channel-c')
    queryClient.setQueryData(pageA, {
      messages: [{ id: 'm-a1' }, { id: 'm-shared' }],
    })
    queryClient.setQueryData(pageB, {
      messages: [{ id: 'm-shared' }, { id: 'm-b1' }],
    })
    queryClient.setQueryData(pageC, { messages: [{ id: 'm-c1' }] })
    expect(cachedMessageChannel(queryClient, workspaceId, 'm-shared')).toBe('channel-a')
    const cache = queryClient.getQueryCache()
    let findAllCalls = 0
    const findAll = cache.findAll.bind(cache)
    cache.findAll = ((...args: Parameters<typeof findAll>) => {
      findAllCalls += 1
      return findAll(...args)
    }) as typeof cache.findAll

    const invalidated = await invalidatedAfterChunk(queryClient, [
      envelope(1, 'message.updated', { actorUserId: 'user', messageId: 'm-a1' }),
      envelope(2, 'message.deleted', { actorUserId: 'user', messageId: 'm-b1' }),
      envelope(3, 'message.created', {
        actorUserId: 'user',
        channelId: 'channel-c',
        messageId: 'm-new',
        sequence: 9,
      }),
      envelope(4, 'message.updated', { actorUserId: 'user', messageId: 'm-missing' }),
      envelope(5, 'message.updated', { actorUserId: 'user', messageId: 'm-shared' }),
    ])
    expect(invalidated).toEqual(
      [
        pageA,
        pageB,
        pageC,
        readStateQueryKeys.detail(workspaceId),
        accountQueryKeys.summary,
        accountQueryKeys.inbox({}),
      ]
        .map((key) => JSON.stringify(key))
        .toSorted()
    )
    // The ten disjoint refresh filters are invalidated with a bounded number of
    // cache walks, not one full walk per filter (which would take ~30 findAll calls).
    expect(findAllCalls).toBeLessThanOrEqual(10)
  })

  test('stale pages and evicted queries stop resolving a message', async () => {
    const queryClient = indexedCache()
    const pageA = tailPage('channel-a')
    const pageB = tailPage('channel-b')
    queryClient.setQueryData(pageA, { messages: [{ id: 'm-1' }] })
    queryClient.setQueryData(pageB, { messages: [{ id: 'm-1' }] })
    expect(cachedMessageChannel(queryClient, workspaceId, 'm-1')).toBe('channel-a')

    // The earlier holder no longer holds the message: it resolves to the remaining page.
    queryClient.setQueryData(pageA, { messages: [{ id: 'm-other' }] })
    expect(cachedMessageChannel(queryClient, workspaceId, 'm-1')).toBe('channel-b')
    expect(
      await invalidatedAfterChunk(queryClient, [
        envelope(1, 'message.updated', { actorUserId: 'user', messageId: 'm-1' }),
      ])
    ).toEqual([JSON.stringify(pageB)])

    // Removing the last page drops the message: the event refreshes only unread state.
    queryClient.removeQueries({ queryKey: pageB, exact: true })
    expect(cachedMessageChannel(queryClient, workspaceId, 'm-1')).toBeUndefined()
    expect(
      await invalidatedAfterChunk(queryClient, [
        envelope(1, 'message.deleted', { actorUserId: 'user', messageId: 'm-1' }),
      ])
    ).toEqual(
      [readStateQueryKeys.detail(workspaceId), accountQueryKeys.summary, accountQueryKeys.inbox({})]
        .map((key) => JSON.stringify(key))
        .toSorted()
    )
  })
})
