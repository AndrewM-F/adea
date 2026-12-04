import { describe, expect, test } from 'bun:test'
import type { PaneLeaf } from '@adea-ai/types/dev-runtime'

import {
  equalizeLayout,
  leafInDirection,
  leafRects,
  resizeInDirection,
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
})
