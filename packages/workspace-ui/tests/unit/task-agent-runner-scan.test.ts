import { describe, expect, test } from 'bun:test'
import type { AgentSummary, TaskFollowUp, TaskSummary } from '@adea-ai/types'
import { createRoot, createSignal, flush } from 'solid-js'

import {
  createTaskAgentRunner,
  nextDueFollowUp,
  nextRunnableTask,
  unfinishedFollowUp,
} from '../../src/task-agent-runner'

const LEAD = 'lead-1'
const T = Date.parse('2026-12-20T12:00:00.000Z')
const iso = (at: number) => new Date(at).toISOString()

const task = (overrides: Partial<TaskSummary> & Pick<TaskSummary, 'id'>): TaskSummary => ({
  artifactRefs: [],
  conversation: {},
  createdAt: iso(T - 2 * 86_400_000),
  creator: { kind: 'user', userId: 'u' },
  dependencyIds: [],
  kind: 'feature',
  lifecycleState: 'queued',
  objective: 'Do it',
  priority: 'normal',
  title: overrides.id,
  updatedAt: iso(T - 60_000),
  version: 1,
  workspaceId: 'w',
  ...overrides,
})

const followUp = (
  id: string,
  dueAt: string,
  state: TaskFollowUp['state'] = 'scheduled',
  extra: Partial<TaskFollowUp> = {}
): TaskFollowUp => ({
  id,
  title: `Check ${id}`,
  dueAt,
  state,
  author: 'agent',
  createdAt: iso(T - 86_400_000),
  ...extra,
})

type ScanCounts = {
  indexReads: number
  methods: Record<string, number>
}

/** Counts element reads and full-list method lookups on one array, without touching globals. */
function tracked<T>(items: readonly T[], counts: ScanCounts): readonly T[] {
  return new Proxy(items as T[], {
    get(target, property, receiver) {
      if (typeof property === 'string') {
        if (/^\d+$/.test(property)) counts.indexReads += 1
        else if (['filter', 'toSorted', 'sort', 'map', 'flatMap'].includes(property))
          counts.methods[property] = (counts.methods[property] ?? 0) + 1
      }
      return Reflect.get(target, property, receiver)
    },
  })
}

const zeroMethods = (): Record<string, number> => ({
  filter: 0,
  toSorted: 0,
  sort: 0,
  map: 0,
  flatMap: 0,
})

describe('task runner board scans', () => {
  test('selects the runnable task in one pass, preserving priority, time and tie order', () => {
    const scan: ScanCounts = { indexReads: 0, methods: zeroMethods() }
    const trackedTasks = tracked(
      [
        task({ id: 'normal-old', createdAt: iso(T - 3 * 86_400_000) }),
        task({ id: 'high', priority: 'high', agentId: LEAD }),
        task({ id: 'other-agent', priority: 'urgent', agentId: 'someone-else' }),
        task({ id: 'unopened', priority: 'urgent', unopened: true }),
        task({
          id: 'job',
          priority: 'urgent',
          job: { intentId: 'i', delegationId: 'd', role: 'reviewer', state: 'requested' },
        }),
        task({ id: 'urgent-tie-a', priority: 'urgent', createdAt: iso(T - 86_400_000) }),
        task({ id: 'urgent-tie-b', priority: 'urgent', createdAt: iso(T - 86_400_000) }),
        task({ id: 'normal-new', createdAt: iso(T - 86_400_000) }),
      ],
      scan
    )
    expect(nextRunnableTask(trackedTasks, LEAD)?.id).toBe('urgent-tie-a')
    expect(scan.methods.filter).toBe(0)
    expect(scan.methods.toSorted).toBe(0)
    expect(scan.methods.sort).toBe(0)
    expect(scan.indexReads).toBe(8)
  })

  test('builds the dependency index once, only for tasks with dependencies, and preserves settled rules', () => {
    const scan: ScanCounts = { indexReads: 0, methods: zeroMethods() }
    const base = [task({ id: 'open', lifecycleState: 'in_progress' })]
    const tasks = Array.from({ length: 100 }, (_, index) =>
      task({
        id: `queued-${index}`,
        dependencyIds: index === 99 ? ['hidden'] : ['open'],
      })
    )
    const trackedTasks = tracked([...base, ...tasks], scan)
    expect(nextRunnableTask(trackedTasks, LEAD, new Set(), new Set(['hidden']))?.id).toBe(
      'queued-99'
    )
    expect(scan.methods.map).toBe(1)
    expect(scan.methods.filter).toBe(0)
    expect(scan.methods.toSorted).toBe(0)
    expect(nextRunnableTask(trackedTasks, LEAD, new Set(), new Set())?.id).toBeUndefined()
  })

  test('scans each task’s review follow-ups once, preserving held and tie order', () => {
    const scan: ScanCounts = { indexReads: 0, methods: zeroMethods() }
    const tasks = [
      task({
        id: 'later',
        lifecycleState: 'in_review',
        followUps: tracked(
          [
            followUp('held', iso(T - 10_000)),
            followUp('later-a', iso(T - 1_000)),
            followUp('later-b', iso(T - 1_000)),
            followUp('fired', iso(T - 30_000), 'fired'),
          ],
          scan
        ),
      }),
      task({
        id: 'sooner',
        lifecycleState: 'in_review',
        followUps: tracked([followUp('sooner', iso(T - 2_000))], scan),
      }),
    ]
    expect(nextDueFollowUp(tasks, LEAD, T, new Set(), new Set(['held']))?.followUp.id).toBe(
      'sooner'
    )
    expect(scan.methods.filter).toBe(0)
    expect(scan.methods.toSorted).toBe(0)
    expect(scan.methods.sort).toBe(0)
    expect(scan.indexReads).toBe(5)

    const tie = nextDueFollowUp(
      [
        task({
          id: 'tie-task',
          lifecycleState: 'in_review',
          followUps: [followUp('tie-a', iso(T - 2_000)), followUp('tie-b', iso(T - 2_000))],
        }),
      ],
      LEAD,
      T
    )
    expect(tie?.followUp.id).toBe('tie-a')
  })

  test('scans each task’s fired follow-ups once, preserving latest and tie order', () => {
    const scan: ScanCounts = { indexReads: 0, methods: zeroMethods() }
    const firedAt = iso(T - 30_000)
    const leftFollowUps = [
      followUp('early', iso(T - 120_000), 'fired', {
        firedAt: iso(T - 120_000),
        intentId: 'i-early',
      }),
      followUp('latest-a', iso(T - 60_000), 'fired', { firedAt, intentId: 'i-a' }),
      followUp('latest-b', iso(T - 60_000), 'fired', { firedAt, intentId: 'i-b' }),
      followUp('cancelled', iso(T - 60_000), 'cancelled'),
    ]
    const left = task({
      id: 'left',
      lifecycleState: 'in_progress',
      updatedAt: firedAt,
      followUps: tracked(leftFollowUps, scan),
    })
    expect(unfinishedFollowUp([left], LEAD, T + 60_000)).toEqual({
      task: left,
      followUp: leftFollowUps[1],
      intentId: 'i-a',
    })
    expect(scan.methods.filter).toBe(0)
    expect(scan.methods.toSorted).toBe(0)
    expect(scan.methods.sort).toBe(0)
    expect(scan.indexReads).toBe(4)
  })

  test('arms the next follow-up wake from one pass over scheduled checks', async () => {
    const scan: ScanCounts = { indexReads: 0, methods: zeroMethods() }
    const tasks = [
      task({
        id: 'review-a',
        lifecycleState: 'in_review',
        followUps: tracked(
          [
            followUp('done', iso(T - 30_000), 'fired', { firedAt: iso(T - 30_000) }),
            followUp('soon', iso(T + 2_000)),
          ],
          scan
        ),
      }),
      task({
        id: 'review-b',
        lifecycleState: 'in_review',
        followUps: tracked(
          [followUp('later', iso(T + 5_000)), followUp('cancelled', iso(T + 1_000), 'cancelled')],
          scan
        ),
      }),
      task({
        id: 'queued',
        lifecycleState: 'queued',
        agentId: 'someone-else',
        followUps: tracked([followUp('ignored', iso(T + 1_000))], scan),
      }),
    ]
    const delays: number[] = []
    const realSetTimeout = globalThis.setTimeout
    const realClearTimeout = globalThis.clearTimeout
    const realSetInterval = globalThis.setInterval
    const realClearInterval = globalThis.clearInterval
    const storageBefore = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
    ;(globalThis as any).setTimeout = (_fn: unknown, ms: number) => {
      delays.push(ms)
      return 1 as any
    }
    ;(globalThis as any).clearTimeout = () => {}
    ;(globalThis as any).setInterval = () => 1 as any
    ;(globalThis as any).clearInterval = () => {}
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: { getItem: () => null, setItem: () => {} },
    })
    try {
      const dispose = createRoot((stop) => {
        const [taskSignal] = createSignal<readonly TaskSummary[]>(tasks)
        createTaskAgentRunner({
          client: {} as never,
          enabled: () => true,
          workspaceId: () => 'w',
          tasks: taskSignal,
          lead: () => ({ id: LEAD, isWorkspaceLead: true }) as AgentSummary,
          refresh: () => {},
          now: () => T,
          sleep: async () => {},
        })
        return stop
      })
      flush()
      await Promise.resolve()
      await Promise.resolve()
      dispose()
    } finally {
      globalThis.setTimeout = realSetTimeout
      globalThis.clearTimeout = realClearTimeout
      globalThis.setInterval = realSetInterval
      globalThis.clearInterval = realClearInterval
      if (storageBefore) Object.defineProperty(globalThis, 'localStorage', storageBefore)
      else Reflect.deleteProperty(globalThis, 'localStorage')
    }
    expect(delays).toEqual([2_001])
    expect(scan.methods.filter).toBe(0)
    expect(scan.methods.toSorted).toBe(0)
    expect(scan.methods.sort).toBe(0)
  })
})
