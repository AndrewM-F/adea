/*
 * Back and forward for the browser pane. The runtime has no history operation, so the pane keeps
 * each lane's visited addresses itself: a page the lane reports is pushed, and Back or Forward
 * navigates to the neighbouring entry without pushing it again.
 *
 * `index` is always the last entry the lane was seen showing. A Back or Forward in flight is kept
 * apart in `pending`, and moves `index` only when the lane reports that address; a navigation that
 * fails or never starts drops `pending` and leaves the history exactly as it was, so it can be
 * retried.
 */

export type BrowserHistoryStep = Readonly<{ index: number; url: string }>

export type BrowserHistory = Readonly<{
  entries: readonly string[]
  index: number
  /** The entry a Back or Forward is on its way to. */
  pending?: BrowserHistoryStep
}>

export const EMPTY_BROWSER_HISTORY: BrowserHistory = Object.freeze({ entries: [], index: -1 })

/** Records the page the lane now shows. */
export function visitBrowserHistory(history: BrowserHistory, url: string): BrowserHistory {
  if (!url) return history
  const { pending } = history
  if (pending && pending.url === url && history.entries[pending.index] === url) {
    return { entries: history.entries, index: pending.index }
  }
  if (history.entries[history.index] === url) {
    // Still on the committed page: a step that has not arrived yet stays pending.
    return history
  }
  const entries = [...history.entries.slice(0, history.index + 1), url]
  return { entries, index: entries.length - 1 }
}

export function canGoBack(history: BrowserHistory): boolean {
  return history.index > 0
}

export function canGoForward(history: BrowserHistory): boolean {
  return history.index >= 0 && history.index < history.entries.length - 1
}

/**
 * Starts one step back or forward from the committed entry; `url` is where to navigate. The
 * returned history only records the step as pending: `index` moves when the lane arrives there.
 */
export function stepBrowserHistory(
  history: BrowserHistory,
  direction: -1 | 1
): Readonly<{ history: BrowserHistory; url: string }> | undefined {
  const index = history.index + direction
  const url = history.entries[index]
  if (index < 0 || url === undefined) return undefined
  return {
    history: { entries: history.entries, index: history.index, pending: { index, url } },
    url,
  }
}

/** Drops a step whose navigation failed or never started, leaving the committed entry as it was. */
export function cancelBrowserHistoryStep(
  history: BrowserHistory,
  step: BrowserHistoryStep
): BrowserHistory {
  const { pending } = history
  if (!pending || pending.index !== step.index || pending.url !== step.url) return history
  return { entries: history.entries, index: history.index }
}
