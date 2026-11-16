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
 */
export function createProjectionLoad<P>(input: {
  read: (scope: Scope) => Promise<P>
  apply: (projection: P | undefined) => void
}): (scope: Scope) => Promise<void> {
  const latest = createLatest()
  let shownScope: string | undefined
  return async (scope) => {
    const current = latest.begin()
    const key = scopeKey(scope)
    try {
      const next = await input.read(scope)
      if (!current()) return
      shownScope = key
      input.apply(next)
    } catch {
      if (!current() || shownScope === key) return
      shownScope = undefined
      input.apply(undefined)
    }
  }
}
