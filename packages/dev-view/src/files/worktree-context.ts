/*
 * Shared worktree-context resolution for the Files/Source Control/editor
 * surfaces (#399). The registry (#398) owns project selection; until its
 * selection lands here, the surfaces resolve the live worktree through the
 * `dev.worktree.list` read model and refuse (typed state, no fabrication)
 * when no ready worktree exists.
 */
import type { Scope } from '@adea-ai/types/dev-runtime'

import { buildDevCommand } from '../browser/command'
import type { DevRuntimeService } from '../platform'

export type WorktreeContext = Readonly<{
  worktreeId: string
  generation: number
  rootIdentity: { device?: string; inode?: string; mtimeNs: string; size: string }
  branchLabel?: string
  repoId?: string
}>

type WorktreeListItem = {
  id: string
  generation: number
  lifecycle: string
  archived: boolean
  rootIdentity: WorktreeContext['rootIdentity']
  headRef?: string
  repoId?: string
}

/** Bounded paging: a scope never has more live worktrees than this walks. */
const WORKTREE_PAGE_LIMIT = 500
const WORKTREE_MAX_PAGES = 4

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The reply fields this module reads, checked rather than cast: a malformed
 *  item is skipped instead of crashing a pane on an undefined property. */
function worktreeListItem(value: unknown): WorktreeListItem | undefined {
  if (!isRecord(value)) return undefined
  const { id, generation, lifecycle, archived, rootIdentity, headRef, repoId } = value
  if (typeof id !== 'string' || typeof lifecycle !== 'string') return undefined
  if (!Number.isSafeInteger(generation)) return undefined
  if (
    !isRecord(rootIdentity) ||
    typeof rootIdentity.mtimeNs !== 'string' ||
    typeof rootIdentity.size !== 'string'
  ) {
    return undefined
  }
  return {
    id,
    generation: generation as number,
    lifecycle,
    archived: archived === true,
    rootIdentity: rootIdentity as WorktreeContext['rootIdentity'],
    ...(typeof headRef === 'string' ? { headRef } : {}),
    ...(typeof repoId === 'string' ? { repoId } : {}),
  }
}

const usable = (item: WorktreeListItem): boolean => item.lifecycle === 'ready' && !item.archived

/**
 * Resolve the worktree a pane should act on.
 *
 * `preferredWorktreeId` is the selected session's own worktree. When it is
 * given it is the ONLY acceptable answer: the pane resolves to that worktree
 * once it is ready, and to `undefined` (the pane's not-ready state) until then.
 * It never falls back to another ready worktree, because every later stage,
 * commit, create or delete would then land on a worktree the person did not
 * select. Only a pane with no selected worktree takes the first ready one.
 *
 * The list is paged (bounded) so a worktree past the first page is still found.
 */
export async function resolveWorktreeContext(
  runtime: DevRuntimeService,
  scope: Scope,
  preferredWorktreeId?: string
): Promise<WorktreeContext | undefined> {
  let chosen: WorktreeListItem | undefined
  let cursor: string | undefined
  const seen = new Set<string>()
  for (let page = 0; page < WORKTREE_MAX_PAGES && !chosen; page += 1) {
    const reply = await runtime.execute(
      buildDevCommand({
        operation: 'dev.worktree.list',
        scope,
        body: {
          archived: false,
          limit: WORKTREE_PAGE_LIMIT,
          ...(cursor === undefined ? {} : { cursor }),
        },
      })
    )
    if (!reply.ok || !isRecord(reply.value) || !Array.isArray(reply.value.items)) return undefined
    for (const raw of reply.value.items) {
      const item = worktreeListItem(raw)
      if (!item) continue
      if (preferredWorktreeId !== undefined) {
        if (item.id !== preferredWorktreeId) continue
        // Found but not ready (preparing, archived): not-ready, never another worktree.
        if (!usable(item)) return undefined
        chosen = item
        break
      }
      if (usable(item)) {
        chosen = item
        break
      }
    }
    const next = reply.value.nextCursor
    if (typeof next !== 'string' || seen.has(next)) break
    seen.add(next)
    cursor = next
  }
  if (!chosen) return undefined
  return {
    worktreeId: chosen.id,
    generation: chosen.generation,
    rootIdentity: chosen.rootIdentity,
    ...(chosen.headRef !== undefined ? { branchLabel: chosen.headRef } : {}),
    ...(chosen.repoId !== undefined ? { repoId: chosen.repoId } : {}),
  }
}

/** One-shot authenticated execute helper shared by the files/git panes. */
export async function executeOperation<T>(
  runtime: DevRuntimeService,
  scope: Scope,
  operation: Parameters<typeof buildDevCommand>[0]['operation'],
  body: Record<string, unknown>,
  resource?: { kind: string; id: string; generation: number }
): Promise<T> {
  const reply = await runtime.execute(
    buildDevCommand({ operation, scope, body, ...(resource ? { resource } : {}) })
  )
  if (!reply.ok) throw reply
  return reply.value as T
}
