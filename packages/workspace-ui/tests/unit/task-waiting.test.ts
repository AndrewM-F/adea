import { afterEach, expect, test } from 'bun:test'
import type { TaskSummary } from '@adea-ai/types'
import { flush } from 'solid-js'

import { taskOverviewItem } from '../../src/task-overview-model'
import { publishTaskRunNotes, publishTaskWaitingNotes, taskRunNote } from '../../src/task-run-notes'
import { taskWaitingNotes, type TaskStarter } from '../../src/task-waiting'

const task = (id: string, extra: Partial<TaskSummary> = {}) =>
  ({
    conversation: {},
    createdAt: '2026-12-25T00:00:00.000Z',
    dependencyIds: [],
    id,
    lifecycleState: 'queued',
    objective: 'What to do',
    priority: 'normal',
    title: id,
    updatedAt: '2026-12-25T00:00:00.000Z',
    version: 1,
    workspaceId: 'w',
    ...extra,
  }) as unknown as TaskSummary
const texts = (tasks: readonly TaskSummary[], starter: TaskStarter) =>
  Object.fromEntries([...taskWaitingNotes(tasks, 'octy', starter)].map(([id, n]) => [id, n.text]))

const OWNER = 'Waiting for an owner’s or admin’s computer.'
const OWN = 'Waiting for ADEA to be open on your computer.'

afterEach(() => {
  publishTaskRunNotes(new Map())
  publishTaskWaitingNotes(new Map())
  flush()
})

test('a queued task says whose computer starts it, except beside the runner', () => {
  const tasks = [task('nobody'), task('octy', { agentId: 'octy' })]
  expect(texts(tasks, 'owner_or_admin')).toEqual({ nobody: OWNER, octy: OWNER })
  expect(texts(tasks, 'own_computer')).toEqual({ nobody: OWN, octy: OWN })
  expect(texts(tasks, 'here')).toEqual({})
})

test('only tasks Octy would start say so', () => {
  const tasks = [
    task('planned', { lifecycleState: 'created' }),
    task('running', { lifecycleState: 'in_progress' }),
    task('other', { agentId: 'somebody' }),
    task('job', {
      job: { intentId: 'i', delegationId: 'd', role: 'reviewer', state: 'requested' },
    }),
  ]
  expect(texts(tasks, 'owner_or_admin')).toEqual({})
})

test('an unfinished dependency comes first, and a cancelled one says what to do', () => {
  const tasks = [
    task('open', { lifecycleState: 'in_progress' }),
    task('gone', { lifecycleState: 'cancelled' }),
    task('done', { lifecycleState: 'completed' }),
    task('a', { dependencyIds: ['done', 'open'] }),
    task('b', { dependencyIds: ['open', 'gone'] }),
    task('c', { dependencyIds: ['done'] }),
  ]
  expect(texts(tasks, 'here')).toEqual({
    a: 'Waiting on “open”.',
    b: '“gone” was cancelled. Reopen it or remove the dependency.',
  })
  expect(texts(tasks, 'own_computer').c).toBe(OWN)
})

test('the runner’s own word goes before the reason, and the Tasks row shows it', () => {
  const queued = task('t')
  publishTaskWaitingNotes(taskWaitingNotes([queued], 'octy', 'owner_or_admin'))
  flush()
  expect(taskOverviewItem(queued, { note: taskRunNote('t') }).update).toBe(OWNER)
  publishTaskRunNotes(new Map([['t', { tone: 'progress', text: 'Octy is picking this up.' }]]))
  flush()
  expect(taskRunNote('t')?.text).toBe('Octy is picking this up.')
})
