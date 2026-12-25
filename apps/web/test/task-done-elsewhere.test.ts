import { expect, mock, test } from 'bun:test'
import { ApiClientError } from '@adea-ai/api-client'
import type { TaskLifecycleState, TaskSummary } from '@adea-ai/types'

import { createRemoteTaskActions } from '../src/lib/remote-tasks'

const task = (lifecycleState: TaskLifecycleState, version: number) =>
  ({ id: 't1', workspaceId: 'w1', lifecycleState, version, conversation: {} }) as TaskSummary
const moved = async () => {
  throw new ApiClientError('The task moved.', 409)
}

/** The actions of a page that read version 3, when another device has written version 4. */
function setup(elsewhere: TaskLifecycleState) {
  const settle = mock((_task: TaskSummary) => undefined)
  const client = {
    completeTask: moved,
    cancelTask: moved,
    queueTask: moved,
    reviewTask: moved,
    getTask: async () => ({ task: task(elsewhere, 4) }),
  }
  return { actions: createRemoteTaskActions(() => client as never, settle), settle }
}

test('a task marked done on another device is done here too, not a failure', async () => {
  const { actions, settle } = setup('completed')
  expect((await actions.complete(task('in_review', 3))).version).toBe(4)
  expect(settle).toHaveBeenCalledTimes(1)
})

test('a task cancelled on another device is cancelled here too', async () => {
  expect(await setup('cancelled').actions.cancel(task('in_review', 3))).toEqual({ stopped: true })
})

test('a task that moved some other way is not changed unseen', async () => {
  const { actions, settle } = setup('in_progress')
  await expect(actions.complete(task('in_review', 3))).rejects.toThrow('The task moved.')
  await expect(actions.cancel(task('in_review', 3))).rejects.toThrow('The task moved.')
  expect(settle).not.toHaveBeenCalled()
})
