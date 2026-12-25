// Signing out also reaches what this window holds in memory. The browser tells only the other
// windows about a removed key, so a store here kept the last account's value and gave it to the next.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()
afterAll(() => GlobalRegistrator.unregister())

const { signOutAccountStorage } = await import('../../src/account-storage')
const { launchSelectionMemory, LAUNCH_SELECTION_KEY, rememberLaunchSelection } =
  await import('../../src/launch-selection-memory')

test('the next account does not start from the harness the last one picked', async () => {
  rememberLaunchSelection({ harnessId: 'codex', modelId: 'model-a' })
  expect(launchSelectionMemory().last.harnessId).toBe('codex')
  signOutAccountStorage()
  expect(localStorage.getItem(LAUNCH_SELECTION_KEY)).toBeNull()
  // Stores hear of it a microtask later.
  await Promise.resolve()
  expect(launchSelectionMemory().last).toEqual({})
})
