// "Pull latest changes" for the managed developer app.
//
// Adea (Dev) runs from a git worktree checked out at `origin/main` that the launcher
// (`apps/desktop/scripts/live-main.mjs`) refreshes on every launch. This module is the
// in-app equivalent: the same fast-forward (`git fetch origin main`, then
// `git reset --hard origin/main`) without quitting and relaunching the app.
//
// Two refusals keep it safe. The command answers only in the managed worktree — the
// launcher exports ADEA_DEV_WORKTREE=1 there — so a build running from the GitButler
// workspace can never reset someone's checkout. And a worktree with local changes is
// left alone: `reset --hard` would discard them, so the person is asked to commit or
// discard them first instead. A lockfile only this app's install rewrote is the one
// exception: restoring it to HEAD discards no work.
//
// Everything here is a decision over an injected command runner, so the tests drive it
// without spawning git.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/** Runs a command and returns its exit status and combined output; tests substitute their own. */
export type DevPullRun = (
  command: string,
  args: readonly string[],
  cwd: string
) => { status: number; output: string }

/** What the version dialog renders: the moved range, or the reason nothing moved. */
export type DevPullResult = {
  ok: boolean
  from?: string
  to?: string
  commits?: number
  installed?: boolean
  message?: string
}

/** The environment this command reads: only the launcher's own marker matters. */
export type DevPullEnv = Readonly<Record<string, string | undefined>>

/** Runs a command to completion in `cwd`; the one place this module touches the host. */
export function defaultRun(
  command: string,
  args: readonly string[],
  cwd: string
): { status: number; output: string } {
  try {
    const result = Bun.spawnSync([command, ...args], { cwd, stdout: 'pipe', stderr: 'pipe' })
    return {
      status: result.exitCode,
      output: `${result.stdout.toString()}${result.stderr.toString()}`,
    }
  } catch (error) {
    return { status: 1, output: error instanceof Error ? error.message : 'spawn failed' }
  }
}

/** The seven characters git prints for a commit; the dialog shows the same. */
function short(sha: string): string {
  return sha.slice(0, 7)
}

/** The last line of a command's output: git puts the useful sentence there. */
function lastLine(output: string): string {
  return output.trim().split('\n').slice(-1)[0] ?? ''
}

/**
 * Whether the dirty `bun.lock` is what an install leaves behind, rather than a
 * person's text edit. An install writes a lockfile object; a comment-only marker
 * carries no work to lose. Anything else, or a missing lockfile, is local work.
 */
function launcherWroteLockfile(checkout: string): boolean {
  try {
    const text = readFileSync(join(checkout, 'bun.lock'), 'utf8')
    const bare = text
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*(?:\/\/|#).*$/gm, '')
      .trim()
    return bare === '' || (bare.startsWith('{') && bare.endsWith('}'))
  } catch {
    return false
  }
}

/**
 * Fast-forwards the managed worktree to `origin/main` and reinstalls dependencies only
 * when the lockfile moved.
 *
 * Never throws: every refusal and every git failure comes back as `ok: false` with the
 * sentence the dialog shows. Local changes are never discarded.
 */
export function pullLatestMain(input: {
  run: DevPullRun
  checkout: string
  env: DevPullEnv
}): DevPullResult {
  const { run, checkout, env } = input
  if (env.ADEA_DEV_WORKTREE !== '1')
    return { ok: false, message: 'This build is not the managed developer app.' }

  // The worktree must be the linked checkout the launcher manages, never the person's main
  // checkout: `git dir` and `common dir` are the same directory only in a primary worktree.
  const gitDir = run('git', ['rev-parse', '--absolute-git-dir'], checkout)
  const commonDir = run(
    'git',
    ['rev-parse', '--path-format=absolute', '--git-common-dir'],
    checkout
  )
  if (gitDir.status !== 0 || commonDir.status !== 0)
    return { ok: false, message: `Could not read the checkout: ${lastLine(gitDir.output)}` }
  if (gitDir.output.trim() === commonDir.output.trim())
    return {
      ok: false,
      message: 'This is not the managed worktree; pulling here would move the checkout itself.',
    }

  // Local changes refuse first: a merge would either fail halfway or overwrite them. The one
  // exception is a lockfile only this app's install rewrote: restoring it to HEAD discards no work
  // and keeps the pull available.
  const dirty = run('git', ['status', '--porcelain'], checkout)
  if (dirty.status !== 0)
    return {
      ok: false,
      message: `Could not read the checkout${lastLine(dirty.output) ? `: ${lastLine(dirty.output)}` : '.'}`,
    }
  const entries = dirty.output.split('\n').filter((line) => line.trim() !== '')
  const lockfileOnly =
    entries.length > 0 &&
    entries.every((line) => /^.. bun\.lock$/.test(line)) &&
    launcherWroteLockfile(checkout)
  if (lockfileOnly) {
    const restored = run('git', ['checkout', 'HEAD', '--', 'bun.lock'], checkout)
    if (restored.status !== 0)
      return { ok: false, message: `Could not restore bun.lock: ${lastLine(restored.output)}` }
  } else if (entries.length > 0) {
    const localChanges = entries.map((line) => line.trim())
    return {
      ok: false,
      message: `The checkout has local changes (${localChanges.slice(0, 3).join(', ')}); commit or discard them first.`,
    }
  }

  const fetched = run('git', ['fetch', 'origin', 'main'], checkout)
  if (fetched.status !== 0)
    return { ok: false, message: `Fetch failed: ${lastLine(fetched.output)}` }

  // A clean checkout can still hold commits of its own (or a diverged history), and a reset would
  // move HEAD off them. Updates are fast-forwards only: the current HEAD must be an ancestor of
  // what was fetched, and `merge --ff-only` is what actually moves the checkout.
  const ancestor = run('git', ['merge-base', '--is-ancestor', 'HEAD', 'origin/main'], checkout)
  if (ancestor.status !== 0)
    return {
      ok: false,
      message:
        'The checkout has commits that are not on origin/main; nothing was moved. Reset it in the worktree if they are not wanted.',
    }

  const from = run('git', ['rev-parse', 'HEAD'], checkout).output.trim()
  const merged = run('git', ['merge', '--ff-only', 'origin/main'], checkout)
  if (merged.status !== 0)
    return { ok: false, message: `Could not fast-forward: ${lastLine(merged.output)}` }
  const to = run('git', ['rev-parse', 'HEAD'], checkout).output.trim()

  const counted = run('git', ['rev-list', '--count', `${from}..${to}`], checkout)
  const commits = Number.parseInt(counted.output.trim(), 10) || 0

  // Dependencies follow the lockfile. Installing on every pull would turn a no-op update
  // into a minute of work, so the diff decides.
  const changed = run('git', ['diff', '--name-only', from, to, '--', 'bun.lock'], checkout)
  let installed = false
  if (changed.output.trim() !== '') {
    const install = run('bun', ['install', '--frozen-lockfile'], checkout)
    if (install.status !== 0)
      return { ok: false, message: `Dependencies failed to install: ${lastLine(install.output)}` }
    installed = true
  }

  return {
    ok: true,
    from,
    to,
    commits,
    installed,
    message:
      commits === 0
        ? `Already at origin/main (${short(to)}).`
        : `Updated ${short(from)}..${short(to)} (${commits} commit${commits === 1 ? '' : 's'}).`,
  }
}

/** How far the managed worktree is behind `origin/main`; the version dialog offers a pull only then. */
export type DevPullStatus = {
  /** Commits on origin/main the checkout does not have; undefined when it could not be read. */
  behind?: number
  message?: string
}

/**
 * Fetches `origin/main` and counts the commits the managed worktree is missing. Read-only: it
 * never moves the checkout. Outside the managed worktree it answers with no count.
 */
export function devPullStatus(input: {
  run: DevPullRun
  checkout: string
  env: DevPullEnv
}): DevPullStatus {
  const { run, checkout, env } = input
  if (env.ADEA_DEV_WORKTREE !== '1')
    return { message: 'This build is not the managed developer app.' }
  const fetched = run('git', ['fetch', 'origin', 'main'], checkout)
  if (fetched.status !== 0) return { message: `Fetch failed: ${lastLine(fetched.output)}` }
  const counted = run('git', ['rev-list', '--count', 'HEAD..origin/main'], checkout)
  if (counted.status !== 0) return { message: `Could not compare: ${lastLine(counted.output)}` }
  const behind = Number.parseInt(counted.output.trim(), 10)
  return Number.isFinite(behind) ? { behind } : { message: 'Could not compare with origin/main.' }
}
