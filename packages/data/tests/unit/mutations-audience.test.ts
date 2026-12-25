import { afterEach, expect, test } from 'bun:test'
import { workspaceStore } from '@adea-ai/state'
import { MutationObserver, QueryClient, QueryObserver } from '@tanstack/solid-query'

import {
  channelMutationOptions,
  channelQueryKeys,
  messageMutationOptions,
  messageQueryKeys,
  messageQueryOptions,
  readStateMutationOptions,
  readStateQueryKeys,
} from '../../src'

const workspaceId = 'audience-mutation-workspace'
const initialState = { ...workspaceStore.getState() }
afterEach(() => workspaceStore.setState(initialState, true))

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

test('an accepted message response arriving after audience revocation cannot restore its body', async () => {
  const started = deferred<void>()
  const response = deferred<{ message: { id: string; channelId: string; bodyText: string } }>()
  const client = {
    createMessage: () => {
      started.resolve()
      return response.promise
    },
  } as never
  const queries = new QueryClient()
  const mutation = new MutationObserver(
    queries,
    messageMutationOptions.create(client, queries, workspaceId, 'channel')
  )
  const pending = mutation.mutate({ bodyText: 'REVOKED-BODY', idempotencyKey: 'message' })
  await started.promise
  workspaceStore.getState().invalidateConversationAudience(workspaceId)
  response.resolve({ message: { id: 'message', channelId: 'channel', bodyText: 'REVOKED-BODY' } })
  await pending
  expect(queries.getQueryData(messageQueryKeys.detail(workspaceId, 'message'))).toBeUndefined()
  queries.clear()
})

test('a send settles with its own answer, not with the re-read of the transcript it starts', async () => {
  let reads = 0
  const rereading = deferred<void>()
  const reread = deferred<{ messages: never[] }>()
  const client = {
    createMessage: async () => ({ message: { id: 'message', channelId: 'channel' } }),
    listMessages: () => {
      reads += 1
      if (reads === 1) return Promise.resolve({ messages: [] })
      rereading.resolve()
      return reread.promise
    },
  } as never
  const queries = new QueryClient()
  const options = messageQueryOptions.list(client, workspaceId, 'channel', { tail: true })
  const loaded = deferred<void>()
  const stop = new QueryObserver(queries, options).subscribe(({ isSuccess }) => {
    if (isSuccess) loaded.resolve()
  })
  await loaded.promise
  const mutation = new MutationObserver(
    queries,
    messageMutationOptions.create(client, queries, workspaceId, 'channel')
  )
  let settled = false
  const sent = mutation.mutate({ bodyText: 'Hello', idempotencyKey: 'message' }).then(() => {
    settled = true
  })
  await rereading.promise
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(settled).toBe(true)
  reread.resolve({ messages: [] })
  await sent
  stop()
  queries.clear()
})

test('late channel and read-state mutations cannot recreate revoked cache entries', async () => {
  const channelStarted = deferred<void>()
  const readStarted = deferred<void>()
  const channelResponse = deferred<{ channel: { id: string; title: string } }>()
  const readResponse = deferred<{ readState: { channelId: string }[] }>()
  const client = {
    updateChannel: () => {
      channelStarted.resolve()
      return channelResponse.promise
    },
    markAllRead: () => {
      readStarted.resolve()
      return readResponse.promise
    },
  } as never
  const queries = new QueryClient()
  const channel = new MutationObserver(
    queries,
    channelMutationOptions.update(client, queries, workspaceId)
  )
  const read = new MutationObserver(
    queries,
    readStateMutationOptions.all(client, queries, workspaceId)
  )
  const channelPending = channel.mutate({
    channelId: 'channel',
    expectedVersion: 1,
    update: { title: 'REVOKED-TITLE' },
  })
  const readPending = read.mutate()
  await Promise.all([channelStarted.promise, readStarted.promise])
  workspaceStore.getState().invalidateConversationAudience(workspaceId)
  channelResponse.resolve({ channel: { id: 'channel', title: 'REVOKED-TITLE' } })
  readResponse.resolve({ readState: [{ channelId: 'channel' }] })
  await Promise.all([channelPending, readPending])
  expect(queries.getQueryData(channelQueryKeys.detail(workspaceId, 'channel'))).toBeUndefined()
  expect(queries.getQueryData(readStateQueryKeys.detail(workspaceId))).toBeUndefined()
  queries.clear()
})
