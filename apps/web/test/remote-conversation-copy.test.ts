import { describe, expect, test } from 'bun:test'
import { encodeOctySuggestion, octyProactiveSenderId, type OpenedMessage } from '@adea-ai/types'

import {
  conversationMarkdown,
  copyFileName,
  readConversation,
} from '../src/lib/remote-conversation-copy'

const message = (sequence: number, extra: Partial<OpenedMessage> = {}): OpenedMessage => ({
  artifactIds: [],
  bodyText: `Text ${sequence}`,
  channelId: 'chn',
  createdAt: '2026-12-25T02:00:00.000Z',
  deleted: false,
  id: `m-${sequence}`,
  mentions: [],
  sender: { kind: 'user', userId: 'me' },
  sequence,
  updatedAt: '2026-12-25T02:00:00.000Z',
  version: 1,
  workspaceId: 'ws',
  ...extra,
})

/** A server holding `count` messages, answering pages the way the API does. */
function server(count: number) {
  const asked: unknown[] = []
  return {
    asked,
    client: {
      listMessages: async (
        _workspace: string,
        _channel: string,
        options: { beforeSequence?: number; limit?: number } = {}
      ) => {
        asked.push(options)
        const end = (options.beforeSequence ?? count + 1) - 1
        const start = Math.max(1, end - options.limit! + 1)
        const messages = Array.from({ length: end - start + 1 }, (_, index) =>
          message(start + index)
        )
        return { messages, ...(start > 1 ? { nextBeforeSequence: start } : {}) }
      },
    },
  }
}

describe('a copy of a conversation', () => {
  test('reads every page back to the first message, in order', async () => {
    const { client, asked } = server(230)
    const copy = await readConversation(client, 'ws', 'chn')
    expect(copy.whole).toBe(true)
    expect(copy.messages.map(({ sequence }) => sequence)).toEqual(
      Array.from({ length: 230 }, (_, index) => index + 1)
    )
    expect(asked).toEqual([
      { limit: 100, tail: true },
      { limit: 100, beforeSequence: 131 },
      { limit: 100, beforeSequence: 31 },
    ])
  })

  test('stops at the limit and says so', async () => {
    const copy = await readConversation(server(5_200).client, 'ws', 'chn')
    expect(copy.whole).toBe(false)
    expect(copy.messages).toHaveLength(5_000)
    expect(copy.messages.at(-1)?.sequence).toBe(5_200)
    expect(conversationMarkdown('Launch', copy, () => 'You')).toContain('Only the latest 5,000')
  })

  test('a cursor that does not move ends the read', async () => {
    const client = {
      listMessages: async () => ({ messages: [message(1)], nextBeforeSequence: 5 }),
    }
    expect((await readConversation(client, 'ws', 'chn')).messages).toHaveLength(2)
  })

  test('names who wrote what, leaves deleted text out and counts what stays sealed', () => {
    const text = conversationMarkdown(
      'Launch plan',
      {
        whole: true,
        messages: [
          message(1),
          message(2, { bodyText: 'Removed', deleted: true }),
          message(3, { bodyText: undefined, bodySealed: {} as OpenedMessage['bodySealed'] }),
          message(4, { sender: { kind: 'agent', agentId: 'octy' }, threadRootMessageId: 'm-1' }),
        ],
      },
      (sender) => (sender.kind === 'agent' ? 'Octy' : 'You')
    )!
    expect(text.startsWith('# Launch plan\n\n1 message can’t be read here.\n\n**You** · ')).toBe(
      true
    )
    expect(text).toContain('Text 1')
    expect(text).toMatch(/\*\*Octy\*\* · .* · in a thread\n\nText 4\n$/u)
    expect(text).not.toContain('Removed')
  })

  test('leaves out what Octy suggests as a task, which the conversation does not show', () => {
    const text = conversationMarkdown(
      'Octy',
      {
        whole: true,
        messages: [
          message(1),
          message(2, {
            bodyText: encodeOctySuggestion({ title: 'Reply to Sam', why: 'It waits.' }),
            sender: { kind: 'system', systemId: octyProactiveSenderId('suggestion') },
          }),
        ],
      },
      (sender) => (sender.kind === 'system' ? 'Octy' : 'You')
    )!
    expect(text).toContain('Text 1')
    expect(text).not.toContain('Reply to Sam')
  })

  test('nothing readable makes no copy', () => {
    expect(
      conversationMarkdown('Empty', { whole: true, messages: [] }, () => 'You')
    ).toBeUndefined()
  })

  test('the file name keeps letters of any language and nothing else', () => {
    expect(copyFileName('Launch: plan / Größe')).toBe('Launch-plan-Größe.md')
    expect(copyFileName(['..', '..'].join('/'))).toBe('conversation.md')
  })
})
