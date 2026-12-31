import { describe, expect, test } from 'bun:test'
import type { ChannelReadStateSummary } from '@adea-ai/types'

import { reconcileSidebarReadState } from '../../src/agent-sidebar-model'

const state = (
  channelId: string,
  latestActivityAt: string,
  patch: Partial<ChannelReadStateSummary> = {}
): ChannelReadStateSummary =>
  ({
    channelId,
    lastReadSequence: 0,
    latestActivityAt,
    latestTopLevelSequence: 0,
    manuallyUnread: false,
    threadUnreadCount: 0,
    threads: [],
    topLevelUnreadCount: 0,
    unread: false,
    workspaceId: 'workspace-1',
    ...patch,
  }) as ChannelReadStateSummary

const clone = (value: ChannelReadStateSummary): ChannelReadStateSummary => ({
  ...value,
  threads: value.threads.map((thread) => ({ ...thread })),
})

describe('reconcileSidebarReadState', () => {
  test('keeps the previous list when a refetched snapshot has equal displayed values', () => {
    const previous = [
      state('a', '2026-12-01T00:00:00.000Z'),
      state('b', '2026-12-01T00:01:00.000Z'),
    ]
    // Unused fields changing (sequence numbers, threads) never reach the sidebar.
    const next = previous.map((entry) => ({
      ...clone(entry),
      lastReadSequence: 99,
      unread: true,
      threads: [{ id: 't1' } as never],
    }))

    expect(reconcileSidebarReadState(previous, next)).toBe(previous)
    expect(reconcileSidebarReadState(previous, previous)).toBe(previous)
    expect(reconcileSidebarReadState(undefined, next)).toBe(next)
  })

  test('replaces only the changed record and keeps the other identities', () => {
    const previous = [
      state('a', '2026-12-01T00:00:00.000Z', { topLevelUnreadCount: 1 }),
      state('b', '2026-12-01T00:01:00.000Z'),
      state('c', '2026-12-01T00:02:00.000Z'),
    ]
    const changes: [string, (entry: ChannelReadStateSummary) => ChannelReadStateSummary][] = [
      ['latestActivityAt', (entry) => ({ ...entry, latestActivityAt: '2026-12-01T00:09:00.000Z' })],
      ['top-level unread', (entry) => ({ ...entry, topLevelUnreadCount: 4 })],
      ['thread unread', (entry) => ({ ...entry, threadUnreadCount: 2 })],
      ['manually unread', (entry) => ({ ...entry, manuallyUnread: true })],
    ]
    for (const [label, change] of changes) {
      const next = previous.map(clone)
      next[1] = change(next[1]!)
      const result = reconcileSidebarReadState(previous, next)
      expect(result, label).not.toBe(previous)
      expect(result[0], label).toBe(previous[0]!)
      expect(result[1], label).toBe(next[1]!)
      expect(result[2], label).toBe(previous[2]!)
      expect(result[1], label).toEqual(next[1]!)
    }
  })

  test('matches records by channel across additions, removals and reordering', () => {
    const a = state('a', '2026-12-01T00:00:00.000Z')
    const b = state('b', '2026-12-01T00:01:00.000Z')
    const c = state('c', '2026-12-01T00:02:00.000Z')
    const previous = [a, b]

    const added = reconcileSidebarReadState(previous, [clone(a), clone(c), clone(b)])
    expect(added.map((entry) => entry.channelId)).toEqual(['a', 'c', 'b'])
    expect(added[0]).toBe(a)
    expect(added[1]!.channelId).toBe('c')
    expect(added[2]).toBe(b)

    const removed = reconcileSidebarReadState([a, b, c], [clone(b)])
    expect(removed).toHaveLength(1)
    expect(removed[0]).toBe(b)

    const reordered = reconcileSidebarReadState([a, b], [clone(b), clone(a)])
    expect(reordered.map((entry) => entry.channelId)).toEqual(['b', 'a'])
    expect(reordered[0]).toBe(b)
    expect(reordered[1]).toBe(a)
  })

  test('reconciles 1,000 records in one pass with no sort, map or filter', () => {
    const previous = Array.from({ length: 1000 }, (_, index) =>
      state(`c${index}`, new Date(Date.UTC(2026, 11, 1, 0, index)).toISOString())
    )
    let indexReads = 0
    let scanCalls = 0
    const next = new Proxy(previous.map(clone), {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && /^\d+$/.test(prop)) indexReads += 1
        if (
          prop === 'map' ||
          prop === 'filter' ||
          prop === 'toSorted' ||
          prop === 'sort' ||
          prop === 'slice'
        )
          scanCalls += 1
        return Reflect.get(target, prop, receiver)
      },
    })

    expect(reconcileSidebarReadState(previous, next)).toBe(previous)
    expect(indexReads).toBe(1000)
    expect(scanCalls).toBe(0)

    indexReads = 0
    const changed = changedCopy(previous)
    const delta = new Proxy(changed, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && /^\d+$/.test(prop)) indexReads += 1
        return Reflect.get(target, prop, receiver)
      },
    })
    const result = reconcileSidebarReadState(previous, delta)
    expect(result).not.toBe(previous)
    expect(result[500]).toBe(changed[500]!)
    expect(result.filter((entry, index) => entry === previous[index])).toHaveLength(999)
    expect(indexReads).toBeLessThanOrEqual(1002)
  })
})

function changedCopy(previous: readonly ChannelReadStateSummary[]): ChannelReadStateSummary[] {
  const next = previous.map(clone)
  next[500] = { ...next[500]!, topLevelUnreadCount: 7 }
  return next
}
