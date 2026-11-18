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
// discard them first instead.
//
// Everything here is a decision over an injected command runner, so the tests drive it
// without spawning git.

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

  // Refuse before anything moves: `reset --hard` is only safe in a clean worktree.
  const dirty = run('git', ['status', '--porcelain'], checkout)
  if (dirty.status !== 0)
    return {
      ok: false,
      message: `Could not read the checkout${lastLine(dirty.output) ? `: ${lastLine(dirty.output)}` : '.'}`,
    }
  if (dirty.output.trim() !== '')
    return {
      ok: false,
      message: 'The checkout has local changes; commit or discard them first.',
    }

  const before = run('git', ['rev-parse', 'origin/main'], checkout)
  if (before.status !== 0)
    return { ok: false, message: `Could not read origin/main: ${lastLine(before.output)}` }
  const from = before.output.trim()
  // What the app is running now; the count below is the range git actually moved.
  const head = run('git', ['rev-parse', 'HEAD'], checkout).output.trim()

  const fetched = run('git', ['fetch', 'origin', 'main'], checkout)
  if (fetched.status !== 0)
    return { ok: false, message: `Fetch failed: ${lastLine(fetched.output)}` }

  const reset = run('git', ['reset', '--hard', 'origin/main'], checkout)
  if (reset.status !== 0)
    return { ok: false, message: `Could not move to origin/main: ${lastLine(reset.output)}` }
  const to = run('git', ['rev-parse', 'HEAD'], checkout).output.trim()

  // How far the checkout moved: the old origin/main tip to what is checked out now.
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
        ? `Already at origin/main (${short(head || to)}).`
        : `Updated ${short(from)}..${short(to)} (${commits} commit${commits === 1 ? '' : 's'}).`,
  }
}
