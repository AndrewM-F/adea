import { afterEach, beforeEach, expect, jest, test } from 'bun:test'
import { createRoot, createSignal, flush } from 'solid-js'

import { createStoredNameSealing } from '../../src/stored-names'

beforeEach(() => void jest.useFakeTimers())
afterEach(() => void jest.useRealTimers())

const MINUTE = 60_000
const pass = async (ms: number) => {
  jest.advanceTimersByTime(ms)
  for (let turn = 0; turn < 5; turn += 1) await Promise.resolve()
}

test('a computer seals the old names a while after the start and again later, also after a failure', async () => {
  const [workspaceId, setWorkspaceId] = createSignal<string | undefined>(undefined)
  const sealed: string[] = []
  const dispose = createRoot((end) => {
    createStoredNameSealing({
      workspaceId,
      client: {
        hasLocalAgent: (id) => id === 'local',
        sealStoredNames: async (id) => {
          sealed.push(id)
          throw new Error('offline')
        },
      },
    })
    return end
  })
  flush()
  await pass(10 * MINUTE)
  expect(sealed).toEqual([])

  setWorkspaceId('one')
  flush()
  await pass(MINUTE)
  expect(sealed).toEqual([])
  await pass(MINUTE)
  expect(sealed).toEqual(['one'])
  await pass(6 * 60 * MINUTE)
  expect(sealed).toEqual(['one', 'one'])

  // A workspace that lives on this computer has nothing at Adea.
  setWorkspaceId('local')
  flush()
  await pass(12 * 60 * MINUTE)
  expect(sealed).toEqual(['one', 'one'])

  setWorkspaceId('two')
  flush()
  dispose()
  await pass(10 * MINUTE)
  expect(sealed).toEqual(['one', 'one'])
})
