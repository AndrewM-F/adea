import { describe, expect, test } from 'bun:test'
import type { PaneLeaf } from '@adea-ai/types/dev-runtime'
import type { SplitLayoutNode } from '@adea-ai/ui/components/layout/split-layout/tree'

import { MIN_SPLIT_PANE_WIDTH } from '../src/layout/operations'
import { chooseSplitPlacement } from '../src/layout/placement'

type Node = SplitLayoutNode<PaneLeaf>
const leaf = (id: string): PaneLeaf => ({ kind: 'leaf', id, pane: 'terminal' })
const row = (a: Node, b: Node, ratio = 0.5): Node => ({
  kind: 'split',
  id: `row-${Math.random()}`,
  direction: 'row',
  ratio,
  children: [a, b],
})
const column = (a: Node, b: Node, ratio = 0.5): Node => ({
  kind: 'split',
  id: `column-${Math.random()}`,
  direction: 'column',
  ratio,
  children: [a, b],
})
const laptop = { width: 1440, height: 860 }

describe('chooseSplitPlacement', () => {
  test('one pane splits right', () => {
    expect(chooseSplitPlacement(leaf('a'), laptop)).toEqual({
      targetLeafId: 'a',
      direction: 'row',
    })
  })

  test('two side-by-side panes split the left column downward', () => {
    expect(chooseSplitPlacement(row(leaf('left'), leaf('right')), laptop)).toEqual({
      targetLeafId: 'left',
      direction: 'column',
    })
  })

  test('two stacked panes split the top row rightward', () => {
    expect(chooseSplitPlacement(column(leaf('top'), leaf('bottom')), laptop)).toEqual({
      targetLeafId: 'top',
      direction: 'row',
    })
  })

  test('three panes fill the open slot of a two by two grid', () => {
    const center = row(column(leaf('a'), leaf('b')), leaf('c'))
    expect(chooseSplitPlacement(center, laptop)).toEqual({ targetLeafId: 'c', direction: 'column' })
  })

  test('three panes pick the biggest pane over a tight one', () => {
    // A wide top row and two short panes below: the top row has the room.
    const center = column(leaf('top'), row(leaf('b'), leaf('c')), 0.6)
    expect(chooseSplitPlacement(center, laptop)).toEqual({ targetLeafId: 'top', direction: 'row' })
  })

  test('a resized layout splits the pane that was made bigger', () => {
    const center = row(leaf('narrow'), leaf('wide'), 0.3)
    expect(chooseSplitPlacement(center, laptop)).toEqual({
      targetLeafId: 'wide',
      direction: 'row',
    })
  })

  test('four panes in a grid split the first pane along its longer side', () => {
    const center = row(column(leaf('a'), leaf('b')), column(leaf('c'), leaf('d')))
    expect(chooseSplitPlacement(center, { width: 1920, height: 1080 })).toEqual({
      targetLeafId: 'a',
      direction: 'row',
    })
  })

  test('never leaves a split right narrower than the minimum pane width', () => {
    const narrow = { width: MIN_SPLIT_PANE_WIDTH * 1.5, height: 300 }
    expect(chooseSplitPlacement(leaf('a'), narrow)).toEqual({
      targetLeafId: 'a',
      direction: 'column',
    })
  })

  test('an unmeasured center still follows the same rules', () => {
    expect(chooseSplitPlacement(row(leaf('l'), leaf('r')), { width: 0, height: 0 })).toEqual({
      targetLeafId: 'l',
      direction: 'column',
    })
  })

  test('candidates limit the panes considered', () => {
    const center = row(leaf('left'), leaf('right'))
    expect(chooseSplitPlacement(center, laptop, ['right'])).toEqual({
      targetLeafId: 'right',
      direction: 'column',
    })
    expect(chooseSplitPlacement(center, laptop, ['missing'])).toBeUndefined()
  })

  test('a full layout has no placement', () => {
    let center: Node = leaf('p0')
    for (let index = 1; index < 8; index += 1) center = row(center, leaf(`p${index}`))
    expect(chooseSplitPlacement(center, laptop)).toBeUndefined()
  })
})
