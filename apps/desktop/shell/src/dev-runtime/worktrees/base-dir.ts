// Where a user repository's session worktrees live: under the narrowest active authorized root
// strictly above the repository, in `adea-worktrees/<repository name>`, never inside the primary
// checkout. The directory is created here: the worktree service only accepts a base directory
// that already exists as a real directory, so without this the first session on any project
// failed with "worktree base directory must be a real directory".
import { mkdirSync } from 'node:fs'
import { basename, join, resolve, sep } from 'node:path'

import type { DevError, Scope } from '../../../../../../packages/types/src/dev-runtime'
import type { RootBookmarkAuthority } from '../roots'

export function ensureWorktreeBaseDir(
  input: Readonly<{
    roots: Pick<RootBookmarkAuthority, 'list'>
    scope: Scope
    repoCanonicalRoot: string
    /** Settings › Source control › Worktree folder: `<folder>/<repo>` when an active authorized
     *  root covers the folder; otherwise the default below. */
    preferredFolder?: string
  }>
): string {
  const preferred = input.preferredFolder ? resolve(input.preferredFolder) : undefined
  if (preferred) {
    const authorized = input.roots
      .list({ scope: input.scope })
      .items.some(
        (entry) =>
          entry.state === 'active' &&
          (preferred === entry.canonicalRoot || preferred.startsWith(entry.canonicalRoot + sep))
      )
    // The base actually used is `<folder>/<repo name>`, so check that path, not only the folder:
    // choosing the repository's own parent would make the base the repository itself. A base that
    // is, or is inside, or contains the repository falls back to the default below.
    const repo = resolve(input.repoCanonicalRoot)
    const base = join(preferred, basename(repo))
    const within = (child: string, parent: string) =>
      child === parent || child.startsWith(parent + sep)
    if (authorized && !within(base, repo) && !within(repo, base)) {
      mkdirSync(base, { recursive: true, mode: 0o700 })
      return base
    }
  }
  // Any active authorized folder above the repository covers it: the grant is the owner's, whether
  // the folder is itself a repository or only holds them (a plain parent such as ~/Developer).
  const covering = input.roots
    .list({ scope: input.scope })
    .items.filter(
      (entry) =>
        entry.state === 'active' &&
        entry.canonicalRoot !== input.repoCanonicalRoot &&
        resolve(input.repoCanonicalRoot).startsWith(entry.canonicalRoot + sep)
    )
    .toSorted((a, b) => b.canonicalRoot.length - a.canonicalRoot.length)
  const host = covering[0]
  if (!host) {
    const error: DevError = {
      code: 'unauthorized_root',
      message: 'worktree creation requires an authorized parent root above the repository',
      retryable: false,
    }
    throw error
  }
  const base = join(host.canonicalRoot, 'adea-worktrees', basename(input.repoCanonicalRoot))
  mkdirSync(base, { recursive: true, mode: 0o700 })
  return base
}
