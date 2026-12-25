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
