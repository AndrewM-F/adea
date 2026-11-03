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
  }>
): string {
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
