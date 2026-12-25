import { describe, expect, test } from 'bun:test'

import { WHOLE_LIST_ROWS, changeWindow } from '../src/source-control/change-window'

const view = { rowHeight: 28, viewport: 560, pin: -1 }

describe('the mounted part of the changed-files list', () => {
  test('a short list mounts whole, wherever it is scrolled', () => {
    expect(changeWindow({ ...view, count: WHOLE_LIST_ROWS, scrolled: 900 })).toEqual({
      start: 0,
      end: WHOLE_LIST_ROWS,
    })
  })

  test('a long list starts bounded before it is measured', () => {
    expect(changeWindow({ ...view, count: 5_000, scrolled: 0, viewport: 0 })).toEqual({
      start: 0,
      end: WHOLE_LIST_ROWS,
    })
  })

  test('the range covers the viewport at every offset and stays small', () => {
    for (let scrolled = -400; scrolled < 5_000 * 28; scrolled += 777) {
      const { start, end } = changeWindow({ ...view, count: 5_000, scrolled })
      expect(start).toBeLessThanOrEqual(Math.max(0, Math.floor(scrolled / 28)))
      expect(end).toBeGreaterThanOrEqual(Math.min(5_000, Math.ceil((scrolled + 560) / 28)))
      expect(end - start).toBeLessThanOrEqual(90)
    }
  })

  test('scrolling past either end keeps a valid range', () => {
    const below = changeWindow({ ...view, count: 500, scrolled: 28 * 900 })
    expect(below.start).toBeLessThan(below.end)
    expect(below.end).toBe(500)
    expect(changeWindow({ ...view, count: 500, scrolled: -5_000 }).start).toBe(0)
  })

  test('the focused row and its neighbours stay mounted while the list scrolls away', () => {
    expect(changeWindow({ ...view, count: 500, scrolled: 28 * 300, pin: 4 }).start).toBe(3)
    expect(changeWindow({ ...view, count: 500, scrolled: 0, pin: 400 }).end).toBe(402)
    expect(changeWindow({ ...view, count: 500, scrolled: 0, pin: 499 }).end).toBe(500)
  })
})
