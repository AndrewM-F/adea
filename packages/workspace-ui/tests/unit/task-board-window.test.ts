import { expect, test } from 'bun:test'

import { taskSearchText } from '../../src/task-board-window'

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
