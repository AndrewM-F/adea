// Whether Claude Code itself trusts a folder, read from the trust record it keeps in its global
// config (`projects[<folder>].hasTrustDialogAccepted` in `~/.claude.json`, or in
// `$CLAUDE_CONFIG_DIR/.claude.json` when that is set). The record is written when the person
// accepts Claude's workspace trust dialog.
//
// It matters because the Claude lane runs `claude -p`, and in print mode Claude skips that dialog:
// a project's `.mcp.json` servers and `.claude/settings.json` hooks load in any folder without
// asking (adea-ai/adea#293). So a workspace that opts in to native settings gets the project
// sources only where Claude already has a trust record, and the person's own user settings
// everywhere else. This only reads; folder-trust.ts writes the record for a session's own folder
// before a terminal harness starts there.
//
// Lookup, like Claude's own: the folder or any folder above it, except the home directory (Claude
// keeps home trust for one session only). An ADEA worktree is a linked git worktree outside the
// repository, so the repository it belongs to is checked too. Anything unreadable counts as not
// trusted.
import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'

type Environment = Readonly<Record<string, string | undefined>>

/** Claude's global config file for this environment. */
export function claudeGlobalConfigPath(env: Environment): string {
  const configured = env['CLAUDE_CONFIG_DIR']?.trim()
  if (configured && isAbsolute(configured)) return join(configured, '.claude.json')
  return join(env['HOME'] || homedir(), '.claude.json')
}

/** The main repository folder of a linked worktree (`.git` is a file naming `<repo>/.git/worktrees/<name>`). */
function linkedWorktreeRepository(folder: string): string | undefined {
  try {
    const gitPath = join(folder, '.git')
    if (!statSync(gitPath).isFile()) return undefined
    const match = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(gitPath, 'utf8'))
    if (!match) return undefined
    const gitDir = resolve(folder, match[1]!)
    const worktrees = dirname(gitDir)
    if (basename(worktrees) !== 'worktrees') return undefined
    return dirname(dirname(worktrees))
  } catch {
    return undefined
  }
}

/** Whether Claude Code has a trust record covering `cwd`. */
export function claudeWorkspaceTrusted(cwd: string, env: Environment): boolean {
  let projects: Record<string, unknown>
  try {
    const config = JSON.parse(readFileSync(claudeGlobalConfigPath(env), 'utf8')) as unknown
    const value = (config as { projects?: unknown } | null)?.projects
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
    projects = value as Record<string, unknown>
  } catch {
    return false
  }
  const home = resolve(env['HOME'] || homedir())
  const trusted = (folder: string) => {
    const record = projects[folder]
    return (
      record !== null &&
      typeof record === 'object' &&
      (record as { hasTrustDialogAccepted?: unknown }).hasTrustDialogAccepted === true
    )
  }
  const starts = [resolve(cwd)]
  const repository = linkedWorktreeRepository(starts[0]!)
  if (repository) starts.push(repository)
  for (const start of starts) {
    for (let folder = start; ; folder = dirname(folder)) {
      if (folder !== home && trusted(folder)) return true
      if (dirname(folder) === folder) break
    }
  }
  return false
}
