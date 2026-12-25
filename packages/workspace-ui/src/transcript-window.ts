import { createMemo, createSignal, type Accessor } from 'solid-js'

/**
 * The rows of a loaded transcript that are mounted.
 *
 * A conversation keeps every loaded message in memory, but mounting them all
 * is what makes opening or returning to a long conversation slow: each row is a
 * component tree, and a few hundred of them is hundreds of milliseconds of
 * synchronous work before the newest message paints. The window mounts the
 * newest rows only, and the older loaded rows are revealed a chunk at a time
 * the same way older history is: when the reader reaches the top, through the
 * scroller's "Load earlier" control, or when something needs a row (a search
 * hit, a restored reading position).
 *
 * The window is pinned by the id of its oldest shown row, so messages that
 * arrive at the bottom never push mounted rows out, and a page of older history
 * that lands above it stays unmounted until it is revealed. When the pinned row
 * leaves the list (the history was replaced), the window starts again at the
 * newest rows.
 *
 * A reader following the newest message is the exception: there the window
 * slides with the conversation (`follow`), so a session that stays in one busy
 * conversation keeps a bounded number of rows mounted instead of every message
 * that arrived since it opened.
 */
export type TranscriptWindow<T> = Readonly<{
  /** The mounted rows, oldest first: a suffix of the list, less what `fill` has still to mount. */
  shown: Accessor<readonly T[]>
  /** Loaded rows above the window that are not mounted. */
  hidden: Accessor<number>
  /** Mounts up to `count` more rows above the window; false when none were hidden. */
  reveal: (count?: number) => boolean
  /** Mounts every row from `id` down, when it is a hidden loaded row. */
  revealTo: (id: string) => void
  /**
   * Starts again at the newest `count` rows (a conversation switch). With `first`, only the oldest
   * `first` of them mount now, for a reader parked among those: mounting everything below them
   * first is what made returning to a place far up a long conversation slow.
   */
  restart: (count?: number, first?: number) => void
  /** How many rows of the window, below the mounted ones, wait for `fill`. */
  filling: Accessor<number>
  /** Mounts the next `count` of the rows that wait below. */
  fill: (count?: number) => void
  /**
   * Unmounts the oldest shown rows down to the newest `count`, once more than a
   * chunk beyond it is mounted, for a reader following the newest message. The
   * slack means rows are dropped a chunk at a time, not on every arrival.
   */
  follow: (count?: number) => void
}>

export function createTranscriptWindow<T>(
  list: Accessor<readonly T[]>,
  id: (row: T) => string,
  options: Readonly<{ initial: number; chunk: number }>
): TranscriptWindow<T> {
  // `undefined` asks for the newest `initialCount` rows; the memo pins the row
  // it chose, so later recomputations keep the same oldest row.
  const [requested, setRequested] = createSignal<string | undefined>(undefined, { equals: false })
  let initialCount = options.initial
  let pinned: string | undefined
  const [below, setBelow] = createSignal(0)
  const start = createMemo(() => {
    const rows = list()
    for (const first of [requested(), pinned]) {
      if (first === undefined) continue
      const index = rows.findIndex((row) => id(row) === first)
      if (index >= 0) {
        pinned = first
        return index
      }
    }
    const index = Math.max(0, rows.length - initialCount)
    pinned = rows.length ? id(rows[index]!) : undefined
    return index
  })
  const shown = createMemo(() => {
    const index = start()
    const rows = list()
    const end = Math.max(index + 1, rows.length - below())
    return index === 0 && end >= rows.length ? rows : rows.slice(index, end)
  })
  const pinTo = (index: number) => {
    const row = list()[index]
    if (row !== undefined) setRequested(id(row))
  }
  return {
    shown,
    hidden: start,
    reveal(count = options.chunk) {
      const index = start()
      if (index === 0) return false
      pinTo(Math.max(0, index - count))
      return true
    },
    revealTo(target) {
      const index = list().findIndex((row) => id(row) === target)
      if (index >= 0) setBelow(0)
      if (index >= 0 && index < start()) pinTo(index)
    },
    restart(count = options.initial, first = count) {
      initialCount = Math.max(1, count)
      setBelow(Math.max(0, initialCount - Math.max(1, first)))
      pinned = undefined
      setRequested(undefined)
    },
    filling: below,
    fill(count = options.chunk) {
      setBelow((waiting) => Math.max(0, waiting - count))
    },
    follow(count = options.initial) {
      setBelow(0)
      const rows = list()
      const keep = Math.max(1, count)
      if (rows.length - start() > keep + options.chunk) pinTo(rows.length - keep)
    },
  }
}
