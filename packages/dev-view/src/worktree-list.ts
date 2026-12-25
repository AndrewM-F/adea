/*
 * The scope's live worktree list (`dev.worktree.list`, archived: false), read
 * once for everyone who asks at the same time. Opening Dev View used to list
 * the worktrees three times at once (the sidebar, then Files and Source
 * Control each resolving their worktree); concurrent readers of one runtime
 * and scope now share a single paged read. Nothing is cached past the read:
 * the next caller after it settles reads again, and one that follows a change
 * never joins a read begun before it, so a new or archived worktree is never
 * hidden behind a stale list.
 */
import type { Scope } from '@adea-ai/types/dev-runtime'
import { devOperationMetadataFor_dev_worktree_list } from '@adea-ai/types/dev-runtime-operation-metadata'

import { buildDevCommandFromMetadata } from './browser/command-core'
import type { DevRuntimeService } from './platform'

/** Bounded paging: a scope never has more live worktrees than this walks. */
const PAGE_LIMIT = 500
const MAX_PAGES = 4

type Execute = Pick<DevRuntimeService, 'execute'>

const inFlight = new WeakMap<Execute, Map<string, Promise<unknown[] | undefined>>>()

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function readPages(runtime: Execute, scope: Scope): Promise<unknown[] | undefined> {
  const items: unknown[] = []
  const seen = new Set<string>()
  let cursor: string | undefined
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const reply = await runtime.execute(
      buildDevCommandFromMetadata(devOperationMetadataFor_dev_worktree_list, {
        scope,
        body: { archived: false, limit: PAGE_LIMIT, ...(cursor === undefined ? {} : { cursor }) },
      })
    )
    const value = reply.ok ? reply.value : undefined
    if (!isRecord(value) || !Array.isArray(value.items)) return page === 0 ? undefined : items
    items.push(...value.items)
    const next = typeof value.nextCursor === 'string' ? value.nextCursor : undefined
    if (!next || seen.has(next)) break
    seen.add(next)
    cursor = next
  }
  return items
}

const scopeKey = (scope: Scope) => `${scope.accountId}/${scope.workspaceId}/${scope.runtimeNodeId}`

/** After a change: the next caller reads anew instead of joining a read from before it. */
export function retireLiveWorktreesRead(runtime: Execute, scope: Scope): void {
  inFlight.get(runtime)?.delete(scopeKey(scope))
}

/**
 * Every live worktree item in the scope, unvalidated (each caller checks the
 * fields it reads). `undefined` when the runtime refused or answered with
 * something that is not a list; a transport failure rejects.
 */
export function readLiveWorktrees(runtime: Execute, scope: Scope): Promise<unknown[] | undefined> {
  const key = scopeKey(scope)
  let byScope = inFlight.get(runtime)
  if (!byScope) {
    byScope = new Map()
    inFlight.set(runtime, byScope)
  }
  const shared = byScope.get(key)
  if (shared) return shared
  const read = readPages(runtime, scope).finally(() => {
    if (byScope.get(key) === read) byScope.delete(key)
  })
  byScope.set(key, read)
  return read
}
