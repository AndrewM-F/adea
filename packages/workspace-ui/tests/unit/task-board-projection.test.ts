import { describe, expect, test } from 'bun:test'
import type { TaskSummary } from '@adea-ai/types'

import {
  projectTaskLanes,
  projectTaskList,
  retainLaneCards,
  sameTaskSummary,
} from '../../src/task-board-projection'
import type { TaskLaneWindow } from '../../src/task-board-window'

const task = (index: number, overrides: Partial<TaskSummary> = {}): TaskSummary =>
  ({
    agentId: `agent-${index % 4}`,
    artifactRefs: [],
    conversation: {},
    createdAt: '2026-12-20T12:00:00.000Z',
    creator: { kind: 'user', userId: 'user-1' },
    dependencyIds: [],
    id: `task-${index}`,
    kind: 'feature',
    lifecycleState: index % 2 ? 'queued' : 'created',
    objective: `Objective ${index}`,
    priority: 'normal',
    projectId: `project-${index % 3}`,
    title: `Task ${index}`,
    updatedAt: '2026-12-20T12:00:00.000Z',
    version: 1,
    workspaceId: 'workspace-1',
    ...overrides,
  }) as TaskSummary

const clone = (entry: TaskSummary): TaskSummary => ({
  ...entry,
  artifactRefs: [...entry.artifactRefs],
  conversation: { ...entry.conversation },
  creator: { ...entry.creator },
  dependencyIds: [...entry.dependencyIds],
})

describe('task board task projection', () => {
  test('an unchanged fresh refetch keeps rows, order index and lane projection without reprojecting', () => {
    const initial = Array.from({ length: 40 }, (_, index) => task(index))
    const first = projectTaskList(undefined, initial)
    const order = first.orderById
    expect(first.tasks).toHaveLength(40)
    expect(order.size).toBe(40)

    const fresh = initial.map(clone)
    const second = projectTaskList(first, fresh)
    expect(second).not.toBe(first)
    expect(second.source).toBe(fresh)
    expect(second.tasks).toBe(first.tasks)
    expect(second.tasks[0]).toBe(first.tasks[0])
    expect(second.orderById).toBe(order)

    // A changed task replaces only its own row and keeps active order stable.
    const changed = [...fresh]
    changed[7] = { ...fresh[7]!, title: 'Renamed' }
    const third = projectTaskList(second, changed)
    expect(third.tasks).toHaveLength(40)
    expect(third.tasks[7]).toBe(changed[7])
    expect(third.tasks[0]).toBe(first.tasks[0])
    expect(third.orderById).toBe(order)
  })

  test('task equality compares every field and still detects an optimistic lane move', () => {
    const base = task(1, {
      archivedDependencyIds: ['dep-old'],
      dependencyIds: ['dep-1'],
      execution: {
        current: {
          attempt: 1,
          change: 'initial',
          locationKind: 'local',
          runtimeNodeId: 'node-1',
          recordedAt: '2026-12-20T11:00:00.000Z',
        },
        attempts: [
          {
            attempt: 1,
            change: 'initial',
            locationKind: 'local',
            runtimeNodeId: 'node-1',
            recordedAt: '2026-12-20T11:00:00.000Z',
          },
        ],
      },
      followUps: [
        {
          id: 'follow-1',
          title: 'Check release',
          dueAt: '2026-12-21T12:00:00.000Z',
          state: 'scheduled',
          author: 'agent',
          createdAt: '2026-12-20T11:00:00.000Z',
        },
      ],
      job: { intentId: 'intent-1', delegationId: 'dlg-1', role: 'worker', state: 'running' },
    })
    expect(sameTaskSummary(base, clone(base))).toBe(true)
    expect(sameTaskSummary(base, { ...base, lifecycleState: 'in_progress' })).toBe(false)
    expect(sameTaskSummary(base, { ...base, version: 2 })).toBe(false)
    expect(sameTaskSummary(base, { ...base, conversation: { channelId: 'channel-1' } })).toBe(false)
    expect(sameTaskSummary(base, { ...base, creator: { kind: 'user', userId: 'user-2' } })).toBe(
      false
    )
    expect(sameTaskSummary(base, { ...base, dependencyIds: ['dep-2'] })).toBe(false)
    expect(sameTaskSummary(base, { ...base, archivedDependencyIds: undefined })).toBe(false)
    expect(
      sameTaskSummary(base, {
        ...base,
        followUps: [{ ...base.followUps![0]!, state: 'fired' }],
      })
    ).toBe(false)
    expect(
      sameTaskSummary(base, {
        ...base,
        execution: { ...base.execution!, attempts: [] },
      })
    ).toBe(false)
    expect(sameTaskSummary(base, { ...base, job: { ...base.job!, state: 'completed' } })).toBe(
      false
    )
    expect(sameTaskSummary(base, { ...base, objectiveContentRefId: 'content-1' })).toBe(false)
    expect(sameTaskSummary(base, { ...base, readOnly: true })).toBe(false)
    expect(sameTaskSummary(base, { ...base, unopened: true })).toBe(false)
    expect(sameTaskSummary(base, { ...base, agentId: undefined })).toBe(false)
    expect(sameTaskSummary(base, { ...base, projectId: undefined })).toBe(false)
  })
})

/**
 * The plain statement of what the projection must give, in one pass over the visible list: the cards each
 * lane mounts are the first `limit(lane)` of the lane, plus any card `keep` names (the
 * open task, a card just moved), so a card the person is acting on is never windowed away.
 */
function windowTaskLanes<T extends Pick<TaskSummary, 'id' | 'lifecycleState'>>(
  tasks: readonly T[],
  limit: (lane: string) => number,
  keep: (id: string) => boolean = () => false
): TaskLaneWindow<T> {
  const laneTotals = new Map<string, number>()
  const lastShown = new Map<string, string>()
  const shownCount = new Map<string, number>()
  const shown: T[] = []
  for (const card of tasks) {
    const lane = card.lifecycleState
    const index = laneTotals.get(lane) ?? 0
    laneTotals.set(lane, index + 1)
    if (index < limit(lane) || keep(card.id)) {
      shown.push(card)
      lastShown.set(lane, card.id)
      shownCount.set(lane, (shownCount.get(lane) ?? 0) + 1)
    }
  }
  const laneEnds = new Set<string>()
  for (const [lane, total] of laneTotals)
    if (total > (shownCount.get(lane) ?? 0)) laneEnds.add(lastShown.get(lane)!)
  return { tasks: shown, laneTotals, laneEnds }
}

const laneLimit = (lane: string) => (lane === 'queued' ? 5 : 3)

describe('task board lane projection', () => {
  const lanes = ['created', 'queued', 'in_progress', 'in_review', 'completed', 'cancelled']
  const many = Array.from({ length: 420 }, (_, index) =>
    task(index, { lifecycleState: lanes[index % lanes.length]! })
  )
  const orderById = new Map(many.map((entry, index) => [entry.id, index]))
  const limit = laneLimit
  const lookup = {
    tasks: () => many,
    orderById: () => orderById,
    isVisible: () => true,
  }
  const oracle = (
    pinned: ReadonlySet<string>,
    selectedId: string | null,
    visible: readonly TaskSummary[] = many
  ) => windowTaskLanes(visible, limit, (id) => id === selectedId || pinned.has(id))

  const expectMatches = (
    pinned: ReadonlySet<string>,
    selectedId: string | null,
    visible: readonly TaskSummary[] = many
  ) => {
    const base = projectTaskLanes(visible, limit)
    const expected = oracle(pinned, selectedId, visible)
    const actual = retainLaneCards(base, pinned, selectedId, lookup)
    expect(actual.tasks.map((entry) => entry.id)).toEqual(expected.tasks.map((entry) => entry.id))
    expect([...actual.laneTotals]).toEqual([...expected.laneTotals])
    expect([...actual.laneEnds].toSorted()).toEqual([...expected.laneEnds].toSorted())
  }

  test('kept cards beyond a page retain board order and lane end markers', () => {
    expectMatches(new Set(), null)
    expectMatches(new Set(['task-0', 'task-7']), null)
    expectMatches(new Set(['task-0', 'task-7']), 'task-14')
    expectMatches(new Set(['task-1', 'task-2', 'task-3', 'task-13']), 'task-402')
    // Visiting already mounted cards changes nothing.
    const base = projectTaskLanes(many, limit)
    const first = retainLaneCards(base, new Set(['task-0']), 'task-1', lookup)
    const second = retainLaneCards(base, new Set(['task-0']), 'task-2', lookup, first)
    expect(second).toBe(first)
  })

  test('projection work allocates only the collections each path needs', () => {
    const NativeMap = globalThis.Map
    const NativeSet = globalThis.Set
    let collections = 0
    let arrayMethods = 0
    class CountingMap extends NativeMap {
      constructor(...args: ConstructorParameters<typeof Map>) {
        super(...args)
        collections += 1
      }
    }
    class CountingSet extends NativeSet {
      constructor(...args: ConstructorParameters<typeof Set>) {
        super(...args)
        collections += 1
      }
    }
    const arrayNames = ['filter', 'map', 'slice', 'toSorted', 'concat', 'flatMap'] as const
    const originals = arrayNames.map((name) => Array.prototype[name])
    const count = <T>(run: () => T): { result: T; collections: number; arrayMethods: number } => {
      collections = 0
      arrayMethods = 0
      globalThis.Map = CountingMap as typeof Map
      globalThis.Set = CountingSet as typeof Set
      for (const name of arrayNames) {
        ;(Array.prototype as unknown as Record<string, unknown>)[name] = function (
          this: unknown[],
          ...args: unknown[]
        ) {
          arrayMethods += 1
          return originals[arrayNames.indexOf(name)]!.apply(this, args)
        }
      }
      try {
        return { result: run(), collections, arrayMethods }
      } finally {
        globalThis.Map = NativeMap
        globalThis.Set = NativeSet
        arrayNames.forEach((name, index) => {
          ;(Array.prototype as unknown as Record<string, unknown>)[name] = originals[index]!
        })
      }
    }

    const first = projectTaskList(undefined, many)
    const order = first.orderById
    const fresh = many.map(clone)
    const unchanged = count(() => projectTaskList(first, fresh))
    expect(unchanged.result.tasks).toBe(first.tasks)
    expect(unchanged.result.orderById).toBe(order)
    expect(unchanged.collections).toBe(0)
    expect(unchanged.arrayMethods).toBe(0)

    const changed = [...fresh]
    changed[11] = { ...fresh[11]!, title: 'Changed' }
    const updated = count(() => projectTaskList(unchanged.result, changed))
    expect(updated.result.tasks).toHaveLength(many.length)
    expect(updated.collections).toBe(0)
    expect(updated.arrayMethods).toBe(0)

    const baseResult = count(() => projectTaskLanes(many, limit))
    const base = baseResult.result
    expect(baseResult.collections).toBe(3)
    expect(baseResult.arrayMethods).toBe(0)

    const none = new Set<string>()
    const one = new Set(['task-0'])
    expect(count(() => retainLaneCards(base, none, null, lookup)).collections).toBe(0)
    expect(count(() => retainLaneCards(base, one, 'task-2', lookup)).collections).toBe(1)
    const keptBase = projectTaskLanes(many, limit)
    const keptLookup = {
      tasks: () => many,
      orderById: () => orderById,
      isVisible: () => true,
    }
    const kept = count(() => retainLaneCards(keptBase, one, 'task-399', keptLookup))
    expect(kept.result.tasks).toContain(many[399])
    expect(kept.collections).toBe(3)
    expect(kept.arrayMethods).toBe(1)
  })

  test('the large-pinned fallback and a filtered visible list match the window oracle', () => {
    const pinned = new Set(many.slice(0, 160).map((entry) => entry.id))
    expectMatches(pinned, 'task-390')
    const visible = many.filter((_, index) => index % 3 !== 1)
    const visibleOrder = new Map(visible.map((entry, index) => [entry.id, index]))
    const visibleSet = new Set(visible.map((entry) => entry.id))
    const visibleLookup = {
      tasks: () => visible,
      orderById: () => visibleOrder,
      isVisible: (entry: TaskSummary) => visibleSet.has(entry.id),
    }
    const base = projectTaskLanes(visible, limit)
    for (const [pinnedIds, selectedId] of [
      [['task-0', 'task-6'], 'task-399'],
      // The selected card can be hidden by the filter; it must not be pulled back in.
      [['task-0'], 'task-1'],
    ] as const) {
      const pinnedSet = new Set(pinnedIds)
      const actual = retainLaneCards(base, pinnedSet, selectedId, visibleLookup)
      const expected = windowTaskLanes(
        visible,
        limit,
        (id) => id === selectedId || pinnedSet.has(id)
      )
      expect(actual.tasks.map((entry) => entry.id)).toEqual(expected.tasks.map((entry) => entry.id))
      expect([...actual.laneEnds].toSorted()).toEqual([...expected.laneEnds].toSorted())
    }
  })
})
