// Runner and waiting notes are rebuilt into fresh maps whenever the task list is read. Publishing
// an equal map must keep the previous map and its note objects, and must not make the board or the
// Tasks overview rebuild their rows. Lookups stay O(1), and a changed map is compared in one pass.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { createMemo, createRoot, flush } from 'solid-js'

import {
  publishTaskRunNotes,
  publishTaskWaitingNotes,
  taskRunNote,
  type TaskRunNote,
} from '../../src/task-run-notes'

type MapCounts = {
  sizeReads: number
  gets: number
  iterators: number
  entries: number
}

const zeroCounts = (): MapCounts => ({ sizeReads: 0, gets: 0, iterators: 0, entries: 0 })
const resetCounts = (counts: MapCounts) => {
  counts.sizeReads = 0
  counts.gets = 0
  counts.iterators = 0
  counts.entries = 0
}

function trackedMap(
  entries: readonly (readonly [string, TaskRunNote])[],
  counts: MapCounts
): ReadonlyMap<string, TaskRunNote> {
  const map = new Map(entries)
  return new Proxy(map, {
    get(target, property): unknown {
      if (property === 'size') {
        counts.sizeReads += 1
        return target.size
      }
      if (property === 'get') {
        return (key: string) => {
          counts.gets += 1
          return target.get(key)
        }
      }
      if (property === Symbol.iterator) {
        return () => {
          counts.iterators += 1
          const iterator = target[Symbol.iterator]()
          return {
            next() {
              const result = iterator.next()
              if (!result.done) counts.entries += 1
              return result
            },
            [Symbol.iterator]() {
              return this
            },
          }
        }
      }
      const value = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  }) as ReadonlyMap<string, TaskRunNote>
}

const note = (index: number): TaskRunNote =>
  index % 3 === 0
    ? { tone: 'progress', text: `Octy is picking this up. (${index})` }
    : index % 3 === 1
      ? { tone: 'blocked', text: 'Octy couldn’t start. Retrying shortly.', stopped: true }
      : { tone: 'waiting', text: `Waiting on “task-${index}”.` }

const entries = (prefix: string, count: number): [string, TaskRunNote][] =>
  Array.from({ length: count }, (_, index) => [`${prefix}-${index}`, note(index)])

const rebuild = (list: readonly (readonly [string, TaskRunNote])[]) =>
  new Map(list.map(([id, value]) => [id, { ...value }] as [string, TaskRunNote]))

const reset = () => {
  publishTaskRunNotes(new Map())
  publishTaskWaitingNotes(new Map())
  flush()
}

const roots: (() => void)[] = []
const reactiveMemo = <T>(compute: () => T): (() => T) => {
  let stop!: () => void
  let memo!: () => T
  createRoot((dispose) => {
    stop = dispose
    memo = createMemo(compute)
  })
  roots.push(stop)
  return memo
}

beforeEach(reset)
afterEach(() => {
  for (const stop of roots.splice(0)) stop()
  reset()
})

test('looks up the runner note before the waiting reason and preserves every field', () => {
  publishTaskRunNotes(
    new Map([
      ['both', { tone: 'blocked', text: 'Octy couldn’t start. Retrying shortly.', stopped: true }],
      ['run', { tone: 'progress', text: 'Starting “now”\nsecond line' }],
    ])
  )
  publishTaskWaitingNotes(
    new Map([
      ['both', { tone: 'waiting', text: 'Waiting on “task-1”.' }],
      ['wait', { tone: 'waiting', text: 'Waiting for an owner’s or admin’s computer.' }],
    ])
  )
  flush()

  expect(taskRunNote('both')).toEqual({
    tone: 'blocked',
    text: 'Octy couldn’t start. Retrying shortly.',
    stopped: true,
  })
  expect(taskRunNote('run')?.text).toBe('Starting “now”\nsecond line')
  expect(taskRunNote('wait')?.text).toBe('Waiting for an owner’s or admin’s computer.')
  expect(taskRunNote('missing')).toBeUndefined()

  publishTaskRunNotes(new Map())
  flush()
  expect(taskRunNote('both')?.text).toBe('Waiting on “task-1”.')
  expect(taskRunNote('run')).toBeUndefined()
  publishTaskWaitingNotes(new Map())
  flush()
  expect(taskRunNote('wait')).toBeUndefined()
})

test('an equal rebuilt map keeps the previous map, note objects and subscribers', () => {
  const runEntries = entries('run', 4)
  const waitingEntries = entries('wait', 4)
  publishTaskRunNotes(new Map(runEntries))
  publishTaskWaitingNotes(new Map(waitingEntries))
  flush()

  const keptRun = taskRunNote('run-0')
  const keptWaiting = taskRunNote('wait-0')
  let runs = 0
  const read = reactiveMemo(() => {
    runs += 1
    return [
      taskRunNote('run-0')?.text,
      taskRunNote('run-3')?.text,
      taskRunNote('wait-0')?.text,
      taskRunNote('wait-3')?.text,
    ].join('|')
  })
  read()
  expect(runs).toBe(1)

  publishTaskRunNotes(rebuild(runEntries))
  publishTaskWaitingNotes(rebuild(waitingEntries))
  flush()
  read()

  expect(runs).toBe(1)
  expect(taskRunNote('run-0')).toBe(keptRun)
  expect(taskRunNote('wait-0')).toBe(keptWaiting)
  expect(taskRunNote('run-1')).toEqual(note(1))
})

test('an already empty map does not notify readers', () => {
  let runs = 0
  const read = reactiveMemo(() => {
    runs += 1
    return [taskRunNote('missing-a'), taskRunNote('missing-b')].filter(Boolean).length
  })
  read()
  publishTaskRunNotes(new Map())
  publishTaskWaitingNotes(new Map())
  flush()
  expect(read()).toBe(0)
  expect(runs).toBe(1)
})

test('publishing a changed key, field or size notifies readers and updates lookups', () => {
  const base: TaskRunNote = { tone: 'waiting', text: 'Waiting on “task-a”.' }
  publishTaskWaitingNotes(new Map([['a', base]]))
  flush()

  let runs = 0
  const read = reactiveMemo(() => {
    runs += 1
    return taskRunNote('a')?.text
  })
  expect(read()).toBe(base.text)

  const changes: readonly [ReadonlyMap<string, TaskRunNote>, string | undefined][] = [
    [new Map([['a', { ...base, text: 'Waiting on “task-b”.' }]]), 'Waiting on “task-b”.'],
    [new Map([['a', { ...base, tone: 'blocked' as const }]]), base.text],
    [new Map([['a', { ...base, stopped: true as const }]]), base.text],
    [new Map([['b', base]]), undefined],
    [
      new Map([
        ['a', base],
        ['b', note(0)],
      ]),
      base.text,
    ],
    [new Map(), undefined],
  ]
  for (const [next, expected] of changes) {
    const before = runs
    publishTaskWaitingNotes(next)
    flush()
    expect(runs).toBe(before + 1)
    expect(read()).toEqual(expected)
  }
})

test('the first publish and a size change compare sizes without scanning entries', () => {
  const counts = zeroCounts()
  publishTaskWaitingNotes(trackedMap(entries('wait', 100), counts))
  flush()
  const first = { ...counts }
  expect(taskRunNote('wait-50')).toEqual(note(50))
  expect(first.sizeReads).toBeLessThanOrEqual(1)
  expect(first.gets).toBe(0)
  expect(first.iterators).toBe(0)
  expect(first.entries).toBe(0)

  resetCounts(counts)
  const appended = [...entries('wait', 100), ['wait-extra', note(0)] as const]
  publishTaskWaitingNotes(trackedMap(appended, counts))
  flush()
  const added = { ...counts }
  expect(taskRunNote('wait-extra')).toEqual(note(0))
  expect(added.sizeReads).toBeLessThanOrEqual(2)
  expect(added.gets).toBe(0)
  expect(added.iterators).toBe(0)
  expect(added.entries).toBe(0)

  resetCounts(counts)
  publishTaskWaitingNotes(trackedMap(entries('wait', 99), counts))
  flush()
  const removed = { ...counts }
  expect(taskRunNote('wait-99')).toBeUndefined()
  expect(removed.sizeReads).toBeLessThanOrEqual(2)
  expect(removed.gets).toBe(0)
  expect(removed.iterators).toBe(0)
  expect(removed.entries).toBe(0)
})

test('an equal rebuild scans once, keeps subscribers and allocates no rows', () => {
  const waitingEntries = entries('wait', 100)
  const counts = zeroCounts()
  publishTaskWaitingNotes(trackedMap(waitingEntries, counts))
  flush()

  let runs = 0
  let rows = 0
  const read = reactiveMemo(() => {
    runs += 1
    let total = 0
    for (const [id] of waitingEntries) {
      total += taskRunNote(id)?.text.length ?? 0
      rows += 1
    }
    return total
  })
  const initial = read()
  const initialRuns = runs
  const initialRows = rows
  expect(initialRuns).toBe(1)
  expect(initialRows).toBe(100)

  resetCounts(counts)
  publishTaskWaitingNotes(
    trackedMap(
      waitingEntries.map(([id, value]) => [id, { ...value }]),
      counts
    )
  )
  flush()
  expect(read()).toBe(initial)
  expect(runs).toBe(initialRuns)
  expect(rows).toBe(initialRows)
  expect(counts.sizeReads).toBe(2)
  expect(counts.gets).toBe(100)
  expect(counts.iterators).toBe(1)
  expect(counts.entries).toBe(100)
})

test('a same-size update short-circuits at the first difference and scans one pass otherwise', () => {
  const baseEntries = entries('wait', 100)
  const counts = zeroCounts()
  publishTaskWaitingNotes(trackedMap(baseEntries, counts))
  flush()

  resetCounts(counts)
  const firstChanged = baseEntries.map(([id, value], index) =>
    index === 0 ? [id, { ...value, text: `${value.text} Updated.` }] : [id, value]
  ) as [string, TaskRunNote][]
  publishTaskWaitingNotes(trackedMap(firstChanged, counts))
  flush()
  const first = { ...counts }
  expect(taskRunNote('wait-0')?.text).toBe(`${note(0).text} Updated.`)
  expect(first.sizeReads).toBe(2)
  expect(first.gets).toBe(1)
  expect(first.iterators).toBe(1)
  expect(first.entries).toBe(1)

  reset()
  resetCounts(counts)
  publishTaskWaitingNotes(trackedMap(baseEntries, counts))
  flush()
  resetCounts(counts)
  const lastChanged = baseEntries.map(([id, value], index) =>
    index === baseEntries.length - 1
      ? [id, { ...value, text: `${value.text} Updated.` }]
      : [id, value]
  ) as [string, TaskRunNote][]
  publishTaskWaitingNotes(trackedMap(lastChanged, counts))
  flush()
  const last = { ...counts }
  expect(taskRunNote('wait-99')?.text).toBe(`${note(99).text} Updated.`)
  expect(last.sizeReads).toBe(2)
  expect(last.gets).toBe(100)
  expect(last.iterators).toBe(1)
  expect(last.entries).toBe(100)
})

test('selection is at most one lookup per map, with no map scans or iteration', () => {
  const runEntries = entries('run', 100)
  const waitingEntries = entries('wait', 100)
  const counts = zeroCounts()
  publishTaskRunNotes(trackedMap(runEntries, counts))
  publishTaskWaitingNotes(trackedMap(waitingEntries, counts))
  flush()

  resetCounts(counts)
  const ids = [
    ...runEntries.map(([id]) => id),
    ...waitingEntries.map(([id]) => id),
    ...Array.from({ length: 100 }, (_, index) => `missing-${index}`),
  ]
  let hits = 0
  for (const id of ids) {
    if (taskRunNote(id)) hits += 1
  }
  expect(hits).toBe(200)
  expect(counts.sizeReads).toBe(0)
  expect(counts.iterators).toBe(0)
  expect(counts.entries).toBe(0)
  // Runner hits stop at the first map; waiting and missing ids check both maps.
  expect(counts.gets).toBe(100 + 100 * 2 + 100 * 2)
})
