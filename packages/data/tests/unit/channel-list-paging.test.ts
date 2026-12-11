import { expect, test } from 'bun:test'
import type { ChannelSummary } from '@adea-ai/types'
import { channelQueryOptions, CHANNEL_LIST_PAGE_LIMIT } from '../../src/index'
import { mergeChangedReadState } from '../../src/read-state-delta'

const channel = (id: string, sortOrder: number) => ({ id, sortOrder }) as unknown as ChannelSummary
const stateOf = (channelId: string, unread: number) =>
  ({ channelId, topLevelUnreadCount: unread }) as never

test('the channel list is read in bounded pages and kept in the unpaged order', async () => {
  const asked: unknown[] = []
  const pages: Record<string, { channels: ChannelSummary[]; nextAfter: string | null }> = {
    first: { channels: [channel('a', 2), channel('b', 0)], nextAfter: 'b' },
    b: { channels: [channel('c', 1), channel('d', 0)], nextAfter: null },
  }
  const client = {
    listChannels: async () => {
      throw new Error('the unpaged list is not read')
    },
    listChannelsPage: async (_workspaceId: string, options: { after?: string; limit: number }) => {
      asked.push(options)
      return pages[options.after ?? 'first']!
    },
  } as never
  const listed = await channelQueryOptions.list(client, 'w').queryFn()
  expect(asked).toEqual([
    { limit: CHANNEL_LIST_PAGE_LIMIT },
    { limit: CHANNEL_LIST_PAGE_LIMIT, after: 'b' },
  ])
  expect(listed.map((entry) => entry.id)).toEqual(['b', 'd', 'c', 'a'])
})

test('a client without paging reads the whole list as before', async () => {
  const client = { listChannels: async () => [channel('a', 0)] } as never
  expect((await channelQueryOptions.list(client, 'w').queryFn()).map((entry) => entry.id)).toEqual([
    'a',
  ])
})

test('a changed-conversations answer replaces only the conversations it names', () => {
  const previous = { readState: [stateOf('a', 0), stateOf('b', 0), stateOf('c', 0)] }
  const merged = mergeChangedReadState(previous, ['b', 'c', 'd'], {
    // `c` is gone for this reader; `x` was not asked for and is ignored.
    readState: [stateOf('b', 2), stateOf('d', 1), stateOf('x', 9)],
  })
  expect(merged.readState).toEqual([stateOf('a', 0), stateOf('b', 2), stateOf('d', 1)])
})
