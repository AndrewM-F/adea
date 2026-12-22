import { expect, test } from 'bun:test'
import { openSignedInWorkspace } from '../src/lib/desktop-workspace-session'

const wait = async () => undefined

/** Opens that throw the first `failures` times. */
function opener(failures: number) {
  const state = { opens: 0 }
  return {
    state,
    open: async () => {
      if (++state.opens <= failures) throw new Error('view did not mount')
    },
  }
}

test('a workspace that does not open the first time opens on the second, with no failure', async () => {
  const { state, open } = opener(1)
  expect(await openSignedInWorkspace({ open, isCurrent: () => true, wait })).toBeUndefined()
  expect(state.opens).toBe(2)
})

test('a workspace that never opens is returned, not thrown as a failed sign-in', async () => {
  const { state, open } = opener(9)
  const result = await openSignedInWorkspace({ open, isCurrent: () => true, wait })
  expect(result?.error).toEqual(new Error('view did not mount'))
  expect(state.opens).toBe(2)
})

test('a newer request ends it quietly', async () => {
  const { state, open } = opener(9)
  expect(await openSignedInWorkspace({ open, isCurrent: () => false, wait })).toBeUndefined()
  expect(state.opens).toBe(1)
})
