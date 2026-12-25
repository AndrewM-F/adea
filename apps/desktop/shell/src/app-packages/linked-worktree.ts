// Which git worktree a folder is in, read from git's own files: a launch asks before every agent
// starts, so it costs no `git` run.
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

export type LinkedWorktree = Readonly<{
  /** The worktree's own folder. */
  root: string
  /** The repository's main checkout. */
  main: string
  /** The `.git` folder the worktree shares with it. */
  gitDir: string
}>

const line = (path: string) => readFileSync(path, 'utf8').trim()

/**
 * The linked worktree `cwd` is in, or undefined in a main checkout and outside a repository. The
 * repository must list the worktree too: a `.git` file alone could name any repository.
 */
export function linkedWorktree(cwd: string): LinkedWorktree | undefined {
  try {
    let root = realpathSync(cwd)
    let kind = statSync(join(root, '.git'), { throwIfNoEntry: false })
    while (!kind) {
      const parent = dirname(root)
      if (parent === root) return undefined
      root = parent
      kind = statSync(join(root, '.git'), { throwIfNoEntry: false })
    }
    if (!kind.isFile()) return undefined
    const link = join(root, '.git')
    const named = /^gitdir: (.+)$/.exec(line(link))?.[1]
    if (!named) return undefined
    const own = realpathSync(resolve(root, named))
    const gitDir = realpathSync(resolve(own, line(join(own, 'commondir'))))
    if (dirname(own) !== join(gitDir, 'worktrees') || basename(gitDir) !== '.git') return undefined
    if (realpathSync(resolve(own, line(join(own, 'gitdir')))) !== link) return undefined
    return { root, main: dirname(gitDir), gitDir }
  } catch {
    // Not a worktree git would use either: a file is missing or can't be read.
    return undefined
  }
}
