import { describe, expect, test } from 'bun:test'
import type { PaneLeaf } from '@adea-ai/types/dev-runtime'

import {
  equalizeLayout,
  leafInDirection,
  leafRects,
  resizeInDirection,
  swapInDirection,
  swapSplitChildren,
  toggleSplitDirection,
} from '../src/layout/directional'
import type { DevLayoutState } from '../src/layout/operations'

const leaf = (id: string) => ({ kind: 'leaf', id, pane: 'terminal' }) as unknown as PaneLeaf
const split = (
  id: string,
  direction: 'row' | 'column',
  ratio: number,
  first: unknown,
  second: unknown
) => ({ kind: 'split', id, direction, ratio, children: [first, second] })

// a | (b over c), with c split again into c | d:
// ┌───┬──────┐
// │   │  b   │
// │ a ├───┬──┤
// │   │ c │d │
// └───┴───┴──┘
const state = {
  center: split(
    'root',
    'row',
    0.5,
    leaf('a'),
    split('right', 'column', 0.5, leaf('b'), split('bottom', 'row', 0.5, leaf('c'), leaf('d')))
  ),
  focusedLeafId: 'a',
  closed: [],
} as unknown as DevLayoutState

describe('panes by direction', () => {
  test('focus finds the touching pane that shares the most edge', () => {
    expect(leafInDirection(state, 'a', 'right')?.id).toBe('b')
    expect(leafInDirection(state, 'a', 'left')).toBeUndefined()
    expect(leafInDirection(state, 'c', 'left')?.id).toBe('a')
    expect(leafInDirection(state, 'c', 'right')?.id).toBe('d')
    expect(leafInDirection(state, 'c', 'up')?.id).toBe('b')
    expect(leafInDirection(state, 'b', 'down')?.id).toBe('c')
    expect(leafInDirection(state, 'd', 'down')).toBeUndefined()
  })

  test('resize moves the nearest divider on that axis and stops at the limit', () => {
    const wider = resizeInDirection(state, 'c', 'right')
    const rects = leafRects(wider.center)
    expect(rects.get('c')!.width).toBeCloseTo(0.275)
    expect(rects.get('a')!.width).toBeCloseTo(0.5)
    const taller = resizeInDirection(state, 'a', 'up')
    expect(taller).toBe(state)
    let pushed = state
    for (let index = 0; index < 20; index++) pushed = resizeInDirection(pushed, 'a', 'left')
    expect(leafRects(pushed.center).get('a')!.width).toBeCloseTo(0.1)
    expect(resizeInDirection(pushed, 'a', 'left')).toBe(pushed)
  })

  test('equalize gives every pane an even share along each axis', () => {
    const even = equalizeLayout(state)
    const rects = leafRects(even.center)
    // Three columns across the bottom row: a, c, d.
    expect(rects.get('a')!.width).toBeCloseTo(1 / 3)
    expect(rects.get('c')!.width).toBeCloseTo(1 / 3)
    expect(rects.get('d')!.width).toBeCloseTo(1 / 3)
    expect(equalizeLayout(even)).toBe(even)
  })

  test('toggleSplitDirection flips the focused pane split between row and column', () => {
    const toggled = toggleSplitDirection(state, 'c')
    const rects = leafRects(toggled.center)
    // c and d were side-by-side in `bottom`; now c is stacked above d.
    expect(rects.get('c')!.width).toBeCloseTo(0.5)
    expect(rects.get('d')!.width).toBeCloseTo(0.5)
    expect(rects.get('c')!.y).toBeLessThan(rects.get('d')!.y)
    // Toggling again returns to the original orientation.
    const back = toggleSplitDirection(toggled, 'c')
    expect(leafRects(back.center).get('c')!.x).toBeLessThan(leafRects(back.center).get('d')!.x)
  })

  test('swapSplitChildren swaps the two sides of the focused pane split and mirrors its ratio', () => {
    const asymmetric = resizeInDirection(state, 'c', 'right')
    const before = leafRects(asymmetric.center)
    const swapped = swapSplitChildren(asymmetric, 'c')
    const after = leafRects(swapped.center)
    // d is now on the left of c and each pane keeps its own width.
    expect(after.get('d')!.x).toBeLessThan(after.get('c')!.x)
    expect(after.get('d')!.width).toBeCloseTo(before.get('d')!.width)
    expect(after.get('c')!.width).toBeCloseTo(before.get('c')!.width)
  })

  test('swapInDirection swaps with the touching pane in that geometric direction', () => {
    // From c (bottom-left of right half), left is a and up is b.
    const swappedLeft = swapInDirection(state, 'c', 'left')
    expect(leafRects(swappedLeft.center).get('c')).toEqual(leafRects(state.center).get('a'))
    expect(leafRects(swappedLeft.center).get('a')).toEqual(leafRects(state.center).get('c'))
    const swappedUp = swapInDirection(state, 'c', 'up')
    expect(leafRects(swappedUp.center).get('c')).toEqual(leafRects(state.center).get('b'))
    expect(leafRects(swappedUp.center).get('b')).toEqual(leafRects(state.center).get('c'))
    // At the edge, swapInDirection is a no-op.
    expect(swapInDirection(state, 'a', 'left')).toBe(state)
  })
})
