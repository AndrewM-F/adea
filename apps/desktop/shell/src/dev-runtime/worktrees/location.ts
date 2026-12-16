// Where new worktrees go on this computer (Settings › Machines › Execution › Worktree location):
// - project (default): `<project>/.adea/worktrees`, next to the code, the way Claude Code keeps
//   `.claude/worktrees`. ADEA lists `/.adea/worktrees/` in the repository's own `info/exclude`, so
//   the checkout's status stays clean without touching the project's `.gitignore`, while the
//   repository's own versioned `.adea/` files (`.adea/actions.json`, adea#396) stay visible to git.
// - home: `~/.adea/worktrees/<project>`, every project's worktrees in one place to find and prune,
//   beside ADEA's other per-user files (`~/.adea/shell`, `~/.adea/ssh`).
// - custom: `<folder>/<project>`, a folder the person picked and the runtime authorized.
import { appendFileSync, lstatSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'

import { pathApi, samePath, type PathPlatform } from '../../path-contains'

const WORKTREE_LOCATIONS = ['project', 'home', 'custom'] as const
type WorktreeLocation = (typeof WORKTREE_LOCATIONS)[number]

export type WorktreeLocationPreference = Readonly<{
  location: WorktreeLocation
  /** The custom folder (absolute); empty unless `location` is custom. */
  folder: string
}>

/** The project-local folder, relative to the project's root. */
const PROJECT_WORKTREES_PATH = ['.adea', 'worktrees'] as const

/** `<project>/.adea/worktrees`. */
export const projectWorktreesBase = (repoRoot: string): string =>
  join(repoRoot, ...PROJECT_WORKTREES_PATH)

/** `~/.adea/worktrees`: the per-user folder every project's worktrees share. */
export const homeWorktreesRoot = (home: string = homedir()): string =>
  join(home, '.adea', 'worktrees')

/** Whether `baseDir` is exactly the project's own `.adea/worktrees` folder. */
export function isProjectWorktreesBase(
  baseDir: string,
  repoRoot: string,
  platform: PathPlatform = process.platform
): boolean {
  return samePath(baseDir, pathApi(platform).join(repoRoot, ...PROJECT_WORKTREES_PATH), platform)
}

/** The stored preference; a folder saved before the dropdown existed reads as custom. */
export function parseWorktreeLocation(raw: {
  worktreeLocation?: unknown
  worktreeFolder?: unknown
}): WorktreeLocationPreference {
  const folder =
    typeof raw.worktreeFolder === 'string' && isAbsolute(raw.worktreeFolder)
      ? raw.worktreeFolder
      : ''
  const stored = WORKTREE_LOCATIONS.find((entry) => entry === raw.worktreeLocation)
  const location = stored ?? (folder ? 'custom' : 'project')
  if (location === 'custom' && !folder) return { location: 'project', folder: '' }
  return { location, folder: location === 'custom' ? folder : '' }
}

/**
 * The git directory whose `info/exclude` covers `repoRoot`: `.git` itself, or for a linked
 * worktree its common directory. Undefined when it cannot be read.
 */
function commonGitDir(repoRoot: string): string | undefined {
  const dotGit = join(repoRoot, '.git')
  const stat = lstatSync(dotGit, { throwIfNoEntry: false })
  if (stat?.isDirectory()) return dotGit
  if (!stat?.isFile()) return undefined
  const pointer = readFileSync(dotGit, 'utf8')
    .match(/^gitdir:\s*(.+)$/m)?.[1]
    ?.trim()
  if (!pointer) return undefined
  const gitDir = resolve(repoRoot, pointer)
  try {
    const common = readFileSync(join(gitDir, 'commondir'), 'utf8').trim()
    return common ? resolve(gitDir, common) : gitDir
  } catch {
    return gitDir
  }
}

/**
 * Lists `/.adea/worktrees/` in the repository's `info/exclude` once, so worktrees inside the
 * project never show as untracked. An older whole-folder `/.adea/` entry already covers them and is
 * left as it is: the owner's file is never rewritten. Best effort: a project whose git folder cannot be written still works, its
 * status only shows the folder.
 */
export function excludeProjectWorktrees(repoRoot: string): void {
  try {
    const gitDir = commonGitDir(repoRoot)
    if (!gitDir) return
    const exclude = join(gitDir, 'info', 'exclude')
    let current = ''
    try {
      current = readFileSync(exclude, 'utf8')
    } catch {
      mkdirSync(dirname(exclude), { recursive: true })
    }
    const listed = current
      .split(/\r?\n/)
      .some((line) =>
        [
          '/.adea/',
          '/.adea',
          '.adea/',
          '.adea',
          '/.adea/worktrees/',
          '/.adea/worktrees',
          '.adea/worktrees/',
        ].includes(line.trim())
      )
    if (listed) return
    const lead = current === '' || current.endsWith('\n') ? '' : '\n'
    appendFileSync(exclude, `${lead}# ADEA worktrees\n/.adea/worktrees/\n`)
  } catch {
    // Best effort, see above.
  }
}
