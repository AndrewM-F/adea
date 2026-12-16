// Dec 16: a new terminal now and then filled only part of its pane. The fit counted the columns
// with one cell size, xterm measured another afterwards, and the pane's size never changed, so
// nothing refit the grid. The watch refits once the cell differs from the one the fit used.
import { expect, test } from 'bun:test'

import { createCellFitWatch, readCellSize, type CellSize } from '../src/terminal/cell-fit'

function fakeTerminal(cell: { width: number; height: number }, cols = 100, rows = 20) {
  const screen = {
    style: { width: `${cell.width * cols}px`, height: `${cell.height * rows}px` },
  } as HTMLElement
  return { cols, rows, element: { querySelector: () => screen } as never }
}

test('reads the cell size the fit addon counts with', () => {
  expect(readCellSize(fakeTerminal({ width: 7.2, height: 17 }))).toEqual({
    width: 7.2,
    height: 17,
  })
  // Not measured yet (a hidden surface), or no renderer: nothing to compare with.
  expect(readCellSize(fakeTerminal({ width: 0, height: 0 }))).toBeUndefined()
  expect(readCellSize({ cols: 80, rows: 24 })).toBeUndefined()
})

test('a cell measured again after the fit refits the grid once', () => {
  let cell: CellSize | undefined = { width: 9, height: 18 }
  let refits = 0
  const watch = createCellFitWatch({ read: () => cell, refit: () => refits++ })

  // Draws before any fit change nothing.
  watch.check()
  expect(refits).toBe(0)

  watch.fitting()
  watch.check()
  expect(refits).toBe(0)

  // The face the canvas lacked arrives: the same font string now measures narrower.
  cell = { width: 7.2, height: 17 }
  watch.check()
  expect(refits).toBe(1)
  // Later draws before the refit runs do not ask again.
  watch.check()
  expect(refits).toBe(1)

  // A grid rounded to whole pixels reads back a hair off: no refit.
  cell = { width: 7.203, height: 17 }
  watch.check()
  expect(refits).toBe(1)

  // The refit counts with the new cell; draws after it are quiet.
  watch.fitting()
  watch.check()
  expect(refits).toBe(1)
})

test('a cell that reads as unmeasured never asks for a refit', () => {
  let cell: CellSize | undefined = { width: 7.2, height: 17 }
  let refits = 0
  const watch = createCellFitWatch({ read: () => cell, refit: () => refits++ })
  watch.fitting()
  cell = undefined
  watch.check()
  expect(refits).toBe(0)
})
