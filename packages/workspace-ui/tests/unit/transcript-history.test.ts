import { describe, expect, test } from 'bun:test'
import type { MessageSummary } from '@adea-ai/types'

import {
  mergeMessages,
  sameShownMessage,
  withOlderPage,
  withTailPage,
} from '../../src/transcript-history'

const message = (sequence: number, version = 1): MessageSummary => ({
  artifactIds: [],
  bodyText: `Message ${sequence} v${version}`,
  channelId: 'channel-1',
  createdAt: new Date(Date.UTC(2026, 9, 1, 0, sequence)).toISOString(),
  deleted: false,
  id: `message-${sequence}`,
  mentions: [],
  sender: { kind: 'user', userId: 'user-1' },
  sequence,
  updatedAt: new Date(Date.UTC(2026, 9, 1, 0, sequence)).toISOString(),
  version,
  workspaceId: 'workspace-1',
})
const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => message(from + index))
const sequences = (messages: readonly MessageSummary[]) => messages.map(({ sequence }) => sequence)

describe('transcript history', () => {
  test('starts at the tail and pages older history before the oldest loaded sequence', () => {
    let history = withTailPage({ messages: [] }, { messages: range(8, 10), nextBeforeSequence: 8 })
    expect(sequences(history.messages)).toEqual([8, 9, 10])
    expect(history.olderBefore).toBe(8)

    history = withOlderPage(history, { messages: range(5, 7), nextBeforeSequence: 5 })
    expect(sequences(history.messages)).toEqual([5, 6, 7, 8, 9, 10])
    expect(history.olderBefore).toBe(5)

    history = withOlderPage(history, { messages: range(1, 4) })
    expect(sequences(history.messages)).toEqual(range(1, 10).map(({ sequence }) => sequence))
    expect(history.olderBefore).toBeUndefined()
  })

  test('merges overlapping pages by id without duplicates, the newer copy winning', () => {
    const merged = mergeMessages(range(1, 3), [message(3, 2), message(2, 2)])
    expect(sequences(merged)).toEqual([1, 2, 3])
    expect(merged.map(({ version }) => version)).toEqual([1, 2, 2])

    const history = withOlderPage(
      { messages: range(4, 6), olderBefore: 4 },
      { messages: [...range(2, 3), message(4, 2)], nextBeforeSequence: 2 }
    )
    expect(sequences(history.messages)).toEqual([2, 3, 4, 5, 6])
    expect(history.messages.find(({ sequence }) => sequence === 4)?.version).toBe(2)
  })

  test('appends live messages from a refetched tail and keeps the older-page cursor', () => {
    const loaded = { messages: range(3, 10), olderBefore: 3 }
    const history = withTailPage(loaded, { messages: range(9, 12), nextBeforeSequence: 9 })
    expect(sequences(history.messages)).toEqual(range(3, 12).map(({ sequence }) => sequence))
    expect(history.olderBefore).toBe(3)
  })

  test('a tail with nothing before it holds the whole conversation', () => {
    const history = withTailPage(
      { messages: range(2, 4), olderBefore: 2 },
      { messages: range(1, 5) }
    )
    expect(sequences(history.messages)).toEqual([1, 2, 3, 4, 5])
    expect(history.olderBefore).toBeUndefined()
  })

  test('restarts at the tail when messages may sit between it and the loaded window', () => {
    const history = withTailPage(
      { messages: range(1, 5) },
      { messages: range(20, 22), nextBeforeSequence: 20 }
    )
    expect(sequences(history.messages)).toEqual([20, 21, 22])
    expect(history.olderBefore).toBe(20)
  })
})

test('a row shows a body that opened after the page that listed it', () => {
  const listed = { ...message(1), bodyText: undefined }
  expect(sameShownMessage(listed, { ...listed })).toBe(true)
  expect(sameShownMessage(listed, message(1))).toBe(false)
  expect(sameShownMessage(message(1), message(1, 2))).toBe(false)
})
