/*
 * The console tool shows a lane's newest diagnostics. The host pages its ring oldest first, so
 * the pane follows the cursor to the end (a bounded number of pages) and keeps the latest rows.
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
}>

export async function readDiagnosticsTail<Item>(
  read: (cursor: string | undefined) => Promise<DiagnosticsTailPage<Item> | undefined>
): Promise<readonly Item[]> {
  const items: Item[] = []
  let cursor: string | undefined
  for (let index = 0; index < MAX_PAGES; index += 1) {
    const page = await read(cursor)
    if (!page) break
    items.push(...page.items)
    if (items.length > DIAGNOSTICS_SHOWN) items.splice(0, items.length - DIAGNOSTICS_SHOWN)
    if (!page.nextCursor || page.nextCursor === cursor) break
    cursor = page.nextCursor
  }
  return items
}
