import { expect, test } from 'bun:test'

import { leadJobLifecycle, leadJobTitle, type TaskLeadJobState } from '../src/task-lead-job'

test('each job state places its task on the appropriate board column', () => {
  const states: readonly [TaskLeadJobState, string][] = [
    ['requested', 'queued'],
    ['dispatched', 'queued'],
    ['running', 'in_progress'],
    ['awaiting_input', 'in_progress'],
    ['manual_intervention', 'in_progress'],
    ['completed', 'in_review'],
    ['failed', 'cancelled'],
    ['cancelled', 'cancelled'],
  ]
  for (const [state, lifecycle] of states) expect(leadJobLifecycle(state)).toBe(lifecycle)
})

test('job titles fit the board and fall back to a readable role', () => {
  expect(leadJobTitle({ role: 'reviewer', title: ' Review  the\npatch ' })).toBe('Review the patch')
  expect(leadJobTitle({ role: 'code_reviewer', title: '  ' })).toBe('Code reviewer job')
  expect(leadJobTitle({ role: '' })).toBe('Agent job')
  expect(leadJobTitle({ role: 'reviewer', title: 'x'.repeat(121) })).toBe('x'.repeat(119) + '…')
})
