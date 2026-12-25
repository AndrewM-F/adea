import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()
const { flush } = await import('solid-js')
// A copy of its own: one loaded by an earlier file listens to that file's window.
const { setTaskReviewRequired, taskReviewRequired } = (await import(
  `../../src/task-review-preference?${import.meta.file}`
)) as typeof import('../../src/task-review-preference')

afterAll(async () => {
  setTaskReviewRequired(true)
  await GlobalRegistrator.unregister()
})

test('follows the choice made in another window', () => {
  setTaskReviewRequired(true)
  flush()
  localStorage.setItem('adea.task-review.v1', 'off')
  window.dispatchEvent(Object.assign(new Event('storage'), { key: 'adea.task-review.v1' }))
  flush()
  expect(taskReviewRequired()).toBe(false)
})
