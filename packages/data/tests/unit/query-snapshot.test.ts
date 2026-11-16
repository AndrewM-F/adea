import { describe, expect, test } from 'bun:test'
import type { ChannelSummary, MessageSummary } from '@adea-ai/types'
import { QueryClient } from '@tanstack/solid-query'

import {
  agentQueryOptions,
  channelQueryOptions,
  messageQueryOptions,
  readStateMutationOptions,
  readStateQueryKeys,
  readStateQueryOptions,
  taskQueryOptions,
} from '../../src'
import { QuerySnapshot, sameData } from '../../src/query-snapshot'

const channel = (id: string, title = id): ChannelSummary =>
  ({
    createdAt: '2026-01-01T00:00:00.000Z',
    id,
    isPrimaryProjectChannel: false,
    kind: 'project',
    lifecycleState: 'active',
    participants: [{ kind: 'user', userId: 'u' }],
    projectId: 'p',
    sortOrder: 0,
    title,
    updatedAt: '2026-01-01T00:00:00.000Z',
    version: 1,
    visibility: 'workspace',
    workspaceId: 'w',
  }) as ChannelSummary

const readStateEntry = (channelId: string, unread: number) => ({
  channelId,
  lastReadSequence: 1,
  latestTopLevelSequence: 1 + unread,
  manuallyUnread: false,
  threadUnreadCount: 0,
  threads: [],
  topLevelUnreadCount: unread,
  unread: unread > 0,
  workspaceId: 'w',
})

const message = (id: string, sequence: number) =>
  ({
    artifactIds: [],
    channelId: 'c',
    createdAt: '2026-01-01T00:00:00.000Z',
    deleted: false,
    id,
    mentions: [],
    sender: { kind: 'user', userId: 'u' },
    sequence,
    updatedAt: '2026-01-01T00:00:00.000Z',
    version: 1,
    workspaceId: 'w',
  }) as unknown as MessageSummary

// Solid's store walks and proxies only objects whose prototype is Object.prototype, null, or an
// array (`isWrappable` in solid-js/store).
const solidWalks = (value: object) => {
  const prototype = Object.getPrototypeOf(value)
  return prototype === null || prototype === Object.prototype || Array.isArray(value)
}

describe('query snapshots', () => {
  test('a refetched channel list keeps unchanged channels, and the list when nothing changed', async () => {
    let rows = [channel('a'), channel('b')]
    const api = { listChannels: async () => rows.map((row) => ({ ...row })) } as never
    const queryClient = new QueryClient()
    const options = channelQueryOptions.list(api, 'w')
    const first = await queryClient.fetchQuery(options)
    expect(first.map((entry) => entry.id)).toEqual(['a', 'b'])
    expect(first.every((entry) => entry instanceof QuerySnapshot && !solidWalks(entry))).toBe(true)
    expect(first.conversationWorkspaceId).toBe('w')

    const unchanged = await queryClient.fetchQuery({ ...options, staleTime: 0 })
    expect(unchanged).toBe(first)

    rows = [channel('a'), channel('b', 'Renamed'), channel('c')]
    const changed = await queryClient.fetchQuery({ ...options, staleTime: 0 })
    expect(changed).not.toBe(first)
    expect(changed[0]).toBe(first[0]!)
    expect(changed[1]).not.toBe(first[1]!)
    expect(changed[1]!.title).toBe('Renamed')
    expect(changed.conversationAudienceEpoch).toBe(first.conversationAudienceEpoch)
  })

  test('a refetched message page is one snapshot and keeps unchanged messages', async () => {
    let page = { messages: [message('m1', 1), message('m2', 2)] }
    const api = {
      listMessages: async () => ({ ...page, messages: page.messages.map((row) => ({ ...row })) }),
    } as never
    const queryClient = new QueryClient()
    const options = messageQueryOptions.list(api, 'w', 'c', { limit: 100, tail: true })
    const first = await queryClient.fetchQuery(options)
    expect(solidWalks(first)).toBe(false)
    expect(first.messages.map((entry) => entry.id)).toEqual(['m1', 'm2'])

    expect(await queryClient.fetchQuery({ ...options, staleTime: 0 })).toBe(first)

    page = { messages: [message('m1', 1), message('m2', 2), message('m3', 3)] }
    const next = await queryClient.fetchQuery({ ...options, staleTime: 0 })
    expect(next).not.toBe(first)
    expect(solidWalks(next)).toBe(false)
    expect(next.messages[0]).toBe(first.messages[0]!)
    expect(next.messages[1]).toBe(first.messages[1]!)
    expect(next.messages).toHaveLength(3)
  })

  test('compares data by value and ignores prototypes', () => {
    expect(sameData({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] })).toBe(true)
    expect(sameData({ a: [1, { b: 2 }] }, { a: [1, { b: 3 }] })).toBe(false)
    expect(sameData({ a: 1 }, { a: 1, b: undefined })).toBe(false)
    expect(sameData([1], { 0: 1 })).toBe(false)
    expect(sameData(Object.assign(new QuerySnapshot(), { a: 1 }), { a: 1 })).toBe(true)
  })

  test('the read state is one snapshot that keeps unchanged entries, and itself when nothing changed', async () => {
    let rows = [readStateEntry('a', 0), readStateEntry('b', 2)]
    const response = () => ({ readState: rows.map((row) => ({ ...row, threads: [] })) })
    const api = { getReadState: async () => response(), markAllRead: async () => response() }
    const queryClient = new QueryClient()
    const options = readStateQueryOptions.detail(api as never, 'w')
    const first = await queryClient.fetchQuery(options)
    expect(solidWalks(first)).toBe(false)
    expect(first.readState.map((state) => state.channelId)).toEqual(['a', 'b'])

    expect(await queryClient.fetchQuery({ ...options, staleTime: 0 })).toBe(first)

    rows = [readStateEntry('a', 0), readStateEntry('b', 3)]
    const changed = await queryClient.fetchQuery({ ...options, staleTime: 0 })
    expect(changed).not.toBe(first)
    expect(solidWalks(changed)).toBe(false)
    expect(changed.readState[0]).toBe(first.readState[0]!)
    expect(changed.readState[1]!.topLevelUnreadCount).toBe(3)

    // A mark-read answer goes through the same sharing.
    const mutation = readStateMutationOptions.all(api as never, queryClient, 'w')
    mutation.onSuccess(response(), undefined, mutation.onMutate())
    expect(queryClient.getQueryData(readStateQueryKeys.detail('w'))).toBe(changed)
  })

  test('agent and task lists hold snapshot records shared across refetches', async () => {
    let agents = [
      { id: 'a1', name: 'One' },
      { id: 'a2', name: 'Two' },
    ]
    let tasks = [{ id: 't1', title: 'First', dependencyIds: [] }]
    const api = {
      listAgents: async () => agents.map((agent) => ({ ...agent })),
      listTasks: async () => tasks.map((task) => ({ ...task, dependencyIds: [] })),
    } as never
    const queryClient = new QueryClient()
    const agentOptions = agentQueryOptions.list(api, 'w')
    const taskOptions = taskQueryOptions.list(api, 'w')
    const firstAgents = await queryClient.fetchQuery(agentOptions)
    const firstTasks = await queryClient.fetchQuery(taskOptions)
    expect(firstAgents.every((agent) => !solidWalks(agent))).toBe(true)
    expect(firstTasks.every((task) => !solidWalks(task))).toBe(true)

    expect(await queryClient.fetchQuery({ ...agentOptions, staleTime: 0 })).toBe(firstAgents)
    expect(await queryClient.fetchQuery({ ...taskOptions, staleTime: 0 })).toBe(firstTasks)

    agents = [
      { id: 'a1', name: 'One' },
      { id: 'a2', name: 'Renamed' },
    ]
    tasks = [...tasks, { id: 't2', title: 'Second', dependencyIds: [] }]
    const nextAgents = await queryClient.fetchQuery({ ...agentOptions, staleTime: 0 })
    const nextTasks = await queryClient.fetchQuery({ ...taskOptions, staleTime: 0 })
    expect(nextAgents[0]).toBe(firstAgents[0]!)
    expect(nextAgents[1]!.name).toBe('Renamed')
    expect(nextTasks[0]).toBe(firstTasks[0]!)
    expect(nextTasks).toHaveLength(2)
  })
})
