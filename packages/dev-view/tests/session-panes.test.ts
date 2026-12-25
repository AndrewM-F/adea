import { describe, expect, test } from 'bun:test'

import {
  layoutOwnerAfterEdit,
  orderSessionPanes,
  paneFolder,
  withPaneFolder,
} from '../src/layout/session-panes'

const pane = (leafId: string) => ({ leafId })
const ids = (panes: readonly { leafId: string }[]) => panes.map((entry) => entry.leafId)

describe('orderSessionPanes', () => {
  test('puts the focused pane first, then the layout order', () => {
    expect(ids(orderSessionPanes([], [pane('a'), pane('b'), pane('c')], 'b'))).toEqual([
      'b',
      'a',
      'c',
    ])
  })

  test('keeps the earlier focus order behind the newly focused pane', () => {
    const before = orderSessionPanes([], [pane('a'), pane('b'), pane('c')], 'c')
    expect(ids(orderSessionPanes(before, [pane('a'), pane('b'), pane('c')], 'b'))).toEqual([
      'b',
      'c',
      'a',
    ])
  })

  test('drops closed panes and appends new ones', () => {
    const before = orderSessionPanes([], [pane('a'), pane('b')], 'b')
    expect(ids(orderSessionPanes(before, [pane('a'), pane('d')], undefined))).toEqual(['a', 'd'])
  })

  test('ignores a focused leaf that is not a listed pane', () => {
    expect(ids(orderSessionPanes([], [pane('a')], 'editor'))).toEqual(['a'])
  })
})

// #344 Q10: after a one-shot Local session under a Worktree default, tab labels did not match
// their panes. A terminal the new session started was bound into the panes still on screen (the
// last session's, its saved layout not read yet), and that edit made them the new session's.
describe('layoutOwnerAfterEdit', () => {
  test('an edit while the selected session layout loads leaves the panes with their session', () => {
    expect(
      layoutOwnerAfterEdit({ owner: 'rs_old', selected: 'rs_new', selectedLayoutLoading: true })
    ).toBe('rs_old')
  })

  test('once the layout is read, an edit belongs to the selected session', () => {
    expect(
      layoutOwnerAfterEdit({ owner: 'rs_old', selected: 'rs_new', selectedLayoutLoading: false })
    ).toBe('rs_new')
  })

  test('an edit to the selected session own panes stays its own while it reloads', () => {
    expect(
      layoutOwnerAfterEdit({ owner: 'rs_new', selected: 'rs_new', selectedLayoutLoading: true })
    ).toBe('rs_new')
  })
})

test('two sessions with the same pane id keep their own folders', () => {
  const first = withPaneFolder(new Map(), 'rs_a', 'dev-terminal-1', 'src')
  const both = withPaneFolder(first, 'rs_b', 'dev-terminal-1', '')
  expect(paneFolder(both, 'rs_a', 'dev-terminal-1')).toBe('src')
  expect(paneFolder(both, 'rs_b', 'dev-terminal-1')).toBe('')
  // The same report again changes nothing, so nothing is drawn again for it.
  expect(withPaneFolder(both, 'rs_b', 'dev-terminal-1', '')).toBe(both)
})
