import { readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

/**
 * The main repository folder of a linked worktree (`.git` is a file naming
 * `<repo>/.git/worktrees/<name>`). The repository must name the folder back in that entry's
 * `gitdir` file, as git writes it: a folder's own `.git` file alone can claim any repository.
 */
export function linkedWorktreeRepository(folder: string): string | undefined {
  try {
    const gitPath = join(folder, '.git')
    if (!statSync(gitPath).isFile()) return undefined
    const match = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(gitPath, 'utf8'))
    if (!match) return undefined
    const gitDir = resolve(folder, match[1]!)
    const worktrees = dirname(gitDir)
    // A bare repository, or a submodule's, has no main folder of its own to share trust with.
    if (basename(worktrees) !== 'worktrees' || basename(dirname(worktrees)) !== '.git')
      return undefined
    const back = resolve(gitDir, readFileSync(join(gitDir, 'gitdir'), 'utf8').trim())
    if (realpathSync(back) !== realpathSync(gitPath)) return undefined
    return dirname(dirname(worktrees))
  } catch {
    return undefined
  }
}
