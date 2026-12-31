import { describe, expect, test } from 'bun:test'
import type { MessageSummary } from '@adea-ai/types'
import { createMemo, createRoot, createSignal, flush } from 'solid-js'
import { keyedRows } from '../../src/keyed-rows'

import {
  boundTranscriptCache,
  createTranscriptDayKey,
  createTranscriptDayProjection,
  mergeMessages,
  retainedHistory,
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
const referenceMerge = (
  current: readonly MessageSummary[],
  incoming: readonly MessageSummary[]
) => {
  const merged = new Map(current.map((entry) => [entry.id, entry]))
  for (const entry of incoming) merged.set(entry.id, entry)
  return [...merged.values()].toSorted((left, right) => left.sequence - right.sequence)
}
const mergeShape = (messages: readonly MessageSummary[]) =>
  messages.map(({ id, sequence, version }) => [id, sequence, version])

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

  test('matches the general merge order on long pages and falls back for unusual input', () => {
    const long = range(1, 2000)
    const refreshedTail = range(1901, 2000).map((entry) => ({ ...entry, version: 2 }))
    const tied = (id: string, sequence: number): MessageSummary => ({
      ...message(sequence),
      id,
      sequence,
    })
    const cases: readonly (readonly [
      string,
      readonly MessageSummary[],
      readonly MessageSummary[],
    ])[] = [
      ['unchanged tail refresh', long, refreshedTail],
      ['append', range(1, 2000), range(1902, 2001)],
      ['older page', range(101, 2100), range(1, 100)],
      ['unsorted input', [tied('c', 3), tied('a', 1), tied('b', 2)], [tied('d', 4), tied('b2', 2)]],
      ['duplicate current id', [tied('a', 1), tied('a', 3)], [tied('b', 4)]],
      ['duplicate incoming id', range(1, 3), [message(2, 2), message(2, 3)]],
      ['tie between different ids', [tied('a', 2), tied('c', 4)], [tied('b', 2)]],
      ['moved id sequence', [tied('a', 1), tied('b', 2)], [tied('a', 3)]],
    ]
    for (const [name, current, incoming] of cases)
      expect(mergeShape(mergeMessages(current, incoming)), name).toEqual(
        mergeShape(referenceMerge(current, incoming))
      )
  })

  test('collapses duplicate ids from an initial page on the next refresh', () => {
    const repeated = (sequence: number, version: number): MessageSummary => ({
      ...message(sequence),
      id: 'message-duplicate',
      sequence,
      version,
    })
    let history = withTailPage(
      { messages: [] },
      { messages: [repeated(2, 1), repeated(4, 2)], nextBeforeSequence: 2 }
    )
    history = withTailPage(history, { messages: [message(5)] })
    expect(history.messages.map(({ id }) => id)).toEqual(['message-duplicate', 'message-5'])
    expect(history.messages[0]?.sequence).toBe(4)
    expect(history.messages[0]?.version).toBe(2)
  })

  test('merges a long refresh linearly without re-sorting the loaded history', () => {
    let idReads = 0
    let sequenceReads = 0
    const tracked = (sequence: number): MessageSummary => {
      const base = message(sequence)
      const value = { ...base }
      Object.defineProperty(value, 'id', {
        enumerable: true,
        get: () => {
          idReads += 1
          return base.id
        },
      })
      Object.defineProperty(value, 'sequence', {
        enumerable: true,
        get: () => {
          sequenceReads += 1
          return base.sequence
        },
      })
      return value
    }
    const current = Array.from({ length: 2000 }, (_, index) => tracked(index + 1))
    const incoming = Array.from({ length: 100 }, (_, index) => tracked(1901 + index))
    idReads = sequenceReads = 0
    const merged = mergeMessages(current, incoming)
    expect(merged).toHaveLength(2000)
    // One sequence read per row proves the comparison sort over the whole history is gone.
    expect(sequenceReads).toBeLessThanOrEqual(current.length + incoming.length)
    expect(idReads).toBeLessThanOrEqual(current.length + 2 * incoming.length)
    expect(sequences(merged)).toEqual(range(1, 2000).map(({ sequence }) => sequence))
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

  test('a sent message no page has listed does not count as loaded history', () => {
    const page = { messages: range(152, 251), nextBeforeSequence: 152 }
    // Sent before anything was read: the older pages stay reachable.
    const first = withTailPage({ messages: range(251, 251) }, page, new Set(['message-251']))
    expect(first).toEqual({ messages: page.messages, olderBefore: 152 })
    // Sent after more arrived than a page holds: the window restarts instead of keeping a hole.
    const away = { messages: [...range(1, 100), ...range(251, 251)], olderBefore: undefined }
    expect(withTailPage(away, page, new Set(['message-251']))).toEqual(first)
    // Newer than the page: it stays shown.
    const ahead = withTailPage({ messages: range(252, 252) }, page, new Set(['message-252']))
    expect(sequences(ahead.messages)).toEqual([...sequences(page.messages), 252])
    expect(ahead.olderBefore).toBe(152)
  })
})

test('a row shows a body that opened after the page that listed it', () => {
  const listed = { ...message(1), bodyText: undefined }
  expect(sameShownMessage(listed, { ...listed })).toBe(true)
  expect(sameShownMessage(listed, message(1))).toBe(false)
  expect(sameShownMessage(message(1), message(1, 2))).toBe(false)
  expect(sameShownMessage(message(1), { ...message(1), createdAt: '2026-10-02T00:00:00Z' })).toBe(
    false
  )
})

test('reuses day labels across updates and evicts timestamps outside the loaded history', () => {
  let keys = 0
  let labels = 0
  const project = createTranscriptDayProjection(
    (timestamp) => {
      keys += 1
      return timestamp.slice(0, 10)
    },
    (timestamp) => {
      labels += 1
      return timestamp.slice(0, 10)
    }
  )
  const first = { ...message(1), createdAt: '2026-10-01T10:00:00Z' }
  const second = { ...message(2), createdAt: '2026-10-01T11:00:00Z' }
  const third = { ...message(3), createdAt: '2026-10-02T09:00:00Z' }
  expect(
    project([first, second]).map(({ dayLabel, showDayDivider }) => [dayLabel, showDayDivider])
  ).toEqual([
    ['', false],
    ['', false],
  ])
  expect(keys).toBe(2)
  expect(labels).toBe(0)
  const next = project([{ ...first }, { ...second }, third])
  expect(next.map(({ showDayDivider }) => showDayDivider)).toEqual([false, false, true])
  expect(keys).toBe(3)
  expect(labels).toBe(1)
  expect(project([third, second]).map(({ showDayDivider }) => showDayDivider)).toEqual([
    false,
    true,
  ])
  expect(keys).toBe(3)
  expect(labels).toBe(2)
  project([first, third])
  expect(keys).toBe(4)
  expect(labels).toBe(2)
})

test('the first mounted message keeps its divider when the previous day is hidden', () => {
  const keys: string[] = []
  const project = createTranscriptDayProjection(
    (timestamp) => {
      keys.push(timestamp)
      return timestamp.slice(0, 10)
    },
    (timestamp) => timestamp.slice(0, 10)
  )
  const previous = message(1439)
  const first = message(1440)
  const second = message(1441)
  const mounted = project([first, second], previous.createdAt)
  expect(keys).toEqual([previous.createdAt, first.createdAt, second.createdAt])
  expect(mounted).toEqual([
    { message: first, dayLabel: '2026-10-02', showDayDivider: true },
    { message: second, dayLabel: '', showDayDivider: false },
  ])
  expect(project([previous, first, second]).slice(1)).toEqual(mounted)
  expect(project([second], first.createdAt)).toEqual(mounted.slice(1))
  expect(project([first])[0]!.showDayDivider).toBe(false)
  expect(keys).toHaveLength(3)
})

test('day dividers use local calendar dates, including the year', () => {
  const describeUtc = createTranscriptDayKey(
    new Intl.DateTimeFormat('en-US', {
      day: 'numeric',
      month: 'long',
      timeZone: 'UTC',
    })
  )
  const projectUtc = createTranscriptDayProjection(describeUtc, () => 'January 1')
  const rows = projectUtc([
    { createdAt: '2025-01-01T12:00:00Z' },
    { createdAt: '2026-01-01T12:00:00Z' },
  ])
  expect(rows[1]!.dayLabel).toBe('January 1')
  expect(rows.map(({ showDayDivider }) => showDayDivider)).toEqual([false, true])

  const describePacific = createTranscriptDayKey(
    new Intl.DateTimeFormat('en-US', {
      day: 'numeric',
      month: 'long',
      timeZone: 'America/Los_Angeles',
    })
  )
  const projectPacific = createTranscriptDayProjection(describePacific, () => 'day')
  expect(
    projectPacific([
      { createdAt: '2026-01-01T07:30:00Z' },
      { createdAt: '2026-01-01T08:30:00Z' },
    ]).map(({ showDayDivider }) => showDayDivider)
  ).toEqual([false, true])
  expect(
    projectUtc([{ createdAt: '2026-01-01T07:30:00Z' }, { createdAt: '2026-01-01T08:30:00Z' }]).map(
      ({ showDayDivider }) => showDayDivider
    )
  ).toEqual([false, false])
})

test('day grouping remains stable across daylight saving time transitions', () => {
  const project = createTranscriptDayProjection(
    createTranscriptDayKey(
      new Intl.DateTimeFormat('en-US', {
        month: 'long',
        day: 'numeric',
        timeZone: 'America/Los_Angeles',
      })
    ),
    () => 'day'
  )
  for (const timestamps of [
    ['2026-03-08T09:30:00Z', '2026-03-08T10:30:00Z'],
    ['2026-11-01T08:30:00Z', '2026-11-01T09:30:00Z'],
  ]) {
    expect(
      project(timestamps.map((createdAt) => ({ createdAt }))).map(
        ({ showDayDivider }) => showDayDivider
      )
    ).toEqual([false, false])
  }
})

test('day dividers and message timestamps update while keyed rows stay mounted', () => {
  const first = { ...message(1), createdAt: '2025-01-01T12:00:00Z' }
  const second = { ...message(2), createdAt: '2026-01-01T12:00:00Z' }
  // The list is written from outside the root, as a fetch writes it.
  const [messages, setMessages] = createSignal<readonly MessageSummary[]>([first])
  const { rows, dispose } = createRoot((disposeRoot) => {
    const project = createTranscriptDayProjection(
      createTranscriptDayKey(
        new Intl.DateTimeFormat('en-US', { month: 'long', day: 'numeric', timeZone: 'UTC' })
      ),
      () => 'January 1'
    )
    const projected = createMemo(() => project(messages()))
    const keyed = keyedRows(
      projected,
      (item) => item.message.id,
      (previous, next) =>
        previous.showDayDivider === next.showDayDivider &&
        previous.dayLabel === next.dayLabel &&
        sameShownMessage(previous.message, next.message)
    )
    return { rows: keyed, dispose: disposeRoot }
  })
  try {
    const firstRow = rows()[0]!
    setMessages([{ ...first }, second])
    flush()
    expect(rows()[0]).toBe(firstRow)
    const secondRow = rows()[1]!
    expect(secondRow.item().showDayDivider).toBe(true)
    setMessages([{ ...first }, { ...second, createdAt: '2026-01-01T13:00:00Z' }])
    flush()
    expect(rows()[1]).toBe(secondRow)
    expect(secondRow.item().message.createdAt).toBe('2026-01-01T13:00:00Z')
    setMessages([first, { ...second, createdAt: '2025-01-01T13:00:00Z' }])
    flush()
    expect(rows()[1]).toBe(secondRow)
    expect(secondRow.item().showDayDivider).toBe(false)
  } finally {
    dispose()
  }
})

const entry = (count: number) => ({ messages: Array.from({ length: count }) })

describe('cached transcripts', () => {
  test('keep the mounted rows and the newest page, and load the rest again', () => {
    const history = { messages: range(1, 500), olderBefore: 1 }
    // Following the newest message: only the newest page stays.
    let kept = retainedHistory(history, 477, 100)
    expect(sequences(kept.messages)).toEqual(range(401, 500).map(({ sequence }) => sequence))
    expect(kept.olderBefore).toBe(401)
    // Parked higher up: every mounted row stays, so the saved offset lands where it was read.
    kept = retainedHistory(history, 250, 100)
    expect(kept.messages[0]!.sequence).toBe(250)
    expect(kept.olderBefore).toBe(250)
    // The dropped pages come back through the usual older-page path.
    const again = withOlderPage(kept, { messages: range(150, 249), nextBeforeSequence: 150 })
    expect(sequences(again.messages)).toEqual(range(150, 500).map(({ sequence }) => sequence))
    // Short histories, and a whole conversation, are kept as they are.
    const short = { messages: range(1, 40) }
    expect(retainedHistory(short, 17, 100)).toBe(short)
    expect(retainedHistory({ messages: [] }, undefined, 100).messages).toEqual([])
  })

  test('are bounded by total messages as well as by conversations', () => {
    const cache = new Map([
      ['a', entry(100)],
      ['b', entry(100)],
      ['c', entry(100)],
    ])
    boundTranscriptCache(cache, 'c', { entries: 12, messages: 1000 })
    expect([...cache.keys()]).toEqual(['a', 'b', 'c'])
    boundTranscriptCache(cache, 'c', { entries: 2, messages: 1000 })
    expect([...cache.keys()]).toEqual(['b', 'c'])
    cache.set('d', entry(850))
    boundTranscriptCache(cache, 'd', { entries: 12, messages: 1000 })
    expect([...cache.keys()]).toEqual(['c', 'd'])
    // The entry just stored stays even when it alone is over the limit.
    cache.set('e', entry(1200))
    boundTranscriptCache(cache, 'e', { entries: 12, messages: 1000 })
    expect([...cache.keys()]).toEqual(['e'])
  })
})
