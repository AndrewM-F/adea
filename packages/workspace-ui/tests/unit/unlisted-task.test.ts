import { expect, test } from 'bun:test'
import { nextUnlistedTask, unlistedTaskFailure } from '../../src/unlisted-task'

const list = [{ id: 'listed' }]

test('only a task the loaded list does not hold is read by itself', () => {
  expect(nextUnlistedTask(undefined, undefined, list)).toBeUndefined()
  expect(nextUnlistedTask(undefined, 'older', undefined)).toBeUndefined()
  expect(nextUnlistedTask(undefined, 'listed', list)).toEqual({ id: 'listed', read: false })
  expect(nextUnlistedTask(undefined, 'older', list)).toEqual({ id: 'older', read: true })
})

test('the answer holds while the same task is open', () => {
  const listed = nextUnlistedTask(undefined, 'listed', list)
  // Archived elsewhere: it left the list, and must not come back through its own read.
  expect(nextUnlistedTask(listed, 'listed', [])).toEqual({ id: 'listed', read: false })
  const older = nextUnlistedTask(undefined, 'older', list)
  expect(nextUnlistedTask(older, 'older', [...list, { id: 'older' }])).toEqual({
    id: 'older',
    read: true,
  })
  expect(nextUnlistedTask(older, 'listed', list)).toEqual({ id: 'listed', read: false })
})

test('a missing or archived task is gone; a failed read says to try again', () => {
  const gone = 'This task is no longer available'
  expect(unlistedTaskFailure({ isError: false })).toBeUndefined()
  expect(unlistedTaskFailure({ isError: false, lifecycleState: 'completed' })).toBeUndefined()
  expect(unlistedTaskFailure({ isError: false, lifecycleState: 'archived' })).toBe(gone)
  expect(unlistedTaskFailure({ isError: true, error: { status: 404 } })).toBe(gone)
  for (const error of [{ status: 503 }, new TypeError('Failed to fetch'), null])
    expect(unlistedTaskFailure({ isError: true, error })).toBe(
      'This task could not be opened. Try again.'
    )
})
