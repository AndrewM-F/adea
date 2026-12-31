import { describe, expect, test } from 'bun:test'
import type { TaskFollowUp, TaskPriority, TaskSummary } from '@adea-ai/types'

import {
  compactAge,
  DEFAULT_TASK_OVERVIEW_QUERY,
  firstLine,
  followUpUpdate,
  followUpWhen,
  groupTaskOverview,
  nextTaskFollowUp,
  sortTaskOverview,
  taskOverviewItem,
  type TaskOverviewItem,
  type TaskOverviewQuery,
  type TaskOverviewStatus,
} from '../../src/task-overview-model'

const BASE_ISO = '2030-01-01T00:00:00.000Z'
const BASE_MS = Date.parse(BASE_ISO)
const PRIORITIES: readonly TaskPriority[] = ['urgent', 'high', 'normal', 'low']

function task(id: string, overrides: Partial<TaskSummary> = {}): TaskSummary {
  return {
    id,
    title: `Task ${id}`,
    objective: `Detail ${id}`,
    lifecycleState: 'in_progress',
    priority: 'normal',
    conversation: {},
    createdAt: BASE_ISO,
    updatedAt: BASE_ISO,
    artifactRefs: [],
    dependencyIds: [],
    creator: { kind: 'user', id: 'user-1' },
    kind: 'board',
    version: 1,
    workspaceId: 'workspace-1',
    ...overrides,
  } as TaskSummary
}

function followUp(
  id: string,
  dueAt: string,
  state: TaskFollowUp['state'] = 'scheduled'
): TaskFollowUp {
  return {
    id,
    title: `Check ${id}`,
    dueAt,
    state,
    author: 'agent',
    createdAt: BASE_ISO,
  }
}

describe('task overview model operation bounds', () => {
  test('a 1,000-task build reads follow-ups only for waiting candidates and reuses details', () => {
    let followUpsReads = 0
    let dueAtReads = 0
    let objectiveReads = 0
    let filterCalls = 0
    let toSortedCalls = 0
    const tasks: TaskSummary[] = []
    for (let index = 0; index < 1000; index += 1) {
      const waiting = index % 10 === 0
      const due = new Date(BASE_MS + (index + 1) * 60_000).toISOString()
      const entry = followUp(`f-${index}`, due)
      Object.defineProperty(entry, 'dueAt', {
        enumerable: true,
        get() {
          dueAtReads += 1
          return due
        },
      })
      const followUps = waiting ? [entry] : []
      if (waiting) {
        Object.defineProperty(followUps, 'filter', {
          value: () => {
            filterCalls += 1
            return followUps
          },
        })
        Object.defineProperty(followUps, 'toSorted', {
          value: () => {
            toSortedCalls += 1
            return followUps
          },
        })
      }
      const value = task(`task-${index}`, {
        lifecycleState: waiting ? 'in_review' : 'in_progress',
        title: `Task ${index}`,
      })
      Object.defineProperty(value, 'objective', {
        enumerable: true,
        get() {
          objectiveReads += 1
          return `Detail ${index}`
        },
      })
      Object.defineProperty(value, 'followUps', {
        enumerable: true,
        get() {
          followUpsReads += 1
          return followUps
        },
      })
      tasks.push(value)
    }

    const first = tasks.map((value) => taskOverviewItem(value, { now: BASE_MS }))
    expect(first.filter((item) => item.status === 'on_hold')).toHaveLength(100)
    expect(first.filter((item) => item.status === 'working')).toHaveLength(900)
    expect(first[0]!.update).toMatch(/^Next check /)
    expect(first[1]!.update).toBe('Detail 1')
    expect(objectiveReads).toBe(900)
    expect(followUpsReads).toBe(100)
    expect(dueAtReads).toBe(100)
    expect([filterCalls, toSortedCalls]).toEqual([0, 0])

    objectiveReads = 0
    followUpsReads = 0
    dueAtReads = 0
    tasks.map((value) => taskOverviewItem(value, { now: BASE_MS }))
    expect(objectiveReads).toBe(0)
    expect(followUpsReads).toBe(100)
    expect(dueAtReads).toBe(100)
    expect([filterCalls, toSortedCalls]).toEqual([0, 0])
  })

  test('sorting reuses each row timestamp and rank and never mutates its input', () => {
    let updatedAtReads = 0
    let statusReads = 0
    let priorityReads = 0
    const rows: TaskOverviewItem[] = Array.from({ length: 300 }, (_, index) => {
      const base = taskOverviewItem(
        task(`sort-${index}`, {
          lifecycleState:
            index % 4 === 0 ? 'in_review' : index % 7 === 0 ? 'completed' : 'in_progress',
          priority: PRIORITIES[index % PRIORITIES.length]!,
          updatedAt: new Date(BASE_MS - ((index * 31) % 120) * 1000).toISOString(),
        })
      )
      return {
        ...base,
        get updatedAt() {
          updatedAtReads += 1
          return base.updatedAt
        },
        get status() {
          statusReads += 1
          return base.status
        },
        get priority() {
          priorityReads += 1
          return base.priority
        },
      }
    })
    const original = rows.map(({ id }) => id)
    const byPriority = sortTaskOverview(rows, 'priority')
    expect(byPriority).toHaveLength(rows.length)
    expect(rows.map(({ id }) => id)).toEqual(original)
    expect(updatedAtReads).toBe(rows.length)
    expect(statusReads).toBe(rows.length)
    expect(priorityReads).toBe(rows.length)

    updatedAtReads = 0
    statusReads = 0
    priorityReads = 0
    const byPriorityAgain = sortTaskOverview(rows, 'priority')
    expect(byPriorityAgain.map(({ id }) => id)).toEqual(byPriority.map(({ id }) => id))
    expect([updatedAtReads, statusReads, priorityReads]).toEqual([0, 0, 0])

    const byRecent = sortTaskOverview(rows, 'recent')
    expect(byRecent).toHaveLength(rows.length)
    expect([updatedAtReads, statusReads, priorityReads]).toEqual([0, 0, 0])

    let recentTimeReads = 0
    let recentStatusReads = 0
    let recentPriorityReads = 0
    const fresh = Array.from({ length: 3 }, (_, index) => {
      const base = taskOverviewItem(
        task(`fresh-${index}`, { updatedAt: new Date(BASE_MS - index * 1000).toISOString() })
      )
      return {
        ...base,
        get updatedAt() {
          recentTimeReads += 1
          return base.updatedAt
        },
        get status() {
          recentStatusReads += 1
          return base.status
        },
        get priority() {
          recentPriorityReads += 1
          return base.priority
        },
      }
    })
    sortTaskOverview(fresh, 'recent')
    expect([recentTimeReads, recentStatusReads, recentPriorityReads]).toEqual([3, 0, 0])
  })

  test('unchanged group queries return the cached projection without rescans', () => {
    const reads = {
      status: 0,
      priority: 0,
      projectId: 0,
      title: 0,
      update: 0,
      updatedAt: 0,
    }
    const rows: TaskOverviewItem[] = Array.from({ length: 120 }, (_, index) => {
      const base = taskOverviewItem(
        task(`group-${index}`, {
          title: `Title ${index}`,
          objective: `Alpha ${index}`,
          lifecycleState:
            index % 3 === 0 ? 'in_progress' : index % 3 === 1 ? 'in_review' : 'completed',
          priority: PRIORITIES[index % PRIORITIES.length]!,
          projectId: index % 2 === 0 ? 'p1' : 'p2',
          updatedAt: new Date(BASE_MS - index * 1000).toISOString(),
        })
      )
      return {
        ...base,
        get status() {
          reads.status += 1
          return base.status
        },
        get priority() {
          reads.priority += 1
          return base.priority
        },
        get projectId() {
          reads.projectId += 1
          return base.projectId
        },
        get title() {
          reads.title += 1
          return base.title
        },
        get update() {
          reads.update += 1
          return base.update
        },
        get updatedAt() {
          reads.updatedAt += 1
          return base.updatedAt
        },
      }
    })
    const reset = () => {
      reads.status = 0
      reads.priority = 0
      reads.projectId = 0
      reads.title = 0
      reads.update = 0
      reads.updatedAt = 0
    }
    const query: TaskOverviewQuery = {
      sort: 'priority',
      statuses: new Set<TaskOverviewStatus>(['working', 'ready_for_review']),
      projectId: 'p1',
      search: 'alpha',
    }
    const first = groupTaskOverview(rows, query)
    const important = first.important.map(({ id }) => id)
    const resolved = first.resolved.map(({ id }) => id)
    expect(important.length).toBeGreaterThan(0)
    expect(
      [...important, ...resolved].every((id) => Number(id.slice('group-'.length)) % 2 === 0)
    ).toBe(true)
    expect(reads.status).toBeGreaterThan(0)
    expect(reads.title).toBeGreaterThan(0)

    reset()
    const second = groupTaskOverview(rows, {
      sort: 'priority',
      statuses: new Set<TaskOverviewStatus>(['ready_for_review', 'working']),
      projectId: 'p1',
      search: 'alpha',
    })
    expect(second.important.map(({ id }) => id)).toEqual(important)
    expect(second.resolved.map(({ id }) => id)).toEqual(resolved)
    expect(reads).toEqual({
      status: 0,
      priority: 0,
      projectId: 0,
      title: 0,
      update: 0,
      updatedAt: 0,
    })

    const copy = rows.filter(({ projectId }) => projectId === 'p1')
    reset()
    const fromCopy = groupTaskOverview(copy, query)
    expect(fromCopy.important.map(({ id }) => id)).toEqual(important)
    expect(reads.title + reads.update).toBe(0)

    const statuses = new Set<TaskOverviewStatus>(['working'])
    const mutableQuery: TaskOverviewQuery = { sort: 'priority', statuses, search: 'alpha' }
    const filtered = groupTaskOverview(rows, mutableQuery)
    expect(filtered.important.every(({ status }) => status === 'working')).toBe(true)
    reset()
    statuses.add('resolved')
    const widened = groupTaskOverview(rows, mutableQuery)
    expect(widened.resolved.length).toBeGreaterThan(0)
    expect(reads.status).toBeGreaterThan(0)

    reset()
    groupTaskOverview(rows, { ...query, statuses: new Set(query.statuses) })
    expect(reads).toEqual({
      status: 0,
      priority: 0,
      projectId: 0,
      title: 0,
      update: 0,
      updatedAt: 0,
    })
  })

  test('due formatting and timestamp parsing are cached and follow the zone', () => {
    const originalZone = process.env.TZ
    const dateProto = Date.prototype as unknown as {
      toLocaleTimeString: (this: Date, ...args: unknown[]) => string
      toLocaleDateString: (this: Date, ...args: unknown[]) => string
    }
    const originalTime = dateProto.toLocaleTimeString
    const originalDate = dateProto.toLocaleDateString
    let formats = 0
    try {
      process.env.TZ = 'UTC'
      dateProto.toLocaleTimeString = function (this: Date, ...args: unknown[]) {
        formats += 1
        return originalTime.apply(this, args)
      }
      dateProto.toLocaleDateString = function (this: Date, ...args: unknown[]) {
        formats += 1
        return originalDate.apply(this, args)
      }
      const due = '2033-03-04T15:04:00.000Z'
      const now = Date.UTC(2033, 2, 4, 12, 0, 0)
      expect(followUpWhen(due, now)).toMatch(/^3:04\sPM$/)
      expect(formats).toBe(1)
      expect(followUpWhen(due, now)).toMatch(/^3:04\sPM$/)
      expect(formats).toBe(1)
      process.env.TZ = 'America/New_York'
      expect(followUpWhen(due, now)).toMatch(/^10:04\sAM$/)
      expect(formats).toBe(2)
      expect(followUpWhen(due, now)).toMatch(/^10:04\sAM$/)
      expect(formats).toBe(2)

      let dueAtReads = 0
      const check = followUp('late-check', due)
      Object.defineProperty(check, 'dueAt', {
        enumerable: true,
        get() {
          dueAtReads += 1
          return due
        },
      })
      expect(followUpUpdate(check, now)).toMatch(/^Next check /)
      expect(dueAtReads).toBe(1)
    } finally {
      dateProto.toLocaleTimeString = originalTime
      dateProto.toLocaleDateString = originalDate
      if (originalZone === undefined) delete process.env.TZ
      else process.env.TZ = originalZone
    }

    const originalParse = Date.parse
    let parses = 0
    const iso = '2041-04-05T06:07:08.000Z'
    const now = originalParse('2041-04-05T07:07:08.000Z')
    try {
      Date.parse = ((value: string) => {
        parses += 1
        return originalParse.call(Date, value)
      }) as typeof Date.parse
      expect(compactAge(iso, now)).toBe('1h')
      expect(parses).toBe(1)
      expect(compactAge(iso, now + 60_000)).toBe('1h')
      expect(parses).toBe(1)
    } finally {
      Date.parse = originalParse
    }
  })

  test('search folding is reused for rows and repeated queries', () => {
    const items = Array.from({ length: 40 }, (_, index) =>
      taskOverviewItem(
        task(`fold-${index}`, {
          title: `Café ${index}`,
          objective: `Résumé ${index}`,
        })
      )
    )
    const stringProto = String.prototype as unknown as {
      normalize: (this: string, form?: string) => string
    }
    const originalNormalize = stringProto.normalize
    let folds = 0
    const query: TaskOverviewQuery = {
      ...DEFAULT_TASK_OVERVIEW_QUERY,
      search: 'zz-unmatched-query-9137',
    }
    try {
      stringProto.normalize = function (this: string, form?: string) {
        folds += 1
        return originalNormalize.call(this, form)
      }
      groupTaskOverview(items, query)
      expect(folds).toBe(items.length * 2 + 1)
      folds = 0
      groupTaskOverview(items, query)
      expect(folds).toBe(0)
      groupTaskOverview(items.slice(), query)
      expect(folds).toBe(0)
    } finally {
      stringProto.normalize = originalNormalize
    }
  })
})

describe('task overview model edge behavior', () => {
  test('firstLine skips blank lines but keeps an empty hash result', () => {
    expect(firstLine(undefined)).toBeUndefined()
    expect(firstLine('')).toBeUndefined()
    expect(firstLine('\n \n\t')).toBeUndefined()
    expect(firstLine('\n## Title\nbody')).toBe('Title')
    expect(firstLine('#')).toBe('')
    expect(firstLine('  #  spaced \r')).toBe('spaced')
    expect(firstLine('plain\n# later')).toBe('plain')
  })

  test('nextTaskFollowUp chooses the earliest scheduled check stably', () => {
    const late = followUp('late', '2030-01-02T00:00:00.000Z')
    const fired = followUp('fired', '2030-01-01T00:00:00.000Z', 'fired')
    const cancelled = followUp('cancelled', '2030-01-01T01:00:00.000Z', 'cancelled')
    const first = followUp('first', '2030-01-01T12:00:00.000Z')
    const tie = followUp('tie', '2030-01-01T12:00:00.000Z')
    expect(nextTaskFollowUp(task('none'))).toBeUndefined()
    expect(nextTaskFollowUp(task('empty', { followUps: [] }))).toBeUndefined()
    expect(
      nextTaskFollowUp(task('several', { followUps: [late, fired, cancelled, first, tie] }))
    ).toBe(first)
  })

  test('a legacy local timestamp is interpreted in the current zone, not an earlier one', () => {
    const originalZone = process.env.TZ
    const local = '2035-04-05T15:04:00'
    const now = Date.UTC(2035, 3, 5, 12, 0, 0)
    try {
      process.env.TZ = 'UTC'
      expect(followUpWhen(local, now)).toBe(
        new Date(local).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
      )
      process.env.TZ = 'America/New_York'
      expect(followUpWhen(local, now)).toBe(
        new Date(local).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
      )
    } finally {
      if (originalZone === undefined) delete process.env.TZ
      else process.env.TZ = originalZone
    }
  })
  test('a waiting task whose scheduled check time is malformed keeps its title', () => {
    const malformed = followUp('bad', 'not a date')
    expect(followUpUpdate(malformed, BASE_MS)).toBe(malformed.title)
    expect(followUpWhen('not a date', BASE_MS)).toBe('')
  })
})
