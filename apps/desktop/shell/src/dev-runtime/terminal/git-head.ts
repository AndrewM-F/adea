// The branch checked out in a folder, read from the repository's HEAD file. A new terminal's shell
// reports its branch at its first prompt, but a pane that attaches after that prompt never sees the
// report; the host seeds the branch from here so the pane's branch chip shows from the start.
// Read only: no git process runs and nothing in the repository is written.
import { readFileSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'

/** How many folders up from `cwd` a repository root is looked for. */
const MAX_DEPTH = 64

export type GitHeadDeps = Readonly<{
  /** The file's text, or undefined when it cannot be read. */
  readText(path: string): string | undefined
  /** 'dir', 'file', or undefined when nothing is there. */
  kind(path: string): 'dir' | 'file' | undefined
}>

const nodeGitHeadDeps: GitHeadDeps = {
  readText(path) {
    try {
      return readFileSync(path, 'utf8')
    } catch {
      return undefined
    }
  },
  kind(path) {
    try {
      const stat = statSync(path)
      return stat.isDirectory() ? 'dir' : stat.isFile() ? 'file' : undefined
    } catch {
      return undefined
    }
  },
}

/** The git folder for a `.git` entry: the folder itself, or the one a worktree's `.git` file names. */
function gitDirFor(dotGit: string, deps: GitHeadDeps): string | undefined {
  const kind = deps.kind(dotGit)
  if (kind === 'dir') return dotGit
  if (kind !== 'file') return undefined
  const match = /^gitdir:\s*(.+?)\s*$/m.exec(deps.readText(dotGit) ?? '')
  if (!match) return undefined
  const target = match[1]!
  return isAbsolute(target) ? target : resolve(dirname(dotGit), target)
}

/**
 * The branch `cwd` has checked out, as the shell wrapper reports it: the branch's short name, or
 * the commit's short hash when HEAD is detached. Undefined outside a repository or when HEAD
 * cannot be read.
 */
export function readGitBranch(
  cwd: string,
  deps: GitHeadDeps = nodeGitHeadDeps
): string | undefined {
  let folder = resolve(cwd)
  for (let depth = 0; depth < MAX_DEPTH; depth++) {
    const gitDir = gitDirFor(join(folder, '.git'), deps)
    if (gitDir) {
      const head = deps.readText(join(gitDir, 'HEAD'))?.trim()
      if (!head) return undefined
      const ref = /^ref:\s*refs\/heads\/(.+)$/.exec(head)
      if (ref) return ref[1]
      return /^[0-9a-f]{40,64}$/i.test(head) ? head.slice(0, 7) : undefined
    }
    const parent = dirname(folder)
    if (parent === folder) return undefined
    folder = parent
  }
  return undefined
}
