// Folder authority over a project's lifetime on the Local profile. A project's
// root bookmark (roots.ts) is what lets Adea act in its folder: removing the
// project revokes it, and every harness start re-proves it, so a folder whose
// access was removed or swapped on disk can never host a new session.
import type { DevError } from '../../../../../packages/types/src/dev-runtime'
import { DevAuthorityError, type DevScope } from './authority'
import type { RepoRegistryRecord } from './repos/registry-store'
import type { RootBookmarkAuthority } from './roots'

/** A bound project's folder references, as the project register sees them. */
export type ProjectRootRefs = Readonly<{
  projectId: string
  repoIds: readonly string[]
  rootBookmarkIds: readonly string[]
}>

/**
 * Revokes the root bookmarks a removed project leaves behind: the ones its own bindings name and
 * the ones its repository records name. A bookmark stays active while any remaining project still
 * uses it: through its own binding, through a shared repository id, or through a repository record
 * that names the bookmark and belongs to a remaining project. Returns the ids it revoked.
 */
export function revokeReleasedRoots(input: {
  roots: RootBookmarkAuthority
  scope: DevScope
  removed: ProjectRootRefs
  remaining: readonly ProjectRootRefs[]
  repoRecords: readonly RepoRegistryRecord[]
}): string[] {
  const removedRepoIds = new Set(input.removed.repoIds)
  const candidates = [
    ...input.removed.rootBookmarkIds,
    ...input.repoRecords.flatMap((repo) =>
      repo.rootBookmarkId !== undefined &&
      (removedRepoIds.has(repo.id) || repo.projectIds.includes(input.removed.projectId))
        ? [repo.rootBookmarkId]
        : []
    ),
  ]
  const remainingIds = new Set(input.remaining.map((project) => project.projectId))
  const remainingRepoIds = new Set(input.remaining.flatMap((project) => project.repoIds))
  const stillUsed = (bookmarkId: string): boolean =>
    input.remaining.some((project) => project.rootBookmarkIds.includes(bookmarkId)) ||
    input.repoRecords.some(
      (repo) =>
        repo.rootBookmarkId === bookmarkId &&
        (remainingRepoIds.has(repo.id) || repo.projectIds.some((id) => remainingIds.has(id)))
    )
  const revoked: string[] = []
  for (const bookmarkId of new Set(candidates)) {
    if (stillUsed(bookmarkId)) continue
    const current = input.roots
      .list({ scope: input.scope })
      .items.find((entry) => entry.id === bookmarkId)
    // An unknown bookmark grants nothing; a revoked one is already closed.
    if (!current || current.state === 'revoked') continue
    input.roots.revoke({
      scope: input.scope,
      bookmarkId,
      expectedVersion: current.version,
      reason: 'project removed',
    })
    revoked.push(bookmarkId)
  }
  return revoked
}

/**
 * The check a harness start runs before anything spawns: the session's worktree belongs to a
 * repository whose root bookmark still validates (active, present, not a symlink, not replaced).
 * A managed bare clone lives in app data and carries no bookmark. Refusals carry a short reason
 * the session view shows as is.
 */
export function createSessionRootCheck(input: {
  roots: RootBookmarkAuthority
  scope: DevScope
  findWorktree: (worktreeId: string) => { repoId: string } | undefined
  listRepos: () => readonly RepoRegistryRecord[]
}): (worktreeId: string) => void {
  return (worktreeId) => {
    const worktree = input.findWorktree(worktreeId)
    if (!worktree) return
    const repo = input.listRepos().find((entry) => entry.id === worktree.repoId)
    // No repository record names a bookmark to re-prove (only the folder check applies), and a
    // managed bare clone lives in app data with none.
    if (!repo || repo.layout === 'bare_managed' || repo.rootBookmarkId === undefined) return
    try {
      input.roots.validate({ scope: input.scope, bookmarkId: repo.rootBookmarkId })
    } catch (error) {
      if (!(error instanceof DevAuthorityError)) throw error
      throw rootRefusal(error, repo.canonicalRoot)
    }
  }
}

function rootRefusal(error: DevAuthorityError, root: string): DevError {
  if (error.message === 'authorized root is missing on disk')
    return refusal('not_found', `Project folder is missing: ${root}`)
  if (error.code === 'not_found' || error.message === 'root bookmark has been revoked')
    return refusal('unauthorized_root', `Folder access was removed: ${root}`)
  return refusal('unauthorized_root', `Project folder was replaced: ${root}`)
}

function refusal(code: DevError['code'], message: string): DevError {
  return { code, retryable: false, message }
}
