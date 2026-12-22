import { expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()
const { modelProfileDeleteCopy, modelProfileErrorCopy } =
  await import('../../src/agent-model-profile-dialog')
await GlobalRegistrator.unregister()

test.each([
  [0, 'No agents use it.'],
  [1, '1 agent uses it. It goes back to the default model from its next turn.'],
  [2, '2 agents use it. They go back to the default model from their next turn.'],
  [12, '12 agents use it. They go back to the default model from their next turn.'],
])('deleting a profile %i agents use says what happens to them', (count, copy) => {
  expect(modelProfileDeleteCopy(count)).toBe(copy)
})

test('a refused delete says it could not be deleted', () => {
  expect(modelProfileErrorCopy(new Error('503'), 'deleted')).toBe(
    'Profile could not be deleted. Try again.'
  )
  expect(modelProfileErrorCopy(new Error('503'), 'saved')).toBe(
    'Profile could not be saved. Try again.'
  )
})
