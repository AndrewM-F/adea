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
import { readLiveWorktrees } from '../worktree-list'

export type WorktreeContext = Readonly<{
  worktreeId: string
  generation: number
  rootIdentity: { device?: string; inode?: string; mtimeNs: string; size: string }
  branchLabel?: string
  repoId?: string
  /** The worktree's folder on the host, for display (the Files section bar names it). */
  canonicalRoot?: string
}>

type WorktreeListItem = {
  id: string
  generation: number
  lifecycle: string
  archived: boolean
  rootIdentity: WorktreeContext['rootIdentity']
  headRef?: string
  repoId?: string
  canonicalRoot?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The reply fields this module reads, checked rather than cast: a malformed
 *  item is skipped instead of crashing a pane on an undefined property. */
function worktreeListItem(value: unknown): WorktreeListItem | undefined {
  if (!isRecord(value)) return undefined
  const { id, generation, lifecycle, archived, rootIdentity, headRef, repoId, canonicalRoot } =
    value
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
    ...(typeof canonicalRoot === 'string' ? { canonicalRoot } : {}),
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
  // Shared with the sidebar and the other pane when they read at the same time.
  const items = await readLiveWorktrees(runtime, scope)
  if (!items) return undefined
  let chosen: WorktreeListItem | undefined
  for (const raw of items) {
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
  if (!chosen) return undefined
  return {
    worktreeId: chosen.id,
    generation: chosen.generation,
    rootIdentity: chosen.rootIdentity,
    ...(chosen.headRef !== undefined ? { branchLabel: chosen.headRef } : {}),
    ...(chosen.repoId !== undefined ? { repoId: chosen.repoId } : {}),
    ...(chosen.canonicalRoot !== undefined ? { canonicalRoot: chosen.canonicalRoot } : {}),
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

/** What a refused file operation says to the person: a sentence, never the reply's error code. */
export function fileErrorText(reply: unknown): string {
  const { code, message } =
    (reply as { error?: { code?: string; message?: string } } | undefined)?.error ?? {}
  if (code === 'not_found' && message?.endsWith('does not exist inside the worktree'))
    return message.startsWith('parent directory')
      ? 'The folder this file was in is gone. It was moved or deleted.'
      : 'It is no longer there. It was moved or deleted.'
  if (code === 'symlink_rejected') {
    const inside = message?.match(/through symlink (.+)$/)?.[1]
    return inside
      ? `It holds a link, ${inside}. Links cannot be opened, copied or renamed here.`
      : 'This is a link. Links cannot be opened, copied or renamed here.'
  }
  if (code === 'unauthorized_root' && message?.endsWith('is not a real directory'))
    return 'The folder of these files is gone. It was moved or deleted.'
  if (code === 'file_changed') return 'It changed on disk, so nothing was done.'
  if (!message) return 'Something went wrong. Try again.'
  return message.charAt(0).toUpperCase() + message.slice(1)
}
