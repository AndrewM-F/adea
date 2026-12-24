// "Pull latest changes" for the managed developer app.
//
// Adea (Dev) runs from a base clone checked out at `origin/main` that the launcher
// (`apps/desktop/scripts/live-main.ts`) refreshes on every launch. This module is the
// in-app equivalent: the same fast-forward (`git fetch origin main`, then
// `git reset --hard origin/main`) without quitting and relaunching the app.
//
// Two refusals keep it safe. The command answers only in the managed worktree — the
// launcher exports ADEA_DEV_WORKTREE=1 there — so a build running from the GitButler
// workspace can never reset someone's checkout. And a worktree with local changes is
// left alone: `reset --hard` would discard them, so the person is asked to commit or
// discard them first instead. Nothing here restores, checks out or resets a file: an
// install's lockfile rewrite carries the same status and JSON shape as a person's edit,
// so no content test can tell them apart and the refusal below is the safe default.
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
      status: result.exitCode ?? 1,
      output: `${result.stdout.toString()}${result.stderr.toString()}`,
    }
  } catch (error) {
    return { status: 1, output: error instanceof Error ? error.message : 'spawn failed' }
  }
}

/** `DevPullRun` that does not block the shell while git talks to the remote. */
export type DevPullRunAsync = (
  command: string,
  args: readonly string[],
  cwd: string
) => Promise<{ status: number; output: string }>

/** `defaultRun` off the main thread: the status poll fetches, which can take seconds. */
export async function defaultRunAsync(
  command: string,
  args: readonly string[],
  cwd: string
): Promise<{ status: number; output: string }> {
  try {
    const child = Bun.spawn([command, ...args], { cwd, stdout: 'pipe', stderr: 'pipe' })
    const [stdout, stderr, status] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    return { status, output: `${stdout}${stderr}` }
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
  /** Runs once a fast-forward is certain and before it happens; a sentence stops the pull there. */
  beforeMove?: () => string | undefined
}): DevPullResult {
  const { run, checkout, env } = input
  if (env.ADEA_DEV_WORKTREE !== '1')
    return { ok: false, message: 'This build is not the managed developer app.' }

  // The checkout must be the one the launcher manages, never the person's main checkout:
  // `git dir` and `common dir` are the same directory only in a primary worktree.
  const gitDir = run('git', ['rev-parse', '--absolute-git-dir'], checkout)
  const commonDir = run(
    'git',
    ['rev-parse', '--path-format=absolute', '--git-common-dir'],
    checkout
  )
  if (gitDir.status !== 0 || commonDir.status !== 0)
    return { ok: false, message: `Could not read the checkout: ${lastLine(gitDir.output)}` }
  // The base clone (scripts/desktop/main-worktree.ts) is a primary checkout of its own, so the
  // launcher's `adea.devbase` marker in its local config is what admits it.
  const devBase = () =>
    run('git', ['config', '--local', '--get', 'adea.devbase'], checkout).output.trim() === 'true'
  if (gitDir.output.trim() === commonDir.output.trim() && !devBase())
    return {
      ok: false,
      message: 'This is not the managed worktree; pulling here would move the checkout itself.',
    }

  // Local changes refuse first: a merge would either fail halfway or overwrite them, and nothing
  // here can tell an install's lockfile rewrite from a person's edit. The status, the JSON shape
  // and even the staged bytes all look alike, so no file is restored on their behalf (#283).
  const dirty = run('git', ['status', '--porcelain'], checkout)
  if (dirty.status !== 0)
    return {
      ok: false,
      message: `Could not read the checkout${lastLine(dirty.output) ? `: ${lastLine(dirty.output)}` : '.'}`,
    }
  const localChanges = dirty.output
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => line.trim())
  if (localChanges.length > 0)
    return {
      ok: false,
      message: `The checkout has local changes (${localChanges.slice(0, 3).join(', ')}); commit or discard them first.`,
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

  const stopped = input.beforeMove?.()
  if (stopped) return { ok: false, message: stopped }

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
  return countBehind(fetched, () =>
    run('git', ['rev-list', '--count', 'HEAD..origin/main'], checkout)
  )
}

/**
 * `devPullStatus` without blocking the shell: the app polls it for the updates badge, and the
 * fetch can take seconds on a slow network.
 */
export async function devPullStatusAsync(input: {
  run: DevPullRunAsync
  checkout: string
  env: DevPullEnv
}): Promise<DevPullStatus> {
  const { run, checkout, env } = input
  if (env.ADEA_DEV_WORKTREE !== '1')
    return { message: 'This build is not the managed developer app.' }
  const fetched = await run('git', ['fetch', 'origin', 'main'], checkout)
  if (fetched.status !== 0) return countBehind(fetched, () => fetched)
  const counted = await run('git', ['rev-list', '--count', 'HEAD..origin/main'], checkout)
  return countBehind(fetched, () => counted)
}

function countBehind(
  fetched: { status: number; output: string },
  count: () => { status: number; output: string }
): DevPullStatus {
  if (fetched.status !== 0) return { message: `Fetch failed: ${lastLine(fetched.output)}` }
  const counted = count()
  if (counted.status !== 0) return { message: `Could not compare: ${lastLine(counted.output)}` }
  const behind = Number.parseInt(counted.output.trim(), 10)
  return Number.isFinite(behind) ? { behind } : { message: 'Could not compare with origin/main.' }
}
