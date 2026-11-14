import { describe, expect, test } from 'bun:test'
import type { PaneLeaf } from '@adea-ai/types/dev-runtime'

import {
  balancedColumnCount,
  MIN_SPLIT_PANE_WIDTH,
  splitPaneFitting,
  type DevLayoutState,
} from '../src/layout/operations'

const leaf = (id: string): PaneLeaf => ({ kind: 'leaf', id, pane: 'terminal' })
const split = (state: DevLayoutState, id: string, width: number) =>
  splitPaneFitting(
    state,
    state.focusedLeafId,
    { placement: 'after', leaf: leaf(id), splitId: `split-${id}` },
    width
  )
const one = (): DevLayoutState => ({ center: leaf('a'), focusedLeafId: 'a', closed: [] })

describe('balancedColumnCount', () => {
  test('counts the panes side by side in the balanced reflow', () => {
    expect([1, 2, 3, 4, 5, 8].map(balancedColumnCount)).toEqual([1, 2, 2, 2, 3, 4])
  })
})

describe('splitPaneFitting', () => {
  test('splits beside the focused pane when both halves keep the minimum width', () => {
    const next = split(one(), 'b', MIN_SPLIT_PANE_WIDTH * 2)
    expect(next.center).toMatchObject({ kind: 'split', direction: 'row' })
    expect(next.focusedLeafId).toBe('b')
  })

  test('stacks the new pane below when the center is too narrow for two columns', () => {
    const next = split(one(), 'b', MIN_SPLIT_PANE_WIDTH * 2 - 1)
    expect(next.center).toMatchObject({
      kind: 'split',
      direction: 'column',
      children: [{ id: 'a' }, { id: 'b' }],
    })
    expect(next.focusedLeafId).toBe('b')
  })

  test('stacks only the focused pane and keeps the rest of a narrow layout', () => {
    const wide = split(one(), 'b', 2000)
    const next = split(wide, 'c', 700)
    expect(next.center).toMatchObject({
      kind: 'split',
      direction: 'row',
      children: [{ id: 'a' }, { kind: 'split', direction: 'column' }],
    })
  })

  test('keeps the balanced reflow while the width is unknown', () => {
    expect(split(one(), 'b', 0).center).toMatchObject({ direction: 'row' })
  })
})
