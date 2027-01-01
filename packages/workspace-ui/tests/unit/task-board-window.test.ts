import { expect, test } from 'bun:test'

import { taskSearchText, windowTaskLanes } from '../../src/task-board-window'

const tasks = Array.from({ length: 10 }, (_, index) => ({
  id: `task-${index}`,
  lifecycleState: index % 2 ? 'queued' : 'created',
}))

test('each lane mounts its first page and marks its last mounted card when more remain', () => {
  const window = windowTaskLanes(tasks, () => 2)
  expect(window.tasks.map(({ id }) => id)).toEqual(['task-0', 'task-1', 'task-2', 'task-3'])
  expect(Object.fromEntries(window.laneTotals)).toEqual({ created: 5, queued: 5 })
  expect([...window.laneEnds]).toEqual(['task-2', 'task-3'])
})

test('a lane that fits mounts everything and has no end marker', () => {
  const window = windowTaskLanes(tasks, (lane) => (lane === 'created' ? 10 : 1))
  expect(window.tasks.filter(({ lifecycleState }) => lifecycleState === 'created')).toHaveLength(5)
  expect([...window.laneEnds]).toEqual(['task-1'])
})

test('a kept card stays mounted past its lane page, in order', () => {
  const window = windowTaskLanes(
    tasks,
    () => 1,
    (id) => id === 'task-8'
  )
  expect(window.tasks.map(({ id }) => id)).toEqual(['task-0', 'task-1', 'task-8'])
  expect([...window.laneEnds].toSorted()).toEqual(['task-1', 'task-8'])
})

test('a 5,000-task board mounts a few hundred cards', () => {
  const lanes = ['created', 'queued', 'in_progress', 'in_review', 'completed', 'cancelled']
  const many = Array.from({ length: 5000 }, (_, index) => ({
    id: `t${index}`,
    lifecycleState: lanes[index % lanes.length]!,
  }))
  expect(windowTaskLanes(many, () => 50).tasks).toHaveLength(300)
})

test('search text is lower-cased once per task object and spans its fields', () => {
  const task = {
    title: 'Launch PLAN',
    objective: 'Confirm Audience',
    kind: 'feature',
    priority: 'high',
  }
  const text = taskSearchText(task as never)
  expect(text).toContain('launch plan')
  expect(text).toContain('confirm audience')
  expect(taskSearchText(task as never)).toBe(text)
})
