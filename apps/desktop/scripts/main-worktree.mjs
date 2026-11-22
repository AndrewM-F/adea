// The managed main worktree's update: fast-forward only.
//
// `live-main.mjs` refreshes the worktree on every launch with this, and the same rules keep the
// in-app "Pull latest changes" (apps/desktop/shell/src/dev-pull.ts) honest:
//
//   1. refuse local changes (a merge would overwrite them or stop halfway), except a lockfile
//      only the launcher rewrote, which is restored to HEAD first;
//   2. fetch `origin/main`;
//   3. refuse unless the current HEAD is an ancestor of it — a clean checkout can still hold
//      commits of its own, or a diverged history, and nothing here may move HEAD off them;
//   4. `git merge --ff-only`, which is the only operation that cannot rewrite anything.
//
// Never `reset --hard`: "clean" does not mean "no commits".
import { spawnSync } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'

/** Run a command to completion; every caller wants { status, output }. */
export function defaultRun(command, args, cwd) {
  const result = spawnSync(command, [...args], { cwd, encoding: 'utf8', timeout: 600_000 })
  return { status: result.status, output: `${result.stdout ?? ''}${result.stderr ?? ''}` }
}

/** The last line of a command's output: git puts the useful sentence there. */
function lastLine(output) {
  return (output ?? '').trim().split('\n').slice(-1)[0] ?? ''
}

/**
 * Whether the dirty `bun.lock` is what an install leaves behind, rather than a
 * person's text edit. An install writes a lockfile object; a comment-only marker
 * carries no work to lose. Anything else, or a missing lockfile, is local work.
 */
function launcherWroteLockfile(worktreePath) {
  try {
    const text = readFileSync(join(worktreePath, 'bun.lock'), 'utf8')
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
 * Fast-forwards `worktreePath` to `<remote>/<branch>`.
 *
 * Returns `{ ok, from, to, commits, message }`; every refusal and every git failure comes back as
 * `ok: false` with the sentence to show, and nothing is moved in those cases.
 */
export function updateMainWorktree({ run, worktreePath, remote = 'origin', branch = 'main' }) {
  const target = `${remote}/${branch}`

  // Any local change refuses, except a lockfile only the launcher's own install rewrote: restoring
  // that file to HEAD discards no work, and refusing here would block every later launch. A
  // lockfile beside another edit is still someone's work and refuses like any other change.
  const dirty = run('git', ['status', '--porcelain'], worktreePath)
  if (dirty.status !== 0)
    return {
      ok: false,
      message: `Could not read ${worktreePath}${lastLine(dirty.output) ? `: ${lastLine(dirty.output)}` : '.'}`,
    }
  const entries = dirty.output.split('\n').filter((line) => line.trim() !== '')
  const lockfileOnly =
    entries.length > 0 &&
    entries.every((line) => /^.. bun\.lock$/.test(line)) &&
    launcherWroteLockfile(worktreePath)
  if (lockfileOnly) {
    const restored = run('git', ['checkout', 'HEAD', '--', 'bun.lock'], worktreePath)
    if (restored.status !== 0)
      return { ok: false, message: `could not restore bun.lock: ${lastLine(restored.output)}` }
  } else if (entries.length > 0) {
    const changed = entries.map((line) => line.trim())
    return {
      ok: false,
      message: `${worktreePath} has local changes (${changed.slice(0, 3).join(', ')}); commit or discard them, then try again`,
    }
  }

  const fetched = run('git', ['fetch', '--prune', remote, branch], worktreePath)
  if (fetched.status !== 0)
    return { ok: false, message: `fetch failed: ${lastLine(fetched.output)}` }

  const ancestor = run('git', ['merge-base', '--is-ancestor', 'HEAD', target], worktreePath)
  if (ancestor.status !== 0)
    return {
      ok: false,
      message: `${worktreePath} has commits that are not on ${target}; nothing was moved (reset it there if they are not wanted)`,
    }

  const from = run('git', ['rev-parse', 'HEAD'], worktreePath).output.trim()
  const merged = run('git', ['merge', '--ff-only', target], worktreePath)
  if (merged.status !== 0)
    return { ok: false, message: `could not fast-forward: ${lastLine(merged.output)}` }
  const to = run('git', ['rev-parse', 'HEAD'], worktreePath).output.trim()
  const counted = run('git', ['rev-list', '--count', `${from}..${to}`], worktreePath)
  const commits = Number.parseInt(counted.output.trim(), 10) || 0
  return {
    ok: true,
    from,
    to,
    commits,
    message:
      commits === 0
        ? `already at ${target} (${to.slice(0, 7)})`
        : `moved ${from.slice(0, 7)}..${to.slice(0, 7)} (${commits} commit(s))`,
  }
}

/** The path with symlinks resolved; a path that does not exist is compared as it is. */
function resolve(path) {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/** Whether `dir` is registered as a worktree of the repository at `checkout`. */
export function isWorktreeOf({ run, checkout, dir }) {
  const listed = run('git', ['worktree', 'list', '--porcelain'], checkout)
  if (listed.status !== 0) return false
  const wanted = resolve(dir)
  return listed.output
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .some((line) => resolve(line.slice('worktree '.length).trim()) === wanted)
}
