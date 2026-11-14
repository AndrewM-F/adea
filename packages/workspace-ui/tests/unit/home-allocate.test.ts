import { describe, expect, test } from 'bun:test'
import { allocateHomeRows } from '../../src/home-allocate'

const rows = (count: number, height = 40, gap = 0) =>
  Array.from({ length: count }, (_, index) => height + (index ? gap : 0))

describe('home row allocator', () => {
  test('every widget gets its chrome and one row, even when space is short', () => {
    expect(
      allocateHomeRows(50, 16, [
        { chrome: 40, rows: rows(5) },
        { chrome: 40, rows: rows(5) },
      ])
    ).toEqual([1, 1])
  })

  test('hands out rows round-robin in column order while the next row fits', () => {
    // 2 × (40 chrome + 40) + 16 gap = 176 used; 100 more fits two rows: one each.
    expect(
      allocateHomeRows(276, 16, [
        { chrome: 40, rows: rows(5) },
        { chrome: 40, rows: rows(5) },
      ])
    ).toEqual([2, 2])
    // 120 more: the first widget gets the odd row.
    expect(
      allocateHomeRows(296, 16, [
        { chrome: 40, rows: rows(5) },
        { chrome: 40, rows: rows(5) },
      ])
    ).toEqual([3, 2])
  })

  test('a widget that runs out of items stops; the others take the space', () => {
    expect(
      allocateHomeRows(600, 16, [
        { chrome: 40, rows: rows(1) },
        { chrome: 40, rows: rows(10) },
      ])
      // 600 − (40 + 40) − 16 − (40 + 40) = 424 left: 10 more rows fit, but only 9 remain.
    ).toEqual([1, 10])
  })

  test('only whole rows: a row that does not fit is never shown', () => {
    // Used 40 + 40; 79 left fits one more 40 px row, not two.
    expect(allocateHomeRows(159, 0, [{ chrome: 40, rows: rows(4) }])).toEqual([2])
  })

  test('measures rows of different heights, including the gap above each', () => {
    const asks = [64, 72 + 8, 64 + 8]
    expect(allocateHomeRows(40 + 64 + 80, 0, [{ chrome: 40, rows: asks }])).toEqual([2])
    expect(allocateHomeRows(40 + 64 + 79, 0, [{ chrome: 40, rows: asks }])).toEqual([1])
  })

  test('a smaller row later in the column still fills space a taller one cannot', () => {
    expect(
      allocateHomeRows(40 + 100 + 40 + 40 + 40, 0, [
        { chrome: 40, rows: [100, 100] },
        { chrome: 40, rows: [40, 40] },
      ])
    ).toEqual([1, 2])
  })

  test('empty widgets keep their chrome and get no rows', () => {
    expect(
      allocateHomeRows(300, 16, [
        { chrome: 60, rows: [] },
        { chrome: 40, rows: rows(3) },
      ])
    ).toEqual([0, 3])
  })
})
