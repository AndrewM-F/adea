import { expect, test } from 'bun:test'
import { MutationObserver, QueryClient, QueryObserver } from '@tanstack/solid-query'

import { readStateMutationOptions, readStateQueryKeys } from '../../src'

const workspaceId = 'marks-workspace'
const queryKey = readStateQueryKeys.detail(workspaceId)

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 5))

/** The server's read state while the named conversations are unread. */
const answer = (...unread: string[]) => ({
  readState: ['a', 'b'].map((channelId) => ({ channelId, unread: unread.includes(channelId) })),
})
const unreadIn = (queries: QueryClient) =>
  queries
    .getQueryData<ReturnType<typeof answer>>(queryKey)
    ?.readState.filter(({ unread }) => unread)
    .map(({ channelId }) => channelId)

test('a refresh that started before a conversation was read cannot make it unread again', async () => {
  const queries = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } })
  queries.setQueryData(queryKey, answer('a'))
  const stale = deferred<ReturnType<typeof answer>>()
  let reads = 0
  const observer = new QueryObserver(queries, {
    queryFn: () => (++reads === 1 ? stale.promise : Promise.resolve(answer())),
    queryKey,
  })
  const unsubscribe = observer.subscribe(() => undefined)
  void queries.invalidateQueries({ queryKey })
  const client = { setChannelReadState: async () => answer() } as never
  await new MutationObserver(
    queries,
    readStateMutationOptions.channel(client, queries, workspaceId)
  ).mutate({ action: 'read', channelId: 'a' })
  expect(unreadIn(queries)).toEqual([])
  stale.resolve(answer('a'))
  await settle()
  expect(unreadIn(queries)).toEqual([])
  unsubscribe()
  queries.clear()
})

test('marks answered out of order leave both conversations read', async () => {
  const queries = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } })
  queries.setQueryData(queryKey, answer('a', 'b'))
  let reads = 0
  const observer = new QueryObserver(queries, {
    queryFn: async () => {
      reads += 1
      return answer()
    },
    queryKey,
  })
  const unsubscribe = observer.subscribe(() => undefined)
  const first = deferred<ReturnType<typeof answer>>()
  const second = deferred<ReturnType<typeof answer>>()
  const client = {
    setChannelReadState: (_workspaceId: string, channelId: string) =>
      channelId === 'a' ? first.promise : second.promise,
  } as never
  const mark = (channelId: string) =>
    new MutationObserver(
      queries,
      readStateMutationOptions.channel(client, queries, workspaceId)
    ).mutate({ action: 'read', channelId })
  const marks = [mark('a'), mark('b')]
  second.resolve(answer())
  await settle()
  // Answered before the second conversation was marked, delivered after it.
  first.resolve(answer('b'))
  await Promise.all(marks)
  expect(unreadIn(queries)).toEqual([])
  await settle()
  expect(unreadIn(queries)).toEqual([])
  // The two overlapped, so neither answer is sure to hold both: one read settles it.
  expect(reads).toBe(1)

  // A mark on its own is taken from its answer alone.
  await new MutationObserver(
    queries,
    readStateMutationOptions.all(
      { markAllRead: async () => answer() } as never,
      queries,
      workspaceId
    )
  ).mutate()
  await settle()
  expect(reads).toBe(1)
  unsubscribe()
  queries.clear()
})

/** One conversation's entry as the server answers it: `newest` is its last message. */
const entry = (channelId: string, newest: number, read: number, markedAt?: string) => ({
  channelId,
  lastReadSequence: read,
  latestTopLevelSequence: newest,
  threads: [],
  unread: newest > read,
  ...(markedAt ? { updatedAt: markedAt } : {}),
})
const shown = (queries: QueryClient) =>
  queries
    .getQueryData<{ readState: ReturnType<typeof entry>[] }>(queryKey)
    ?.readState.filter(({ unread }) => unread)
    .map(({ channelId }) => channelId)

test('a mark answered before another conversation got a message leaves that one unread', async () => {
  const queries = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } })
  queries.setQueryData(queryKey, { readState: [entry('a', 1, 0), entry('b', 1, 1)] })
  let reads = 0
  const observer = new QueryObserver(queries, {
    queryFn: async () => {
      reads += 1
      return { readState: [entry('a', 1, 1), entry('b', 2, 1)] }
    },
    queryKey,
  })
  const unsubscribe = observer.subscribe(() => undefined)
  const late = deferred<unknown>()
  const marking = new MutationObserver(
    queries,
    readStateMutationOptions.channel(
      { setChannelReadState: () => late.promise } as never,
      queries,
      workspaceId
    )
  ).mutate({ action: 'read', channelId: 'a' })
  await settle()
  // The event stream brings b's new message, read on its own, before the mark's older answer lands.
  queries.setQueryData(queryKey, { readState: [entry('a', 1, 0), entry('b', 2, 1)] })
  late.resolve({ readState: [entry('a', 1, 1), entry('b', 1, 1)] })
  await marking
  expect(shown(queries)).toEqual(['b'])
  await settle()
  expect(shown(queries)).toEqual(['b'])
  // The answer says all there is to know about a, so nothing is read again.
  expect(reads).toBe(0)
  unsubscribe()
  queries.clear()
})

test('a mark answered before its own conversation got a message is settled by one read', async () => {
  const queries = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } })
  queries.setQueryData(queryKey, { readState: [entry('a', 1, 0)] })
  let reads = 0
  const observer = new QueryObserver(queries, {
    queryFn: async () => {
      reads += 1
      return { readState: [entry('a', 2, 1)] }
    },
    queryKey,
  })
  const unsubscribe = observer.subscribe(() => undefined)
  const late = deferred<unknown>()
  const marking = new MutationObserver(
    queries,
    readStateMutationOptions.channel(
      { setChannelReadState: () => late.promise } as never,
      queries,
      workspaceId
    )
  ).mutate({ action: 'read', channelId: 'a', lastReadSequence: 1 })
  await settle()
  queries.setQueryData(queryKey, { readState: [entry('a', 2, 0)] })
  late.resolve({ readState: [entry('a', 1, 1)] })
  await marking
  await settle()
  expect(shown(queries)).toEqual(['a'])
  expect(reads).toBe(1)
  unsubscribe()
  queries.clear()
})

test('Mark all read does not undo a message or a mark that came after it', async () => {
  const queries = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } })
  queries.setQueryData(queryKey, {
    readState: [entry('a', 1, 0), entry('b', 1, 0), entry('c', 1, 0)],
  })
  const late = deferred<unknown>()
  const marking = new MutationObserver(
    queries,
    readStateMutationOptions.all({ markAllRead: () => late.promise } as never, queries, workspaceId)
  ).mutate()
  await settle()
  // Meanwhile b got a message and c was marked unread in another window.
  const unreadC = { ...entry('c', 1, 0, '2026-12-25T00:00:02.000Z'), manuallyUnread: true }
  queries.setQueryData(queryKey, { readState: [entry('a', 1, 0), entry('b', 2, 0), unreadC] })
  const at = '2026-12-25T00:00:01.000Z'
  late.resolve({ readState: [entry('a', 1, 1, at), entry('b', 1, 1, at), entry('c', 1, 1, at)] })
  await marking
  expect(shown(queries)).toEqual(['b', 'c'])
  queries.clear()
})

test("a mark answered with its own conversation alone keeps every other one's state", async () => {
  const queries = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } })
  const late = { a: deferred<unknown>(), b: deferred<unknown>() }
  const mark = (channelId: 'a' | 'b') =>
    new MutationObserver(
      queries,
      readStateMutationOptions.channel(
        { setChannelReadState: () => late[channelId].promise } as never,
        queries,
        workspaceId
      )
    ).mutate({ action: 'read', channelId })
  const only = (channelId: string) => ({ readState: [entry(channelId, 1, 1)], partial: true })

  // Nothing read yet: one conversation is not the workspace's read state.
  const early = mark('a')
  late.a.resolve(only('a'))
  await early
  expect(queries.getQueryData(queryKey)).toBeUndefined()

  late.a = deferred()
  queries.setQueryData(queryKey, {
    readState: [entry('a', 1, 0), entry('b', 1, 0), entry('c', 1, 0)],
  })
  const marks = [mark('a'), mark('b')]
  // Answered in the other order, neither takes the other's mark away.
  late.b.resolve(only('b'))
  await settle()
  expect(shown(queries)).toEqual(['a', 'c'])
  late.a.resolve(only('a'))
  await Promise.all(marks)
  expect(shown(queries)).toEqual(['c'])
  queries.clear()
})
