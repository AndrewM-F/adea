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
  options: Readonly<{ initial: number; chunk: number; uniqueIds?: boolean }>
): TranscriptWindow<T> {
  // `undefined` asks for the newest `initialCount` rows; the memo pins the row
  // it chose, so later recomputations keep the same oldest row.
  const [requested, setRequested] = createSignal<string | undefined>(undefined, { equals: false })
  let initialCount = options.initial
  let pinned: string | undefined
  let pinnedIndex = -1
  let requestedIndex = -1
  const [below, setBelow] = createSignal(0)
  const uniqueIds = options.uniqueIds === true
  // Look near the last resolved position first only when ids are unique: duplicates must keep
  // findIndex's first-occurrence result.
  const locate = (rows: readonly T[], target: string, hint: number): number => {
    if (!uniqueIds) return rows.findIndex((row) => id(row) === target)
    if (rows.length === 0) return -1
    const from = hint >= 0 && hint < rows.length ? hint : Math.max(0, rows.length - initialCount)
    const row = rows[from]
    if (row !== undefined && id(row) === target) return from
    for (let distance = 1; ; distance += 1) {
      const before = from - distance
      const after = from + distance
      if (before >= 0 && id(rows[before]!) === target) return before
      if (after < rows.length && id(rows[after]!) === target) return after
      if (before < 0 && after >= rows.length) return -1
    }
  }
  const start = createMemo(() => {
    const rows = list()
    const wanted = requested()
    if (wanted !== undefined) {
      const index = locate(rows, wanted, requestedIndex)
      if (index >= 0) {
        requestedIndex = index
        pinned = wanted
        pinnedIndex = index
        return index
      }
      requestedIndex = -1
    }
    if (pinned !== undefined && pinned !== wanted) {
      const index = locate(rows, pinned, pinnedIndex)
      if (index >= 0) {
        pinnedIndex = index
        return index
      }
    }
    const index = Math.max(0, rows.length - initialCount)
    pinned = rows.length ? id(rows[index]!) : undefined
    pinnedIndex = pinned === undefined ? -1 : index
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
    if (row !== undefined) {
      requestedIndex = index
      setRequested(id(row))
    }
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
      const index = locate(list(), target, -1)
      if (index >= 0) setBelow(0)
      if (index >= 0 && index < start()) pinTo(index)
    },
    restart(count = options.initial, first = count) {
      initialCount = Math.max(1, count)
      setBelow(Math.max(0, initialCount - Math.max(1, first)))
      pinned = undefined
      pinnedIndex = -1
      requestedIndex = -1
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
