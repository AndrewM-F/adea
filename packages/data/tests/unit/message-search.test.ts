import { describe, expect, test } from 'bun:test'
import { encodeOctySuggestion, octyProactiveSenderId, type MessageSummary } from '@adea-ai/types'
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

test('a snippet never cuts an emoji in half', () => {
  const client = new QueryClient()
  client.setQueryData(messageQueryKeys.list(workspaceId, 'channel-a'), {
    // The 60 characters before the match and the 100 after it both end inside an emoji.
    messages: [message('m1', `${'🎉'.repeat(40)}!lumen!${'🎉'.repeat(80)}`)],
  })
  const [match] = searchOpenedMessages(client, workspaceId, 'lumen')
  expect(match!.snippet).toContain('🎉!lumen!🎉')
  expect(match!.snippet.isWellFormed()).toBe(true)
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

test('matches text however its accents are stored, and keeps the excerpt on the match', () => {
  const client = new QueryClient()
  const search = (bodyText: string, query: string) => {
    client.setQueryData(messageQueryKeys.list(workspaceId, 'channel-a'), {
      messages: [message('m1', bodyText)],
    })
    return searchOpenedMessages(client, workspaceId, query)[0]?.snippet
  }
  // A pasted macOS filename spells é as two code points; a typed one is a single code point.
  expect(search('the re\u0301sume\u0301 draft', 'r\u00e9sum\u00e9')).toBe(
    'the r\u00e9sum\u00e9 draft'
  )
  // Lower-casing İ makes it longer, which moved the excerpt off the match.
  expect(search(`${'İ'.repeat(80)} lumen${' z'.repeat(80)}`, 'lumen')).toBe(
    `…${'İ'.repeat(59)} lumen${' z'.repeat(50)}…`
  )
})

test('a message opened in one cached page is found though another still holds it sealed', () => {
  const client = new QueryClient()
  // Read before the machine's key arrived, and not read again since: nothing shows this page now.
  client.setQueryData(
    messageQueryKeys.page(workspaceId, 'channel-a', { beforeSequence: 9, limit: 100 }),
    { messages: [message('m1', undefined, { bodySealed: {} as never })] }
  )
  client.setQueryData(
    messageQueryKeys.page(workspaceId, 'channel-a', { beforeSequence: 12, limit: 100 }),
    { messages: [message('m1', 'the lumen plan', { bodySealed: {} as never })] }
  )
  expect(
    searchOpenedMessages(client, workspaceId, 'lumen').map((result) => result.message.id)
  ).toEqual(['m1'])
})

test('a suggested task is not a message to find', () => {
  const client = new QueryClient()
  client.setQueryData(messageQueryKeys.list(workspaceId, 'channel-a'), {
    messages: [
      message('m1', encodeOctySuggestion({ title: 'Review the lumen plan', why: 'It waits.' }), {
        sender: { kind: 'system', systemId: octyProactiveSenderId('suggestion') },
      }),
      message('m2', 'The lumen brief', {
        sender: { kind: 'system', systemId: octyProactiveSenderId('brief') },
      }),
    ],
  })
  expect(
    searchOpenedMessages(client, workspaceId, 'lumen').map((result) => result.message.id)
  ).toEqual(['m2'])
})
