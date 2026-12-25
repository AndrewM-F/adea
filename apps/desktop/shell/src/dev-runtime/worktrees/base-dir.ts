// Where a user repository's session worktrees live (Settings › Machines › Execution › Worktree
// location, see ./location): `<project>/.adea/worktrees` by default, `~/.adea/worktrees/<project>`,
// or `<folder>/<project>` for a folder the person picked. The directory is created here: the
// worktree service only accepts a base directory that already exists as a real directory, so
// without this the first session on any project failed with "worktree base directory must be a
// real directory".
import { lstatSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

import { isPathInside } from '../../path-contains'
import {
  excludeProjectWorktrees,
  homeWorktreesRoot,
  projectWorktreesBase,
  type WorktreeLocationPreference,
} from './location'

import type { DevError, Scope } from '../../../../../../packages/types/src/dev-runtime'
import type { RootBookmarkAuthority } from '../roots'

/**
 * Whether a checkout's `.adea` or `.adea/worktrees` is there but is not a real folder: a checkout
 * can bring one as a link, into this project or into another one the person authorized.
 */
export function projectWorktreesLinked(repoCanonicalRoot: string): boolean {
  const base = projectWorktreesBase(resolve(repoCanonicalRoot))
  return [dirname(base), base].some((folder) => {
    const stat = lstatSync(folder, { throwIfNoEntry: false })
    return stat !== undefined && !stat.isDirectory()
  })
}

export function ensureWorktreeBaseDir(
  input: Readonly<{
    roots: Pick<RootBookmarkAuthority, 'list'>
    scope: Scope
    repoCanonicalRoot: string
    /** The person's choice; absent: inside the project. */
    location?: WorktreeLocationPreference
    /** For tests: the home folder `~/.adea/worktrees` is under. */
    home?: string
  }>
): string {
  const repo = resolve(input.repoCanonicalRoot)
  const location = input.location ?? { location: 'project', folder: '' }
  const covered = (path: string) =>
    input.roots
      .list({ scope: input.scope })
      .items.some((entry) => entry.state === 'active' && isPathInside(entry.canonicalRoot, path))
  if (location.location === 'home') {
    const base = join(homeWorktreesRoot(input.home ?? homedir()), basename(repo))
    mkdirSync(base, { recursive: true, mode: 0o700 })
    return base
  }
  if (location.location === 'custom' && location.folder) {
    const preferred = resolve(location.folder)
    // The base actually used is `<folder>/<repo name>`, so check that path, not only the folder:
    // choosing the repository's own parent would make the base the repository itself. A base that
    // is, or is inside, or contains the repository falls back to the project folder below.
    const base = join(preferred, basename(repo))
    const within = (child: string, parent: string) => isPathInside(parent, child)
    if (covered(preferred) && !within(base, repo) && !within(repo, base)) {
      mkdirSync(base, { recursive: true, mode: 0o700 })
      return base
    }
  }
  if (!covered(repo)) {
    const error: DevError = {
      code: 'unauthorized_root',
      message: 'worktree creation requires an authorized folder covering the repository',
      retryable: false,
    }
    throw error
  }
  const base = projectWorktreesBase(repo)
  // Nothing is made through a link. The caller uses ADEA's own folder, or says why it cannot.
  if (projectWorktreesLinked(repo)) {
    const error: DevError = {
      code: 'unauthorized_root',
      message:
        "This project's .adea folder is a link, so no worktree is made in it. Make it a real folder, or choose another worktree location in Settings.",
      retryable: false,
    }
    throw error
  }
  mkdirSync(base, { recursive: true, mode: 0o700 })
  excludeProjectWorktrees(repo)
  return base
}
