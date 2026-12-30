import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { forgetRoamLeft, roamLeft, roamTyped } = await import('../../src/roam/left')
const { clearAccountStorage } = await import('../../src/account-storage')

afterEach(() => {
  forgetRoamLeft()
  localStorage.clear()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

test('window-held view state survives many keys, and account storage clear drops it', async () => {
  const draft = roamTyped('draft:kept', (kept) => (typeof kept === 'string' ? kept : undefined))
  draft.set('Still here')
  const places = Array.from({ length: 128 }, (_, index) => `place:${index}`)
  for (const [index, key] of places.entries()) roamLeft<number>(key).set(index)
  // User view state is not LRU-evicted: every open place still restores.
  for (const [index, key] of places.entries()) expect(roamLeft<number>(key).get()).toBe(index)
  expect(draft.get()).toBe('Still here')
  // Leaving the account clears the in-memory state (and its persisted copy).
  clearAccountStorage()
  // Account clearing notifies listeners in a microtask.
  await Promise.resolve()
  await Promise.resolve()
  expect(roamLeft<number>('place:0').get()).toBeUndefined()
  expect(draft.get()).toBeUndefined()
})
