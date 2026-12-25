import { describe, expect, test } from 'bun:test'
import { QueryClient, QueryObserver } from '@tanstack/solid-query'

import {
  channelMutationOptions,
  channelQueryKeys,
  messageMutationOptions,
  messageQueryKeys,
} from '../../src'

describe('conversation query contracts', () => {
  test('creates a topic with its own retry identity and caches only its workspace', async () => {
    const received: unknown[] = []
    const client = {
      createDirectAgentTopic: async (...input: unknown[]) => {
        received.push(input)
        return { channel: { id: 'topic-1' } }
      },
    } as never
    const queryClient = new QueryClient()
    const options = channelMutationOptions.directTopic(client, queryClient, 'w')
    const input = { agentId: 'a', idempotencyKey: 'topic-request-1', title: 'Architecture' }
    const context = options.onMutate()
    const result = await options.mutationFn(input)
    await options.onSuccess(result, undefined, context)
    expect(received).toEqual([['w', input]])
    expect(queryClient.getQueryData(channelQueryKeys.detail('w', 'topic-1'))).toEqual(result)
    expect(queryClient.getQueryData(channelQueryKeys.detail('other', 'topic-1'))).toBeUndefined()
  })
  test('turns a direct conversation into a group with the version seen and caches the group', async () => {
    const received: unknown[] = []
    const client = {
      convertToGroup: async (...input: unknown[]) => {
        received.push(input)
        return { channel: { id: 'topic-1', kind: 'group', version: 3 } }
      },
    } as never
    const queryClient = new QueryClient()
    const options = channelMutationOptions.convertToGroup(client, queryClient, 'w')
    const selection = { agents: [], humans: ['user-2'] }
    const context = options.onMutate()
    const result = await options.mutationFn({ channelId: 'topic-1', expectedVersion: 1, selection })
    await options.onSuccess(result, undefined, context)
    expect(received).toEqual([['w', 'topic-1', selection, 1]])
    expect(queryClient.getQueryData(channelQueryKeys.detail('w', 'topic-1'))).toEqual(result)
  })
  test('keeps Channel and Message caches workspace scoped', () => {
    expect(channelQueryKeys.list('w')).toEqual(['workspaces', 'w', 'channels', 'list'])
    expect(messageQueryKeys.list('w', 'c')).toEqual([
      'workspaces',
      'w',
      'channels',
      'c',
      'messages',
      'list',
    ])
  })

  test('a message sent while its conversation first loads is in it once both land', async () => {
    const queryClient = new QueryClient()
    const queryKey = messageQueryKeys.page('w', 'c', { limit: 100, tail: true })
    let answerFirst: (() => void) | undefined
    let reads = 0
    const queryFn = () => {
      reads += 1
      return reads === 1
        ? new Promise((resolve) => {
            answerFirst = () => resolve({ messages: [] })
          })
        : Promise.resolve({ messages: [{ id: 'm' }] })
    }
    const unsubscribe = new QueryObserver(queryClient, { queryFn, queryKey }).subscribe(
      () => undefined
    )
    const client = {
      createMessage: async () => ({ message: { channelId: 'c', id: 'm' } }),
    } as never
    const options = messageMutationOptions.create(client, queryClient, 'w', 'c')
    const context = options.onMutate()
    const result = await options.mutationFn({ bodyText: 'Hello', idempotencyKey: 'm' })
    const sent = options.onSuccess(result, undefined, context)
    answerFirst!()
    await sent
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(queryClient.getQueryData<unknown>(queryKey)).toEqual({ messages: [{ id: 'm' }] })
    unsubscribe()
  })

  test('invalidates one canonical Channel timeline after message creation', async () => {
    const client = {
      createMessage: async () => ({ message: { channelId: 'c', id: 'm' } }),
    } as never
    const queryClient = new QueryClient()
    const options = messageMutationOptions.create(client, queryClient, 'w', 'c')
    const context = options.onMutate()
    const result = await options.mutationFn({ bodyText: 'Hello', idempotencyKey: 'm' })
    await options.onSuccess(result, undefined, context)
    expect(queryClient.getQueryData(messageQueryKeys.detail('w', 'm'))).toEqual(result)
  })
})
