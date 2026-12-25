/*
 * The mounted part of the changed-files list. Every row carries a context menu, a file icon and a
 * stage box, so a worktree with hundreds of changes took hundreds of milliseconds to show. Rows
 * are one line and equally tall, so a measured row height is enough geometry; `VirtualWindow`
 * keeps the space of the unmounted rows, and the pane scrolls as if they were all there.
 */
import { createMemo, createSignal, onCleanup, type Accessor } from 'solid-js'

/** Lists up to this long mount whole: windowing them saves nothing worth the scroll work. */
export const WHOLE_LIST_ROWS = 80
/** Rows kept mounted on each side of the viewport, for arrow keys and fast scrolls. */
const OVERSCAN_ROWS = 20
/** The range moves in steps, so most scroll frames change no rows. */
const STEP_ROWS = 10
/** A row at the default text size (`.dev-sc__row`), until the first one is measured. */
const DEFAULT_ROW_HEIGHT = 28

export type ChangeWindow = Readonly<{ start: number; end: number }>

export function changeWindow(
  input: Readonly<{
    count: number
    /** Pixels of the list above the viewport's top; negative while the list starts below it. */
    scrolled: number
    viewport: number
    rowHeight: number
    /** The row that holds focus, or -1. It must stay mounted, or a scroll would drop the focus. */
    pin: number
  }>
): ChangeWindow {
  const { count, rowHeight, pin } = input
  if (count <= WHOLE_LIST_ROWS) return { start: 0, end: count }
  if (input.viewport <= 0) return { start: 0, end: WHOLE_LIST_ROWS }
  const first = Math.max(0, Math.min(count - 1, Math.floor(input.scrolled / rowHeight)))
  const last = Math.max(0, Math.ceil((input.scrolled + input.viewport) / rowHeight))
  let start = Math.floor(Math.max(0, first - OVERSCAN_ROWS) / STEP_ROWS) * STEP_ROWS
  let end = Math.min(count, Math.ceil((last + OVERSCAN_ROWS) / STEP_ROWS) * STEP_ROWS)
  if (pin >= 0 && pin < count) {
    start = Math.min(start, Math.max(0, pin - 1))
    end = Math.max(end, Math.min(count, pin + 2))
  }
  return { start, end }
}

/** Follows `list` inside `scroller` and says which of its `count` rows to mount. */
export function createChangeWindow(
  input: Readonly<{
    count: Accessor<number>
    /** The row that holds focus, or -1. */
    pin: Accessor<number>
    /** Selects the ancestor that scrolls. */
    scroller: string
  }>
): Readonly<{
  range: Accessor<ChangeWindow>
  /** The height of the whole list, and where its mounted rows start. */
  totalSize: Accessor<number>
  offset: Accessor<number>
  /** `list` holds the mounted rows, inside a `VirtualWindow`. */
  attach(list: HTMLElement): void
}> {
  const [view, setView] = createSignal({ scrolled: 0, viewport: 0, rowHeight: DEFAULT_ROW_HEIGHT })
  const range = createMemo(
    () => changeWindow({ ...view(), count: input.count(), pin: input.pin() }),
    {
      equals: (a, b) => a.start === b.start && a.end === b.end,
    }
  )

  let detach: (() => void) | undefined
  function attach(list: HTMLElement): void {
    detach?.()
    if (typeof ResizeObserver === 'undefined' || typeof requestAnimationFrame === 'undefined')
      return
    let frame: number | undefined
    let scroller: HTMLElement | null = null
    const measure = () => {
      frame = undefined
      if (!list.isConnected) return
      if (!scroller) {
        scroller = list.closest<HTMLElement>(input.scroller)
        if (!scroller) return
        scroller.addEventListener('scroll', schedule, { passive: true })
        observer.observe(scroller)
      }
      const rowHeight = list.firstElementChild?.getBoundingClientRect().height ?? 0
      const space = list.closest('[data-slot="virtual-window-space"]')
      if (!space || rowHeight <= 0) return
      const next = {
        scrolled: scroller.getBoundingClientRect().top - space.getBoundingClientRect().top,
        viewport: scroller.clientHeight,
        rowHeight,
      }
      setView((current) =>
        current.scrolled === next.scrolled &&
        current.viewport === next.viewport &&
        current.rowHeight === next.rowHeight
          ? current
          : next
      )
    }
    const schedule = () => {
      frame ??= requestAnimationFrame(measure)
    }
    // The list resizes when its rows change count or height, as after a text zoom.
    const observer = new ResizeObserver(schedule)
    observer.observe(list)
    schedule()
    detach = () => {
      if (frame !== undefined) cancelAnimationFrame(frame)
      observer.disconnect()
      scroller?.removeEventListener('scroll', schedule)
      detach = undefined
    }
  }
  onCleanup(() => detach?.())

  return {
    range,
    totalSize: () => input.count() * view().rowHeight,
    offset: () => range().start * view().rowHeight,
    attach,
  }
}
