/*
 * Home's task and Needs you projections on large lists: unchanged polls reuse the previous
 * projection and sort keys instead of reading, parsing and sorting every row again.
 */
import { expect, spyOn, test } from 'bun:test'
import type { TaskSummary } from '@adea-ai/types'
import type { HomeApproval } from '@adea-ai/workspace-ui/home-view'
import { newestFirst, openTaskRows, stampNeedsYou } from '../src/lib/home-data'

const BASE = Date.UTC(2026, 11, 20, 12, 0, 0)
const iso = (minutesAgo: number) => new Date(BASE - minutesAgo * 60_000).toISOString()

type Counts = { updatedAt: number; title: number }

function measuredTask(
  id: string,
  lifecycleState: TaskSummary['lifecycleState'],
  updatedAt: string,
  counts: Counts,
  channelId?: string
): TaskSummary {
  let title = `Task ${id}`
  let stamp = updatedAt
  return {
    id,
    get title() {
      counts.title += 1
      return title
    },
    set title(next: string) {
      title = next
    },
    objective: `Objective ${id}`,
    lifecycleState,
    priority: 'normal',
    get updatedAt() {
      counts.updatedAt += 1
      return stamp
    },
    set updatedAt(next: string) {
      stamp = next
    },
    createdAt: updatedAt,
    version: 1,
    conversation: channelId ? { channelId } : {},
    followUps: [],
  } as unknown as TaskSummary
}

const tasksFixture = (count: number, counts: Counts): TaskSummary[] =>
  Array.from({ length: count }, (_, index) =>
    measuredTask(
      `task_${String(index).padStart(4, '0')}`,
      index % 2 === 0 ? 'in_progress' : 'completed',
      iso(index),
      counts,
      index % 2 === 0 ? `channel_${index}` : undefined
    )
  )

const hashRows = (rows: unknown) => JSON.stringify(rows)

test('an unchanged task poll reuses the open-row projection without reading or sorting tasks', () => {
  const counts: Counts = { updatedAt: 0, title: 0 }
  const tasks = tasksFixture(200, counts)
  const parsed = spyOn(Date, 'parse')
  try {
    const first = openTaskRows(tasks, undefined, new Set(['channel_0']))
    expect(first).toHaveLength(100)
    // The first projection reads each task once; only the open half is sorted for its timestamps.
    expect(counts.updatedAt).toBe(200)
    const coldParses = parsed.mock.calls.length
    expect(coldParses).toBe(100)

    counts.updatedAt = 0
    counts.title = 0
    parsed.mockClear()
    // A fresh but equal waiting set, as each Home data recompute passes.
    const second = openTaskRows(tasks, undefined, new Set(['channel_0']))
    expect(second).toBe(first)
    expect(hashRows(second)).toBe(hashRows(first))
    expect(counts.updatedAt).toBe(0)
    expect(counts.title).toBe(0)
    expect(parsed).not.toHaveBeenCalled()
  } finally {
    parsed.mockRestore()
  }
})

test('a changed note or waiting conversation rebuilds only the affected tasks', () => {
  const counts: Counts = { updatedAt: 0, title: 0 }
  const tasks = tasksFixture(200, counts)
  let note: { tone: 'progress'; text: string } | undefined
  const noteOf = (taskId: string) => (taskId === 'task_0002' ? note : undefined)
  const parsed = spyOn(Date, 'parse')
  try {
    const cold = openTaskRows(tasks, noteOf, new Set())
    expect(cold[0]?.id).toBeDefined()

    note = { tone: 'progress', text: 'Working now' }
    counts.updatedAt = 0
    parsed.mockClear()
    const noted = openTaskRows(tasks, noteOf, new Set())
    expect(noted).toEqual(cold)
    // Rebuild the affected row, but reuse its unchanged explicit-zone timestamp.
    expect(counts.updatedAt).toBe(1)
    expect(parsed).not.toHaveBeenCalled()

    counts.updatedAt = 0
    parsed.mockClear()
    const waiting = openTaskRows(tasks, noteOf, new Set(['channel_4']))
    const changed = waiting.find((row) => row.id === 'task_0004')
    const was = cold.find((row) => row.id === 'task_0004')
    expect(was?.status).toBe('Working')
    expect(changed?.status).toBe('Needs input')
    // The waiting conversation's one task is rebuilt; every other task keeps its projection.
    expect(counts.updatedAt).toBe(1)
    expect(parsed).not.toHaveBeenCalled()

    // A changed immutable task with a genuinely new timestamp must invalidate its sort key.
    const newTimestamp = iso(-1234)
    tasks[6] = measuredTask('task_0006', 'in_progress', newTimestamp, counts, 'channel_6')
    counts.updatedAt = 0
    parsed.mockClear()
    const updated = openTaskRows(tasks, noteOf, new Set(['channel_4']))
    expect(updated.map(({ id }) => id)).toEqual([
      'task_0004',
      'task_0006',
      ...waiting.filter(({ id }) => id !== 'task_0004' && id !== 'task_0006').map(({ id }) => id),
    ])
    expect(counts.updatedAt).toBe(1)
    expect(parsed.mock.calls).toEqual([[newTimestamp]])

    counts.updatedAt = 0
    parsed.mockClear()
    expect(openTaskRows(tasks, noteOf, new Set(['channel_4']))).toBe(updated)
    expect(counts.updatedAt).toBe(0)
    expect(parsed).not.toHaveBeenCalled()
  } finally {
    parsed.mockRestore()
  }
})

test('a new task snapshot projects again and reflects the changed task', () => {
  const counts: Counts = { updatedAt: 0, title: 0 }
  const tasks = tasksFixture(20, counts)
  const before = openTaskRows(tasks)
  const next = tasks.map((task, index) =>
    index === 0 ? measuredTask(task.id, 'created', iso(999), counts, 'channel_0') : task
  )
  const after = openTaskRows(next)
  expect(after.find((row) => row.id === 'task_0000')?.status).toBe('On hold')
  expect(before.find((row) => row.id === 'task_0000')?.status).toBe('Working')
  expect(after).not.toBe(before)
})

const approvalsFixture = (count: number): HomeApproval[] => {
  const items = Array.from({ length: count }, (_, index): HomeApproval => ({
    id: `approval_${index}`,
    who: 'You',
    title: `Approve ${index}`,
    need: 'Approval',
    since: iso(index * 2),
    choices: [],
  }))
  // Mixed source order, so the sort cannot lean on the input already being sorted.
  let state = 42
  for (let index = items.length - 1; index > 0; index--) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    const swap = state % (index + 1)
    const item = items[index]!
    items[index] = items[swap]!
    items[swap] = item
  }
  return items
}

test('ordering Needs you parses each timestamp once and reuses it for the same items', () => {
  const items = approvalsFixture(300)
  const expected = items
    .map((item) => ({ item, at: Date.parse(item.since ?? '') || 0 }))
    .toSorted((left, right) => right.at - left.at)
    .map(({ item }) => item.id)
  const parsed = spyOn(Date, 'parse')
  try {
    const first = newestFirst(items)
    expect(first.map(({ id }) => id)).toEqual(expected)
    // One parse per item, not two per comparison in the sort (which parsed thousands).
    expect(parsed.mock.calls.length).toBe(items.length)

    parsed.mockClear()
    const again = newestFirst(first)
    expect(again.map(({ id }) => id)).toEqual(expected)
    expect(parsed).not.toHaveBeenCalled()
  } finally {
    parsed.mockRestore()
  }
})

test('stamping and ordering parses each item once across repeated polls', () => {
  const items = approvalsFixture(200).map(({ since: _since, ...item }) => item)
  const seen = new Map<string, string>()
  const parsed = spyOn(Date, 'parse')
  try {
    const stamped = stampNeedsYou(items, seen, BASE)
    expect(stamped.map(({ since }) => since)).toEqual(
      Array.from({ length: items.length }, () => new Date(BASE).toISOString())
    )
    expect(parsed.mock.calls.length).toBe(items.length)
    parsed.mockClear()
    // A second poll with the stamped items already present keeps them and parses nothing again.
    const again = stampNeedsYou(stamped, seen, BASE + 60_000)
    expect(again.map(({ id }) => id)).toEqual(stamped.map(({ id }) => id))
    expect(parsed).not.toHaveBeenCalled()
  } finally {
    parsed.mockRestore()
  }
})
