/*
 * The console tool shows a lane's newest diagnostics. The host pages its ring oldest first, so
 * the pane follows the cursor to the end (a bounded number of pages) and keeps the latest rows.
 *
 * The host's cursor is a position in its ring, not a row id, and the ring drops its oldest rows as
 * it fills. So a position names a different row once rows were dropped. The pane keeps how many
 * ring rows it has taken and reads on from the newest one it holds: that row comes back first, and
 * when it does not, the ring moved (or the lane was replaced) and the pane reads the ring from its
 * start. Row ids (`diag-N`) are monotonic per ring, so the newest id identifies the row.
 *
 * A host that builds a lane's ring again (same lane and generation) starts its ids and positions
 * over, so the newest row's id can come back at the same position from a different ring. Each page
 * names its ring (`epoch`, adea#366): a page from another ring sends the pane back to the start.
 */

/** Rows per page asked of the host (its maximum). */
export const DIAGNOSTICS_PAGE_LIMIT = 500
/** How often the open console tool reads again. */
export const DIAGNOSTICS_POLL_MS = 1500
/** Rows the console tool keeps on screen. */
export const DIAGNOSTICS_SHOWN = 200
/** The host ring holds 2000 rows: four full pages, plus one for rows that arrive meanwhile. */
const MAX_PAGES = 5

export type DiagnosticsTailPage<Item> = Readonly<{
  items: readonly Item[]
  nextCursor?: string
  /** The ring the page came from; hosts from before adea#366 send none. */
  epoch?: string
}>

export type DiagnosticsTailRead<Item> = (
  cursor: string | undefined
) => Promise<DiagnosticsTailPage<Item> | undefined>

/** What the pane holds of a lane's ring: its newest rows, and how many ring rows it has taken. */
export type DiagnosticsTail<Item> = Readonly<{
  /** The newest `DIAGNOSTICS_SHOWN` rows, oldest first; the last one is the newest row taken. */
  items: readonly Item[]
  /** Ring rows taken since the ring's start, dropped rows included. */
  taken: number
  /** The ring those rows came from. */
  epoch?: string
}>

/** Reads the ring from its start: the first read of a lane, and any read after the ring moved. */
async function readRingFromStart<Item>(
  read: DiagnosticsTailRead<Item>,
  retried = false
): Promise<DiagnosticsTail<Item>> {
  const items: Item[] = []
  let taken = 0
  let cursor: string | undefined
  let epoch: string | undefined
  for (let index = 0; index < MAX_PAGES; index += 1) {
    const page = await read(cursor)
    if (!page) break
    if (index === 0) epoch = page.epoch
    // The ring was built again between pages: what was read belongs to the old one.
    else if (page.epoch !== epoch)
      return retried ? { items, taken, epoch } : readRingFromStart(read, true)
    items.push(...page.items)
    taken += page.items.length
    if (items.length > DIAGNOSTICS_SHOWN) items.splice(0, items.length - DIAGNOSTICS_SHOWN)
    if (!page.nextCursor || page.nextCursor === cursor) break
    cursor = page.nextCursor
  }
  return { items, taken, epoch }
}

/**
 * The tail after the host has added rows: reads only the rows past `previous`, and falls back to the
 * ring's start when there is no `previous` or the rows it holds are no longer where it expects them.
 * A refused read keeps what the pane holds.
 */
export async function advanceDiagnosticsTail<Item extends { id: string }>(
  previous: DiagnosticsTail<Item> | undefined,
  read: DiagnosticsTailRead<Item>
): Promise<DiagnosticsTail<Item>> {
  let newest = previous?.items.at(-1)
  if (previous === undefined || newest === undefined) return readRingFromStart(read)
  // Copied only once rows actually arrived: an idle poll keeps the previous tail and its rows
  // intact, so its readers keep the same list and reproject nothing.
  let copied: Item[] | undefined
  let taken = previous.taken
  for (let index = 0; index < MAX_PAGES; index += 1) {
    // Starts at the newest row taken, which must come back first: any other row means the ring moved.
    const page = await read(String(taken - 1))
    if (!page) break
    if (page.epoch !== previous.epoch || page.items[0]?.id !== newest.id)
      return readRingFromStart(read)
    if (page.items.length <= 1) break
    const fresh = page.items.slice(1)
    copied ??= [...previous.items]
    copied.push(...fresh)
    taken += fresh.length
    newest = fresh[fresh.length - 1]!
    if (copied.length > DIAGNOSTICS_SHOWN) copied.splice(0, copied.length - DIAGNOSTICS_SHOWN)
    if (!page.nextCursor) break
  }
  return copied === undefined ? previous : { items: copied, taken, epoch: previous.epoch }
}
