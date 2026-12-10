// The sidebar's diff counts: a git change re-reads only the worktree it names and merges that one
// count into the rows on screen, and reads land in the order they started.
import { describe, expect, test } from 'bun:test'

import { createDiffOrder, landDiffCounts } from '../src/sidebar/dev-workspace-sidebar'

const counts = (added: number, removed: number) => ({ added, removed })

describe('landDiffCounts', () => {
  test('a git change merges its worktree and leaves the other rows as they were', () => {
    const untouched = counts(1, 0)
    const current = new Map([
      ['wt-a', untouched],
      ['wt-b', counts(2, 2)],
    ])
    const merged = landDiffCounts(current, new Map([['wt-b', counts(5, 1)]]), ['wt-b'])
    expect([...merged]).toEqual([
      ['wt-a', counts(1, 0)],
      ['wt-b', counts(5, 1)],
    ])
    expect(merged.get('wt-a')).toBe(untouched)
    expect(merged).not.toBe(current)
  })

  test('a worktree the read no longer reports loses its counts', () => {
    const current = new Map([['wt-a', counts(1, 0)]])
    expect(landDiffCounts(current, new Map(), ['wt-a']).has('wt-a')).toBe(false)
  })

  test('a read that changes nothing hands back the same map', () => {
    const current = new Map([['wt-a', counts(1, 0)]])
    expect(landDiffCounts(current, new Map([['wt-a', counts(1, 0)]]), ['wt-a'])).toBe(current)
  })

  test('a full batch takes its fresh rows, keeps a newer merge, and drops rows outside it', () => {
    const current = new Map([
      ['wt-a', counts(1, 0)],
      ['wt-b', counts(2, 0)],
      ['wt-gone', counts(9, 9)],
    ])
    const next = new Map([
      ['wt-a', counts(3, 0)],
      ['wt-b', counts(4, 4)],
    ])
    // wt-b was merged by a read that started later, so the batch keeps that value.
    const merged = landDiffCounts(current, next, ['wt-a'], new Set(['wt-a', 'wt-b']))
    expect([...merged]).toEqual([
      ['wt-a', counts(3, 0)],
      ['wt-b', counts(2, 0)],
    ])
  })
})

describe('createDiffOrder', () => {
  test('a slow read cannot bring back counts a newer read already set', () => {
    const order = createDiffOrder()
    const older = order.start()
    const newer = order.start()
    expect(order.claim(newer, ['wt-a'])).toEqual(['wt-a'])
    expect(order.claim(older, ['wt-a', 'wt-b'])).toEqual(['wt-b'])
  })

  test('a later read replaces the counts an earlier read set', () => {
    const order = createDiffOrder()
    const first = order.start()
    const second = order.start()
    expect(order.claim(first, ['wt-a', 'wt-b'])).toEqual(['wt-a', 'wt-b'])
    expect(order.claim(second, ['wt-a'])).toEqual(['wt-a'])
  })
})
