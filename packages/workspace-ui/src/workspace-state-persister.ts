/** The subset of workspace state that is persisted between sessions. */
export type PersistedWorkspaceState = Readonly<Record<string, unknown>>

export type WorkspaceStatePersister<State extends PersistedWorkspaceState> = {
  /** Coalesces bursts of store changes into one trailing write. */
  save: (state: State) => void
  /** Writes any pending state immediately (tab hide, page hide, unmount). */
  flush: () => boolean
}

/**
 * Trailing-edge debounced writer for persisted workspace state. Store changes
 * arrive per keystroke while drafting; writing synchronously on every change
 * puts a JSON serialization plus a synchronous storage write on the main
 * thread each time. The persister keeps only the latest state and writes it
 * once the burst settles, and `flush` covers the moments the process may go
 * away before the timer fires (tab hidden, page hidden, unmount).
 */
export function createWorkspaceStatePersister<State extends PersistedWorkspaceState>(
  write: (state: State) => void | boolean,
  delayMs = 300
): WorkspaceStatePersister<State> {
  let pendingState: State | null = null
  let timer: ReturnType<typeof setTimeout> | null = null

  const flush = () => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    if (pendingState === null) return true
    const state = pendingState
    // Keep the latest snapshot queued when storage reports a failed write so
    // pagehide, owner cleanup, or a later save can retry it.
    if (write(state) === false) return false
    if (pendingState === state) pendingState = null
    return pendingState === null
  }

  return {
    save: (state) => {
      pendingState = state
      if (timer !== null) clearTimeout(timer)
      timer = setTimeout(flush, delayMs)
    },
    flush,
  }
}
