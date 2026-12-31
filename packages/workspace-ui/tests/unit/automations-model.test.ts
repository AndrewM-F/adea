import { expect, test } from 'bun:test'

import {
  createTimestampFormatter,
  reconcileRecords,
  sameData,
  type TimestampDisplay,
} from '../../src/automations-model'

const DISPLAY_OPTIONS: Intl.DateTimeFormatOptions = {
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: 'numeric',
  minute: 'numeric',
  second: 'numeric',
}

test('timestamps keep the exact local date and time, formatting each one once', () => {
  const format = createTimestampFormatter()
  const timestamps = [
    '2026-12-15T10:05:00Z',
    '2026-03-29T01:30:00Z',
    '2026-10-25T01:30:00Z',
    'not-a-date',
  ]
  for (const at of timestamps) {
    const date = new Date(at)
    expect(format(at)).toBe(
      Number.isNaN(date.getTime())
        ? date.toLocaleString()
        : new Intl.DateTimeFormat(undefined, DISPLAY_OPTIONS).format(date)
    )
  }

  const calls: string[] = []
  const cached = createTimestampFormatter(
    () => ({
      key: 'display',
      format: (date) => {
        calls.push(date.toISOString())
        return `at ${date.toISOString()}`
      },
    }),
    4_096
  )
  const rows = Array.from({ length: 300 }, (_, index) =>
    new Date(Date.parse('2026-12-15T10:00:00Z') + index * 60_000).toISOString()
  )
  for (let pass = 0; pass < 5; pass += 1) for (const at of rows) expect(cached(at)).toBe(`at ${at}`)
  // Five passes over 300 rows format each distinct timestamp once, not once per row or render.
  expect(calls).toHaveLength(300)
})

const timestampAt = (minute: number) => new Date(Date.UTC(2026, 11, 15, 10, minute)).toISOString()

test('the timestamp cache stays bounded and evicts the oldest entry', () => {
  const calls: string[] = []
  const format = createTimestampFormatter(
    () => ({
      key: 'display',
      format: (date) => {
        calls.push(date.toISOString())
        return `at ${date.toISOString()}`
      },
    }),
    2
  )
  const a = timestampAt(0)
  const b = timestampAt(1)
  const c = timestampAt(2)
  expect(format(a)).toBe(`at ${a}`)
  expect(format(b)).toBe(`at ${b}`)
  expect(format(a)).toBe(`at ${a}`)
  expect(format(b)).toBe(`at ${b}`)
  expect(format(c)).toBe(`at ${c}`)
  expect(format(b)).toBe(`at ${b}`)
  expect(format(a)).toBe(`at ${a}`)
  expect(calls).toEqual([a, b, c, a])
})

test('refresh keeps the cached context until the resolved display options change', () => {
  const calls: string[] = []
  const at = '2026-12-15T10:00:00Z'
  const iso = new Date(at).toISOString()
  let display: TimestampDisplay = {
    key: 'UTC',
    format: (date) => {
      calls.push(`UTC:${date.toISOString()}`)
      return `UTC ${date.toISOString()}`
    },
  }
  const format = createTimestampFormatter(() => display)
  expect(format(at)).toBe(`UTC ${iso}`)
  expect(format.refresh()).toBe(false)
  expect(format(at)).toBe(`UTC ${iso}`)
  expect(calls).toEqual([`UTC:${iso}`])

  display = {
    key: 'America/New_York',
    format: (date) => {
      calls.push(`NY:${date.toISOString()}`)
      return `NY ${date.toISOString()}`
    },
  }
  expect(format.refresh()).toBe(true)
  expect(format(at)).toBe(`NY ${iso}`)
  expect(format.refresh()).toBe(false)
  expect(format(at)).toBe(`NY ${iso}`)
  expect(calls).toEqual([`UTC:${iso}`, `NY:${iso}`])
})

test('an unchanged refresh reuses every record and the list itself', () => {
  const list = Array.from({ length: 300 }, (_, index) => ({
    id: `id-${index}`,
    name: `Name ${index}`,
    updatedAt: `2026-12-15T10:${String(index % 60).padStart(2, '0')}:00Z`,
    steps: [{ id: 'step', state: 'succeeded' as const, attempts: 1 }],
  }))
  const fresh = structuredClone(list)
  let comparisons = 0
  const reconciled = reconcileRecords(
    list,
    fresh,
    (record) => record.id,
    (left, right) => {
      comparisons += 1
      return sameData(left, right)
    }
  )
  expect(reconciled).toBe(list)
  expect(comparisons).toBe(list.length)
})

test('a changed refresh keeps unchanged record objects and order', () => {
  const list = Array.from({ length: 100 }, (_, index) => ({
    id: `id-${index}`,
    name: `Name ${index}`,
    steps: [{ id: 'step', state: 'succeeded' as 'succeeded' | 'failed', attempts: 1 }],
  }))
  const next = structuredClone(list)
  next[7]!.name = 'Renamed'
  next[70]!.steps[0]!.state = 'failed'
  const reconciled = reconcileRecords(list, next, (record) => record.id)
  expect(reconciled).not.toBe(list)
  expect(reconciled.map((record) => record.id)).toEqual(list.map((record) => record.id))
  expect(reconciled[0]).toBe(list[0])
  expect(reconciled[7]).not.toBe(list[7])
  expect(reconciled[70]).not.toBe(list[70])
  expect(reconciled[99]).toBe(list[99])

  const reversed = list.toReversed()
  const reordered = reconcileRecords(list, reversed, (record) => record.id)
  expect(reordered.map((record) => record.id)).toEqual(reversed.map((record) => record.id))
  expect(reordered[0]).toBe(list.at(-1))
  expect(sameData(next[7], list[7])).toBe(false)
  expect(sameData({ a: 1 }, { a: 1 })).toBe(true)
  expect(sameData({ a: 1 }, { a: 1, b: undefined })).toBe(false)
})
