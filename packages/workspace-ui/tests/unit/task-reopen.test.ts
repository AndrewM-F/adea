import { describe, expect, test } from 'bun:test'
import type { TaskSummary } from '@adea-ai/types'

import { validTransitions } from '../../src/task-presentation'
import { taskReopenTarget } from '../../src/task-reopen'

const of = (lifecycleState: TaskSummary['lifecycleState'], channelId?: string) => ({
  lifecycleState,
  conversation: channelId ? { channelId } : {},
})

describe('Reopen (adea#444)', () => {
  test('a finished task goes back to review', () => {
    expect(taskReopenTarget(of('completed', 'c1'))).toBe('in_review')
    expect(taskReopenTarget(of('completed'))).toBe('in_review')
  })

  test('a cancelled task goes back to where it waited: review if the agent worked on it, else the queue', () => {
    expect(taskReopenTarget(of('cancelled', 'c1'))).toBe('in_review')
    expect(taskReopenTarget(of('cancelled'))).toBe('queued')
  })

  test('only resolved tasks reopen, and archived ones stay archived', () => {
    for (const state of ['created', 'queued', 'in_progress', 'in_review', 'archived'] as const)
      expect(taskReopenTarget(of(state, 'c1'))).toBeUndefined()
  })

  test('each reopen target is a legal move on the board, as the server allows it', () => {
    for (const [state, channel] of [
      ['completed', 'c1'],
      ['cancelled', 'c1'],
      ['cancelled', undefined],
    ] as const) {
      const target = taskReopenTarget(of(state, channel))!
      expect(validTransitions[state]).toContain(target)
    }
  })
})
