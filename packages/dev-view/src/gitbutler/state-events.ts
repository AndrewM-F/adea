// Every GitButler state a client reads, heard by every surface that shows it. Settings › Source
// control and the Dev sidebar each read GitButler on their own; when a person flips the Worktrees
// switch, the state Settings reads afterwards reaches the sidebar at once instead of at its next
// poll. Its own module so the eager sidebar can listen without loading the client.
import type { GitButlerState } from '@adea-ai/types/dev-runtime'

type Listener = (state: GitButlerState) => void

const listeners = new Set<Listener>()

/** Hears each state any GitButler client reads from now on. Returns the unsubscribe. */
export function onGitButlerState(listener: Listener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** Tells every listener about a state a client just read. */
export function announceGitButlerState(state: GitButlerState): void {
  for (const listener of listeners) listener(state)
}
