import { expect, test } from 'bun:test'
import { createRoot, createSignal } from 'solid-js'

import { createKeptViewMode } from '../src/lib/kept-view-mode'

test('a kept view changes mode only while it is shown', () => {
  createRoot((dispose) => {
    const [showing, setShowing] = createSignal(true)
    const [app, setApp] = createSignal('kanban')
    const boardOnly = createKeptViewMode(showing, () => app() === 'kanban')
    expect(boardOnly()).toBe(true)

    // Kanban to Dev: the shell hides and keeps its board.
    setShowing(false)
    setApp('dev')
    expect(boardOnly()).toBe(true)

    // Dev to Agent: the shell shows its conversations.
    setApp('agent')
    setShowing(true)
    expect(boardOnly()).toBe(false)
    dispose()
  })
})
