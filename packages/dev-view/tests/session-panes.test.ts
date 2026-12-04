import { describe, expect, test } from 'bun:test'

import { orderSessionPanes } from '../src/layout/session-panes'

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
