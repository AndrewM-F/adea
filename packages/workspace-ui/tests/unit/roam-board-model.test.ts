import type { BoardItem } from '@adea-ai/types/roam/canvas'
import { expect, test } from 'bun:test'

import {
  boardItems,
  BoardHistory,
  changeBefore,
  describeItem,
  itemAt,
  liveSketches,
  shapeItem,
  STROKE_POINTS_MAX,
  strokeItems,
  textLines,
} from '../../src/roam/board-model'

const style = { color: 'ink', stroke: 'medium', fill: 'none' } as const
const rect = (id: string, z: number, at: Partial<BoardItem> = {}): BoardItem => ({
  id,
  z,
  x: 0,
  y: 0,
  w: 100,
  h: 50,
  rotation: 0,
  style,
  body: { kind: 'rect' },
  author: { kind: 'person', person: 'a' },
  ...at,
})

test('events add, replace and remove items, and a reset starts over', () => {
  const first = boardItems([], {
    kind: 'items',
    reset: true,
    put: [rect('b', 2), rect('a', 1)],
    gone: [],
    more: false,
  })
  expect(first.map(({ id }) => id)).toEqual(['a', 'b'])
  const next = boardItems(first, {
    kind: 'items',
    put: [rect('a', 3)],
    gone: ['b'],
    more: false,
  })
  expect(next.map(({ id, z }) => [id, z])).toEqual([['a', 3]])
  expect(boardItems(next, { kind: 'items', put: [], gone: [], more: false })).toBe(next)
  const over = { kind: 'items', reset: true, put: [rect('c', 1)], gone: [], more: false } as const
  expect(boardItems(next, over).map(({ id }) => id)).toEqual(['c'])
})

test('a long stroke becomes several items that meet, each within the limit', () => {
  const points = Array.from({ length: STROKE_POINTS_MAX * 2 }, (_, x) => ({ x, y: x % 7 }))
  let id = 0
  const items = strokeItems(points, style, () => `${(id += 1)}`)
  expect(items).toHaveLength(3)
  for (const { body } of items) {
    if (body.kind !== 'pencil') throw new Error('not a stroke')
    expect(body.points.length).toBeLessThanOrEqual(STROKE_POINTS_MAX * 2)
    expect(body.points.every((value) => value >= 0 && value <= 1)).toBe(true)
  }
  expect(items[1]!.x).toBe(items[0]!.x + items[0]!.w)
})

test('an arrow keeps the direction it was drawn in, and a click draws nothing', () => {
  const arrow = shapeItem('line', { x: 50, y: 0 }, { x: 0, y: 40 }, style, 'l')!
  expect(arrow).toMatchObject({ x: 0, y: 0, w: 50, h: 40 })
  expect(arrow.body).toMatchObject({ x1: 1, y1: 0, x2: 0, y2: 1, arrow: 'end' })
  expect(shapeItem('rect', { x: 1, y: 1 }, { x: 2, y: 2 }, style, 'r')).toBeUndefined()
})

test('the topmost item is hit, a turned one where it is seen, and a line only near itself', () => {
  const below = rect('below', 1)
  const above = rect('above', 2)
  expect(itemAt([below, above], { x: 10, y: 10 }, 2)?.id).toBe('above')
  const turned = rect('turned', 1, { rotation: Math.PI / 2 })
  expect(itemAt([turned], { x: 50, y: -20 }, 2)?.id).toBe('turned')
  expect(itemAt([turned], { x: 5, y: 25 }, 2)).toBeUndefined()
  const body = { kind: 'line', x1: 0, y1: 0, x2: 1, y2: 1, arrow: 'none' } as const
  const line = rect('line', 1, { body })
  expect(itemAt([line], { x: 50, y: 25 }, 2)?.id).toBe('line')
  expect(itemAt([line], { x: 90, y: 5 }, 2)).toBeUndefined()
})

test('undo takes back only this person’s edits, and leaves what someone changed since', () => {
  const history = new BoardHistory()
  const item = rect('a', 1)
  const changes = [{ item: 'a', x: 10, color: 'red' as const }]
  history.did({ kind: 'add', items: ['a'] })
  history.did({ kind: 'change', before: changeBefore([item], changes), after: changes })
  // Someone else moved it on; the color still is what this person wrote.
  const now = rect('a', 1, { x: 99, style: { ...style, color: 'red' } })
  expect(history.undo([now])).toEqual({ kind: 'change', changes: [{ item: 'a', color: 'ink' }] })
  expect(history.undo([now])).toEqual({ kind: 'erase', items: ['a'] })
  expect(history.canUndo).toBe(false)
  expect(history.redo([now])).toEqual({ kind: 'restore', items: ['a'] })
  history.did({ kind: 'erase', items: ['a'] })
  expect(history.canRedo).toBe(false)
  expect(history.undo([])).toEqual({ kind: 'restore', items: ['a'] })
})

const part = (points: number[]) => ({ kind: 'stroke', item: 's', style, points }) as const

test('a stroke under way grows and goes with its end', () => {
  const who = { kind: 'person', person: 'b' } as const
  const drawn = liveSketches(liveSketches([], part([0, 0]), who), part([1, 1]), who)
  expect(drawn).toHaveLength(1)
  expect(drawn[0]!.points).toEqual([0, 0, 1, 1])
  expect(liveSketches(drawn, { kind: 'end', item: 's' }, who)).toEqual([])
})

test('text wraps at the box, and items are described in words', () => {
  expect(textLines('one two\nthree', 20, 45)).toEqual(['one', 'two', 'thre', 'e'])
  expect(describeItem(rect('a', 1, { style: { ...style, color: 'blue' } }))).toBe('Blue rectangle')
  const body = { kind: 'text', text: 'ship it', size: 20 } as const
  expect(describeItem(rect('a', 1, { body }))).toBe('Ship it')
})
