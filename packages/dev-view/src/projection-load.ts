import type { Scope } from '@adea-ai/types/dev-runtime'

import { createLatest } from './polling'

function scopeKey(scope: Scope): string {
  return `${scope.accountId}/${scope.workspaceId}/${scope.runtimeNodeId}`
}

/**
 * Loads the Dev projection for a scope, latest load wins.
 *
 * Loads overlap (the sidebar and a session start each ask after a change), and
 * a slow earlier load used to land last and put a stale list over a newer one.
 * A failed load keeps the last projection read for the same scope: clearing it
 * on one transient failure emptied the sidebar and sent the selection to a
 * misleading "That session link is no longer available". A failure for a
 * different scope than the one shown still clears it.
 *
 * A load that a newer one superseded resolves only once that newer load has
 * settled. Its caller awaits it to read what it just changed (a new session, a
 * new binding); resolving at once left the older projection on screen, so a
 * session selected right after "its" reload was missing and recovered as
 * "That session link is no longer available".
 */
export function createProjectionLoad<P>(input: {
  read: (scope: Scope) => Promise<P>
  apply: (projection: P | undefined) => void
}): (scope: Scope) => Promise<void> {
  const latest = createLatest()
  let shownScope: string | undefined
  let newest: Promise<void> | undefined
  return async (scope) => {
    const current = latest.begin()
    const key = scopeKey(scope)
    const run = (async () => {
      try {
        const next = await input.read(scope)
        if (!current()) return
        shownScope = key
        input.apply(next)
      } catch (error) {
        // Said on every build: a failing read otherwise leaves the last projection (or none) on
        // screen with nothing to show why a listed project has no folder.
        const detail = error instanceof Error ? error.message : String(error)
        if (shownScope === key) {
          console.warn('[dev-projection] read failed, keeping the last one:', detail)
        } else {
          console.warn('[dev-projection] read failed:', detail)
        }
        if (!current() || shownScope === key) return
        shownScope = undefined
        input.apply(undefined)
      }
    })()
    newest = run
    await run
    // Superseded: wait for the newest load, and for any load that supersedes it in turn.
    let waited: Promise<void> = run
    for (;;) {
      const latestRun = newest
      if (current() || latestRun === undefined || latestRun === waited) break
      await latestRun
      waited = latestRun
    }
  }
}
