import { describe, expect, test } from 'bun:test'
import type { TaskSummary } from '@adea-ai/types'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'
import {
  compactAge,
  DEFAULT_TASK_OVERVIEW_QUERY,
  firstLine,
  followUpWhen,
  groupTaskOverview,
  taskJobSignal,
  taskJobUpdate,
  taskOverviewItem,
  taskOverviewStatus,
  taskTurnSignal,
  updatedLabel,
} from '../../src/task-overview-model'
import {
  earlierStepsLabel,
  foldTaskSteps,
  questionWaiting,
  taskSteps,
} from '../../src/task-steps-model'

const NOW = Date.parse('2026-12-19T12:00:00.000Z')

function task(overrides: Partial<TaskSummary> & Pick<TaskSummary, 'id'>): TaskSummary {
  return {
    title: `Task ${overrides.id}`,
    objective: '',
    lifecycleState: 'in_progress',
    priority: 'normal',
    conversation: {},
    createdAt: '2026-12-19T10:00:00.000Z',
    updatedAt: '2026-12-19T11:00:00.000Z',
    ...overrides,
  } as TaskSummary
}

const datedRow = (id: string, updatedAt: string) => taskOverviewItem(task({ id, updatedAt }))

describe('task overview status', () => {
  test('the record decides, and a lead turn only sharpens an In progress task', () => {
    expect(taskOverviewStatus('completed')).toBe('resolved')
    expect(taskOverviewStatus('cancelled', 'awaiting_input')).toBe('resolved')
    expect(taskOverviewStatus('in_review', 'running')).toBe('ready_for_review')
    expect(taskOverviewStatus('queued', 'running')).toBe('on_hold')
    expect(taskOverviewStatus('in_progress')).toBe('working')
    expect(taskOverviewStatus('in_progress', 'awaiting_input')).toBe('needs_input')
    expect(taskOverviewStatus('in_progress', 'stopped')).toBe('needs_input')
    expect(taskOverviewStatus('in_progress', 'completed')).toBe('ready_for_review')
  })

  test('lead turn states fold into four signals', () => {
    expect(taskTurnSignal('blocked')).toBe('awaiting_input')
    expect(taskTurnSignal('dispatch_pending')).toBe('running')
    expect(taskTurnSignal('timed_out')).toBe('stopped')
    expect(taskTurnSignal(undefined)).toBeUndefined()
  })

  test('a row says where the task stands', () => {
    expect(
      taskOverviewItem(task({ id: 'a', objective: '\n## Ship the sidebar\nmore' })).update
    ).toBe('Ship the sidebar')
    expect(taskOverviewItem(task({ id: 'a' }), { turn: 'awaiting_input' }).update).toBe(
      'Waiting on you'
    )
    expect(taskOverviewItem(task({ id: 'a' }), { update: 'Ran the tests' }).update).toBe(
      'Ran the tests'
    )
    expect(firstLine('   ')).toBeUndefined()
  })

  test('a task whose run ended without an answer needs the person, never reads Working', () => {
    const text = 'Octy stopped. Open its conversation.'
    const running = task({ id: 'a' })
    expect(
      taskOverviewItem(running, { note: { tone: 'blocked', text, stopped: true } })
    ).toMatchObject({
      status: 'needs_input',
      update: 'The agent stopped. Open the task to decide what happens next.',
    })
    // A start that failed is tried again: still Working, with why.
    expect(
      taskOverviewItem(running, { note: { tone: 'blocked', text: 'Retrying.' } })
    ).toMatchObject({ status: 'working', update: 'Retrying.' })
    expect(
      taskOverviewItem(task({ id: 'b', lifecycleState: 'in_review' }), {
        note: { tone: 'blocked', text, stopped: true },
      }).status
    ).toBe('ready_for_review')
  })
})

describe('task overview groups', () => {
  const items = [
    task({ id: 'working', updatedAt: '2026-12-19T11:59:00.000Z' }),
    task({ id: 'review', lifecycleState: 'in_review' }),
    task({ id: 'hold', lifecycleState: 'queued', priority: 'urgent' }),
    task({ id: 'done', lifecycleState: 'completed', projectId: 'p2' }),
    task({ id: 'ask', projectId: 'p1' }),
  ].map((entry) => taskOverviewItem(entry, entry.id === 'ask' ? { turn: 'awaiting_input' } : {}))

  test('priority puts what needs the person first, resolved stays apart', () => {
    const groups = groupTaskOverview(items, DEFAULT_TASK_OVERVIEW_QUERY)
    expect(groups.important.map(({ id }) => id)).toEqual(['ask', 'review', 'working', 'hold'])
    expect(groups.resolved.map(({ id }) => id)).toEqual(['done'])
  })

  test('recent sorts by the newest change', () => {
    const groups = groupTaskOverview(items, { ...DEFAULT_TASK_OVERVIEW_QUERY, sort: 'recent' })
    expect(groups.important[0]!.id).toBe('working')
  })

  test('orders instants across offsets, breaking ties by id and keeping the original rows', () => {
    const later = datedRow('later', '2026-12-19T10:00:00.001Z')
    const a = datedRow('a', '2026-12-19T05:00:00-05:00')
    const b = datedRow('b', '2026-12-19T11:00:00+01:00')
    const input = Object.freeze([b, later, a])
    for (const sort of ['recent', 'priority'] as const) {
      const { important } = groupTaskOverview(input, { ...DEFAULT_TASK_OVERVIEW_QUERY, sort })
      expect(important).toHaveLength(3)
      expect(important[0]).toBe(later)
      expect(important[1]).toBe(a)
      expect(important[2]).toBe(b)
    }
  })

  test('large groups read each row timestamp at most once per sort', () => {
    let reads = 0
    const rows = Array.from({ length: 256 }, (_, index) => {
      const updatedAt = new Date(NOW - ((index * 73) % 257) * 1000).toISOString()
      return {
        ...taskOverviewItem(
          task({
            id: String(index),
            lifecycleState: index % 2 ? 'completed' : 'in_progress',
          })
        ),
        get updatedAt() {
          reads++
          return updatedAt
        },
      }
    })
    for (const sort of ['recent', 'priority'] as const) {
      reads = 0
      const groups = groupTaskOverview(rows, { ...DEFAULT_TASK_OVERVIEW_QUERY, sort })
      expect(groups.important).toHaveLength(128)
      expect(groups.resolved).toHaveLength(128)
      expect(reads).toBeLessThanOrEqual(rows.length)
    }
  })

  test('a repeated sort of unchanged rows parses no timestamp again', () => {
    let reads = 0
    const rows = Array.from({ length: 128 }, (_, index) => {
      const updatedAt = new Date(NOW - ((index * 73) % 257) * 1000).toISOString()
      return {
        ...taskOverviewItem(task({ id: String(index) })),
        get updatedAt() {
          reads++
          return updatedAt
        },
      }
    })
    groupTaskOverview(rows, DEFAULT_TASK_OVERVIEW_QUERY)
    expect(reads).toBe(rows.length)
    reads = 0
    groupTaskOverview(rows, { ...DEFAULT_TASK_OVERVIEW_QUERY, sort: 'recent' })
    expect(reads).toBe(0)
  })

  test('searching reads each row label at most once across searches', () => {
    let titleReads = 0
    let updateReads = 0
    const rows = Array.from({ length: 128 }, (_, index) => {
      const base = taskOverviewItem(
        task({ id: String(index), title: `Café ${index}`, objective: `Résumé ${index}` })
      )
      return {
        ...base,
        get title() {
          titleReads++
          return base.title
        },
        get update() {
          updateReads++
          return base.update
        },
      }
    })
    // An empty search matches everything without reading any row's text.
    groupTaskOverview(rows, DEFAULT_TASK_OVERVIEW_QUERY)
    expect([titleReads, updateReads]).toEqual([0, 0])

    // A search that matches nothing reads both labels once per row.
    const query = { ...DEFAULT_TASK_OVERVIEW_QUERY, search: 'no such text' }
    const first = groupTaskOverview(rows, query)
    expect(first.important).toHaveLength(0)
    expect(titleReads).toBe(rows.length)
    expect(updateReads).toBe(rows.length)

    // Repeating the search, or searching for another label, reads no row label again.
    groupTaskOverview(rows, query)
    const matched = groupTaskOverview(rows, { ...query, search: 'CAFÉ' })
    expect(matched.important).toHaveLength(rows.length)
    expect(titleReads).toBe(rows.length)
    expect(updateReads).toBe(rows.length)
  })

  test('filters by status, project and search', () => {
    const query = DEFAULT_TASK_OVERVIEW_QUERY
    expect(
      groupTaskOverview(items, { ...query, statuses: new Set(['on_hold']) }).important.map(
        ({ id }) => id
      )
    ).toEqual(['hold'])
    expect(groupTaskOverview(items, { ...query, projectId: 'p1' }).important).toHaveLength(1)
    expect(groupTaskOverview(items, { ...query, search: 'TASK REV' }).important[0]!.id).toBe(
      'review'
    )
    const accented = items.map((item) => ({ ...item, title: item.title.replace('e', 'é') }))
    expect(groupTaskOverview(accented, { ...query, search: 'task rev' }).important[0]!.id).toBe(
      'review'
    )
  })
})

describe('ages', () => {
  test('compact ages and the detail label', () => {
    expect(compactAge('2026-12-19T11:59:40.000Z', NOW)).toBe('now')
    expect(compactAge('2026-12-19T11:58:00.000Z', NOW)).toBe('2m')
    expect(compactAge('2026-12-19T06:00:00.000Z', NOW)).toBe('6h')
    expect(compactAge('2026-12-16T12:00:00.000Z', NOW)).toBe('3d')
    expect(compactAge('2026-11-19T12:00:00.000Z', NOW)).toBe('4w')
    expect(compactAge('not a date', NOW)).toBe('')
    expect(updatedLabel('2026-12-19T05:00:00.000Z', NOW)).toBe('Updated 7h ago')
    expect(updatedLabel('2026-12-19T12:00:00.000Z', NOW)).toBe('Updated just now')
  })
})

const plan = (items: readonly Record<string, unknown>[]) =>
  ({ kind: 'plan.observed', payload: { items } }) as unknown as RuntimeEvent
const questionEvent = (kind: string, requestId: string) =>
  ({ kind, payload: { requestId } }) as unknown as RuntimeEvent

const local = (day: number, hour: number, minute = 0) =>
  new Date(2026, 11, day, hour, minute).toISOString()
const followUp = (dueAt: string, state: 'scheduled' | 'fired' | 'cancelled' = 'scheduled') => ({
  id: dueAt,
  title: 'Check the first backup in R2',
  dueAt,
  state,
  author: 'agent' as const,
  createdAt: local(19, 9),
})

describe('task follow-ups', () => {
  test('a finished task with a check scheduled waits On hold, naming the next check', () => {
    const now = new Date(2026, 11, 19, 12).getTime()
    const item = taskOverviewItem(
      task({
        id: 'r',
        lifecycleState: 'in_review',
        followUps: [
          followUp(local(21, 9)),
          followUp(local(20, 3, 30)),
          followUp(local(19, 8), 'fired'),
        ],
      }),
      { now }
    )
    expect(item.status).toBe('on_hold')
    expect(item.update).toMatch(/^Next check 3:30\sAM tomorrow · Check the first backup in R2$/)
  })

  test('a task the agent is working, or one waiting on the person, keeps its status', () => {
    const followUps = [followUp(local(20, 9))]
    expect(taskOverviewItem(task({ id: 'w', followUps })).status).toBe('working')
    expect(taskOverviewItem(task({ id: 'n', followUps }), { turn: 'awaiting_input' }).status).toBe(
      'needs_input'
    )
    expect(
      taskOverviewItem(
        task({
          id: 'c',
          lifecycleState: 'in_review',
          followUps: [followUp(local(20, 9), 'cancelled')],
        })
      ).status
    ).toBe('ready_for_review')
  })

  test('when a check is due reads like a person would say it', () => {
    const now = new Date(2026, 11, 19, 12).getTime()
    expect(followUpWhen(local(19, 15), now)).toMatch(/^3:00\sPM$/)
    expect(followUpWhen(local(20, 9), now)).toMatch(/^9:00\sAM tomorrow$/)
    expect(followUpWhen(local(22, 9), now)).toMatch(/^[A-Z][a-z]{2} 9:00\sAM$/)
    expect(followUpWhen(local(31, 9), now)).toMatch(/^Dec 31, 9:00\sAM$/)
  })
})

describe('task steps', () => {
  test('the newest plan is the checklist', () => {
    const steps = taskSteps({
      events: [
        plan([{ id: 'old', title: 'Old', status: 'completed' }]),
        plan([
          { id: 'a', title: 'Read the code', status: 'completed' },
          { id: 'b', title: 'Build it', status: 'in_progress', description: 'Sidebar first' },
          { id: 'c', title: 'Test it', status: 'pending' },
        ]),
      ],
      children: [],
      waitingOnYou: false,
    })
    expect(steps.map(({ id, status }) => [id, status])).toEqual([
      ['a', 'done'],
      ['b', 'current'],
      ['c', 'upcoming'],
    ])
    expect(steps[1]!.detail).toBe('Sidebar first')
  })

  test('without a plan each child job is a step, and a question marks the current one', () => {
    const steps = taskSteps({
      events: [],
      children: [
        { delegationId: 'd1', name: 'Researcher', state: 'completed', handoff: 'Find the API' },
        { delegationId: 'd2', name: 'Coder', state: 'running' },
      ],
      waitingOnYou: true,
    })
    expect(steps.map(({ title, status }) => [title, status])).toEqual([
      ['Find the API', 'done'],
      ['Coder', 'waiting'],
    ])
  })

  test('a question with nothing under way adds a step', () => {
    const steps = taskSteps({ events: [], children: [], waitingOnYou: true })
    expect(steps).toEqual([{ id: 'waiting-on-you', title: 'Waiting on you', status: 'waiting' }])
  })

  test('finished steps fold behind the last one before the step under way', () => {
    const steps = ['done', 'done', 'done', 'current', 'upcoming'].map((status, index) => ({
      id: `s${index}`,
      title: `Step ${index}`,
      status: status as 'done' | 'current' | 'upcoming',
    }))
    const fold = foldTaskSteps(steps)
    expect(fold.earlier.map(({ id }) => id)).toEqual(['s0', 's1'])
    expect(fold.shown.map(({ id }) => id)).toEqual(['s2', 's3', 's4'])
    expect(foldTaskSteps(steps.slice(0, 3)).shown.map(({ id }) => id)).toEqual(['s2'])
    expect(earlierStepsLabel(1)).toBe('1 earlier step')
    expect(earlierStepsLabel(8)).toBe('8 earlier steps')
  })
})

test('a question waits until it is resolved or expires', () => {
  expect(questionWaiting([questionEvent('question.requested', 'q1')])).toBe(true)
  expect(
    questionWaiting([
      questionEvent('question.requested', 'q1'),
      questionEvent('question.resolved', 'q1'),
    ])
  ).toBe(false)
  expect(
    questionWaiting([
      questionEvent('question.requested', 'q1'),
      questionEvent('question.expired', 'q1'),
    ])
  ).toBe(false)
})

test("a job's own state decides its status and its line", () => {
  const base = {
    id: 'j',
    title: 'Compare PDF libraries',
    lifecycleState: 'in_progress',
    priority: 'normal',
    conversation: { channelId: 'c' },
    createdAt: '2026-12-19T10:00:00.000Z',
    updatedAt: '2026-12-19T10:00:00.000Z',
    version: 1,
  } as unknown as TaskSummary
  const job = (state: NonNullable<TaskSummary['job']>['state']) => ({
    ...base,
    job: { intentId: 'i', delegationId: 'd', role: 'code_reviewer', state },
  })
  expect(taskOverviewItem(job('running'), { turn: 'completed' })).toMatchObject({
    status: 'working',
    update: 'Code reviewer · On it',
  })
  expect(taskOverviewItem(job('awaiting_input'), { ask: 'Which branch?' }).update).toEndWith(
    '· Which branch?'
  )
  expect(taskOverviewItem(job('manual_intervention'))).toMatchObject({
    status: 'needs_input',
    update: 'Code reviewer · Needs a decision',
  })
  expect(taskJobSignal(job('failed').job)).toBe('stopped')
  expect(taskJobUpdate(job('completed').job)).toBe(
    'Code reviewer · Finished, outcome sent to the chat'
  )
})
