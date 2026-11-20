import { expect, test } from 'bun:test'
import { createRoot, createSignal, flush } from 'solid-js'

import { createKeptViewMode } from '../src/lib/kept-view-mode'

test('a kept view changes mode only while it is shown', () => {
  // The mode is made inside a root and written from outside it, as an app writes: a write inside
  // an owned scope throws in a development build.
  const [showing, setShowing] = createSignal(true)
  const [app, setApp] = createSignal('kanban')
  const { boardOnly, dispose } = createRoot((disposeRoot) => ({
    boardOnly: createKeptViewMode(showing, () => app() === 'kanban'),
    dispose: disposeRoot,
  }))
  expect(boardOnly()).toBe(true)

  // Kanban to Dev: the shell hides and keeps its board.
  setShowing(false)
  setApp('dev')
  flush()
  expect(boardOnly()).toBe(true)

  // Dev to Agent: the shell shows its conversations.
  setApp('agent')
  setShowing(true)
  flush()
  expect(boardOnly()).toBe(false)
  dispose()
})
