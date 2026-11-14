/**
 * Home's row allocator. Each column of widgets fills the height it is given;
 * each widget shows as many whole rows as fit, and is shorter than its share
 * only when it runs out of items.
 */

export type HomeAllocWidget = Readonly<{
  /** Header, padding and anything that is not a row (with no rows: the empty state too). */
  chrome: number
  /** Each row's height; every row after the first includes the gap above it. */
  rows: readonly number[]
}>

/**
 * Water-fills one column: every widget first gets its chrome and one row (or
 * its empty state), then one more row at a time goes to each widget in column
 * order, round-robin, while that widget has rows left and the row still fits.
 * A widget whose next row does not fit stops growing; space nobody can use
 * stays below the cards.
 */
export function allocateHomeRows(
  available: number,
  cardGap: number,
  widgets: readonly HomeAllocWidget[]
): number[] {
  const counts = widgets.map((widget) => Math.min(1, widget.rows.length))
  let used =
    widgets.reduce((sum, widget) => sum + widget.chrome + (widget.rows[0] ?? 0), 0) +
    cardGap * Math.max(0, widgets.length - 1)
  const open = widgets.map((widget, index) => counts[index]! < widget.rows.length)
  let growing = true
  while (growing) {
    growing = false
    widgets.forEach((widget, index) => {
      if (!open[index]) return
      const next = widget.rows[counts[index]!]!
      if (used + next > available) {
        open[index] = false
        return
      }
      used += next
      counts[index]! += 1
      growing = true
      if (counts[index]! >= widget.rows.length) open[index] = false
    })
  }
  return counts
}
