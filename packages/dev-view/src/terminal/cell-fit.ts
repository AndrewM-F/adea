// The fit counts whole cells of the size xterm measured at that moment. xterm can measure its cell
// again later with no change to the pane's size: a resize re-measures after the fit has already
// counted the columns, as does a device pixel ratio change or the WebGL renderer taking over, and
// a typeface the canvas drew with its fallback until the face reached it measures differently the
// next time. The grid then keeps the column count of the old cell at the new cell's width: a
// terminal that opened narrower than its pane, with nothing left to refit it, since the pane's
// size never changed (Andrew, Dec 16). The watch refits once the cell differs from the one the last
// fit counted with.

export type CellSize = Readonly<{ width: number; height: number }>

type GridTerminal = Readonly<{
  cols: number
  rows: number
  element?: Pick<HTMLElement, 'querySelector'> | undefined
}>

/**
 * The cell size xterm lays the grid out with. Both renderers size the screen element to the grid
 * (columns times the cell width) whenever they measure the cell, and set it inline, so reading it
 * costs no layout.
 */
export function readCellSize(terminal: GridTerminal): CellSize | undefined {
  const screen = terminal.element?.querySelector<HTMLElement>('.xterm-screen')
  const width = Number.parseFloat(screen?.style.width ?? '')
  const height = Number.parseFloat(screen?.style.height ?? '')
  if (!(width > 0) || !(height > 0) || terminal.cols <= 0 || terminal.rows <= 0) return undefined
  return { width: width / terminal.cols, height: height / terminal.rows }
}

/**
 * The screen's size is the grid's rounded to whole pixels, so the cell read back from it moves by a
 * fraction of a pixel over the column count from one grid size to the next. A cell measured again
 * moves by far more.
 */
const CELL_TOLERANCE_PX = 0.05

function near(a: number, b: number): boolean {
  return Math.abs(a - b) <= CELL_TOLERANCE_PX
}

export type CellFitWatch = Readonly<{
  /** Call just before a fit counts the columns: the cell it counts with. */
  fitting(): void
  /** Call after xterm draws: refits when the cell no longer matches the last fit's. */
  check(): void
}>

export function createCellFitWatch(options: {
  read: () => CellSize | undefined
  refit: () => void
}): CellFitWatch {
  let fitted: CellSize | undefined
  return {
    fitting() {
      fitted = options.read()
    },
    check() {
      if (!fitted) return
      const now = options.read()
      if (!now || (near(now.width, fitted.width) && near(now.height, fitted.height))) return
      // Taken as handled now: the refit records the new cell, and one change asks for one refit.
      fitted = now
      options.refit()
    },
  }
}
