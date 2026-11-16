import { describe, expect, test } from 'bun:test'
import type { MessageSummary } from '@adea-ai/types'
import { QueryClient } from '@tanstack/solid-query'

import {
  channelQueryKeys,
  messageKeyChannel,
  messageQueryKeys,
  readStateQueryKeys,
  searchOpenedMessages,
} from '../../src/index'

const workspaceId = 'workspace-1'

function message(id: string, bodyText: string | undefined, extra: Partial<MessageSummary> = {}) {
  return {
    artifactIds: [],
    ...(bodyText === undefined ? {} : { bodyText }),
    channelId: 'channel-a',
    createdAt: `2026-10-31T00:00:0${id.at(-1)}.000Z`,
    deleted: false,
    id,
    mentions: [],
    sender: { kind: 'user', userId: 'user-1' },
    sequence: Number(id.at(-1)),
    updatedAt: '2026-10-31T00:00:00.000Z',
    version: 1,
    workspaceId,
    ...extra,
  } as MessageSummary
}

test('searches the opened history newest first, using only the newest version of each message', () => {
  const client = new QueryClient()
  client.setQueryData(messageQueryKeys.list(workspaceId, 'channel-a'), {
    messages: [
      message('m1', 'The Lumen plan is ready'),
      message('m2', 'nothing here'),
      message('m3', 'old lumen draft'),
      message('m4', 'deleted lumen', { deleted: true }),
      message('m5', undefined, { bodyContentRefId: 'content-1' }),
    ],
  })
  // A thread page holds a newer edit of m3 that no longer matches, and a reply that does.
  client.setQueryData(
    messageQueryKeys.page(workspaceId, 'channel-a', { threadRootMessageId: 'm1' }),
    {
      messages: [
        message('m3', 'rewritten', { version: 2 }),
        message('m6', 'a lumen reply', { threadRootMessageId: 'm1' }),
      ],
    }
  )
  client.setQueryData(messageQueryKeys.detail(workspaceId, 'm7'), {
    message: message('m7', 'lumen in channel b', { channelId: 'channel-b' }),
  })
  // Another workspace's history never leaks into this one's search.
  client.setQueryData(messageQueryKeys.list('workspace-2', 'channel-x'), {
    messages: [message('m9', 'lumen elsewhere', { workspaceId: 'workspace-2' })],
  })

  expect(
    searchOpenedMessages(client, workspaceId, 'LUMEN').map((result) => result.message.id)
  ).toEqual(['m7', 'm6', 'm1'])
  expect(
    searchOpenedMessages(client, workspaceId, 'lumen', { channelId: 'channel-a', limit: 1 })
  ).toEqual([{ message: expect.objectContaining({ id: 'm6' }), snippet: 'a lumen reply' }])
  expect(searchOpenedMessages(client, workspaceId, 'l')).toEqual([])
})

describe('messageKeyChannel', () => {
  test('names the channel of every message query key and nothing else', () => {
    expect(messageKeyChannel(messageQueryKeys.all('w', 'c'))).toBe('c')
    expect(messageKeyChannel(messageQueryKeys.list('w', 'c'))).toBe('c')
    expect(messageKeyChannel(messageQueryKeys.page('w', 'c', { limit: 50 }))).toBe('c')
    expect(messageKeyChannel(messageQueryKeys.detail('w', 'm'))).toBeUndefined()
    expect(messageKeyChannel(channelQueryKeys.detail('w', 'c'))).toBeUndefined()
    expect(messageKeyChannel(channelQueryKeys.list('w'))).toBeUndefined()
    expect(messageKeyChannel(readStateQueryKeys.detail('w'))).toBeUndefined()
  })
})
