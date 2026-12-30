import { describe, expect, test } from 'bun:test'

import { QuerySnapshot } from '../../src/query-snapshot'
import {
  mergeChangedReadState,
  mergeMarkAnswer,
  sharedChangedReadState,
  sharedMarkAnswer,
  sharedReadState,
} from '../../src/read-state-delta'

const entry = (
  channelId: string,
  options: Readonly<{
    latestTopLevelSequence?: number
    latestSequence?: number
    updatedAt?: string
    unread?: number
  }> = {}
) => ({
  channelId,
  lastReadSequence: 1,
  latestTopLevelSequence: options.latestTopLevelSequence ?? 2,
  manuallyUnread: false,
  threadUnreadCount: 1,
  threads: [
    {
      threadRootMessageId: `${channelId}-root`,
      latestSequence: options.latestSequence ?? 2,
      lastReadSequence: 1,
      manuallyUnread: false,
      unreadCount: 1,
      updatedAt: options.updatedAt ?? '2026-01-02T00:00:00.000Z',
    },
  ],
  topLevelUnreadCount: options.unread ?? 1,
  unread: (options.unread ?? 1) > 0,
  updatedAt: options.updatedAt ?? '2026-01-02T00:00:00.000Z',
  workspaceId: 'w',
})

describe('changed read state sharing', () => {
  test('touches only the named conversation and keeps the other entries and list identity', () => {
    const readFields = new Map<string, number>()
    const watched = (channelId: string) => {
      const value = entry(channelId)
      const target: Record<string, unknown> = { channelId }
      for (const [key, field] of Object.entries(value)) {
        if (key === 'channelId') continue
        Object.defineProperty(target, key, {
          enumerable: true,
          get: () => {
            readFields.set(channelId, (readFields.get(channelId) ?? 0) + 1)
            return field
          },
        })
      }
      return target as unknown as ReturnType<typeof entry>
    }
    const previous = {
      readState: [watched('a'), watched('b'), watched('c'), watched('d')],
    }
    const changed = entry('b', { latestTopLevelSequence: 9, unread: 0 })
    const next = sharedChangedReadState(previous, ['b'], { readState: [changed] })

    expect(next).not.toBe(previous)
    expect(next).toBeInstanceOf(QuerySnapshot)
    expect(next.readState.map(({ channelId }) => channelId)).toEqual(['a', 'b', 'c', 'd'])
    expect(next.readState[0]).toBe(previous.readState[0])
    expect(next.readState[2]).toBe(previous.readState[2])
    expect(next.readState[3]).toBe(previous.readState[3])
    expect(next.readState[1]).not.toBe(previous.readState[1])
    expect(next.readState[1]).toBeInstanceOf(QuerySnapshot)
    // Unchanged conversations are neither copied nor deep-compared: only the named prior entry
    // was read while checking whether the changed answer is already equal to what is held.
    expect(readFields.get('a') ?? 0).toBe(0)
    expect(readFields.get('c') ?? 0).toBe(0)
    expect(readFields.get('d') ?? 0).toBe(0)
    expect(readFields.get('b')).toBeGreaterThan(0)

    // The same answer still returns the previous read state itself, and the next unchanged delta
    // returns that state without rebuilding anything.
    expect(
      sharedChangedReadState(next, ['b'], {
        readState: [entry('b', { latestTopLevelSequence: 9, unread: 0 })],
      })
    ).toBe(next)
    expect(sharedChangedReadState(next, ['a'], { readState: [entry('a')] })).toBe(next)
  })

  test('matches the full sharing path for ordering, removals, and ignored answer rows', () => {
    const previous = sharedReadState(undefined, {
      readState: [entry('a'), entry('b'), entry('c')],
    })
    const named = ['b', 'd', 'c'] as const
    const answer = {
      readState: [entry('d'), entry('b', { latestTopLevelSequence: 7 }), entry('x')],
    }
    const expected = sharedReadState(previous, mergeChangedReadState(previous, named, answer))
    const actual = sharedChangedReadState(previous, named, answer)

    expect(actual).toEqual(expected)
    expect(actual.readState.map(({ channelId }) => channelId)).toEqual(['a', 'b', 'd'])
    expect(actual.readState[0]).toBe(previous.readState[0])
    expect(actual.readState[1]).not.toBe(previous.readState[1])
    expect(actual.readState[2]).toBeInstanceOf(QuerySnapshot)

    const unordered = { readState: [entry('c'), entry('a')] }
    expect(sharedChangedReadState(unordered, ['b'], { readState: [entry('b')] })).toEqual(
      sharedReadState(
        unordered,
        mergeChangedReadState(unordered, ['b'], { readState: [entry('b')] })
      )
    )
  })

  test('a mark answer shares only its conversation and detects newer thread state', () => {
    const previous = sharedReadState(undefined, {
      readState: [
        entry('a', { latestSequence: 5, updatedAt: '2026-01-03T00:00:00.000Z' }),
        entry('b'),
      ],
    })
    const answer = { readState: [entry('b', { latestTopLevelSequence: 4, unread: 0 })] }
    const old = mergeMarkAnswer(previous, 'b', answer)
    const shared = sharedMarkAnswer(previous, 'b', answer)

    expect(shared.outdated).toBe(old.outdated)
    expect(shared.merged).toEqual(sharedReadState(previous, old.merged))
    expect(shared.merged.readState[0]).toBe(previous.readState[0])
    expect(shared.merged.readState[1]).not.toBe(previous.readState[1])

    const newerThread = {
      readState: [entry('a', { latestSequence: 4, updatedAt: '2026-01-01T00:00:00.000Z' })],
    }
    const stale = sharedMarkAnswer(previous, 'a', newerThread)
    expect(stale.outdated).toBe(true)
    expect(stale.merged).toBe(previous)
  })
})

test('mark answers use the last duplicate cached channel at either answer-size boundary', () => {
  const lower = entry('a', { latestTopLevelSequence: 2 })
  const higher = entry('a', { latestTopLevelSequence: 9 })
  const marked = entry('a', { latestTopLevelSequence: 5, unread: 0 })
  for (const previous of [{ readState: [lower, higher] }, { readState: [higher, lower] }]) {
    const expectedOutdated =
      previous.readState.at(-1)!.latestTopLevelSequence > marked.latestTopLevelSequence
    for (const answer of [
      { readState: [marked] },
      { readState: [marked, entry('b'), entry('c'), entry('d'), entry('e')] },
    ]) {
      const plain = mergeMarkAnswer(previous, 'a', answer)
      const shared = sharedMarkAnswer(previous, 'a', answer)
      expect(plain.outdated).toBe(expectedOutdated)
      expect(shared.outdated).toBe(expectedOutdated)
      expect(shared.merged).toEqual(sharedReadState(previous, plain.merged))
      if (expectedOutdated) expect(shared.merged).toBe(previous)
      else expect(shared.merged.readState).toHaveLength(1)
    }
  }
})
