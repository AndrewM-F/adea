// The managed main worktree's update: fast-forward only.
//
// `live-main.ts` refreshes the worktree on every launch with this, and the same rules keep the
// in-app "Pull latest changes" (apps/desktop/shell/src/dev-pull.ts) honest:
//
//   1. refuse local changes (a merge would overwrite them or stop halfway), and restore nothing:
//      an install's lockfile rewrite is indistinguishable from a person's edit (#283);
//   2. fetch `origin/main`;
//   3. refuse unless the current HEAD is an ancestor of it — a clean checkout can still hold
//      commits of its own, or a diverged history, and nothing here may move HEAD off them;
//   4. `git merge --ff-only`, which is the only operation that cannot rewrite anything.
//
// Never `reset --hard`: "clean" does not mean "no commits".
//
// The worktree's command and path IO runs on Effect here, in the host tooling; the desktop file
// (apps/desktop/scripts/main-worktree.ts) re-exports these names unchanged.
import { spawnSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { Effect } from 'effect'
import { type HostOperationFailure, hostSync, runHostSync } from '../tooling/host-effect.ts'

/** What a command runner reports: its exit status and the output both streams produced. */
export type RunResult = { status: number | null; output: string }

/** Runs a command to completion; every caller wants a status and the output. */
export type Run = (command: string, args: readonly string[], cwd: string) => RunResult

/** Run a command to completion; every caller wants { status, output }. */
export const defaultRunEffect = (
  command: string,
  args: readonly string[],
  cwd: string
): Effect.Effect<RunResult, HostOperationFailure> =>
  hostSync(() => spawnSync(command, [...args], { cwd, encoding: 'utf8', timeout: 600_000 })).pipe(
    Effect.map((result) => ({
      status: result.status,
      output: `${result.stdout ?? ''}${result.stderr ?? ''}`,
    }))
  )

/** Run a command to completion; every caller wants { status, output }. */
export function defaultRun(command: string, args: readonly string[], cwd: string): RunResult {
  return runHostSync(defaultRunEffect(command, args, cwd))
}

/** The last line of a command's output: git puts the useful sentence there. */
function lastLine(output: string): string {
  return (output ?? '').trim().split('\n').slice(-1)[0] ?? ''
}

/** A refused or failed fast-forward, and a completed one. */
export type MainWorktreeUpdate =
  | { ok: false; message: string }
  | { ok: true; from: string; to: string; commits: number; message: string }

/**
 * Fast-forwards `worktreePath` to `<remote>/<branch>`.
 *
 * Returns `{ ok, from, to, commits, message }`; every refusal and every git failure comes back as
 * `ok: false` with the sentence to show, and nothing is moved in those cases.
 */
export function updateMainWorktree({
  run,
  worktreePath,
  remote = 'origin',
  branch = 'main',
}: {
  run: Run
  worktreePath: string
  remote?: string
  branch?: string
}): MainWorktreeUpdate {
  const target = `${remote}/${branch}`

  // Any local change refuses, and nothing is restored, checked out or reset on the way. A lockfile
  // an install rewrote carries the same status and the same JSON shape as one a person edited by
  // hand, so no content test can prove who wrote those bytes; refusing keeps both copies intact.
  const dirty = run('git', ['status', '--porcelain'], worktreePath)
  if (dirty.status !== 0)
    return {
      ok: false,
      message: `Could not read ${worktreePath}${lastLine(dirty.output) ? `: ${lastLine(dirty.output)}` : '.'}`,
    }
  const changed = dirty.output
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => line.trim())
  if (changed.length > 0)
    return {
      ok: false,
      message: `${worktreePath} has local changes (${changed.slice(0, 3).join(', ')}); commit or discard them, then try again`,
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
const resolveEffect = (path: string): Effect.Effect<string> =>
  hostSync(() => realpathSync(path)).pipe(Effect.orElseSucceed(() => path))

/** Whether `dir` is registered as a worktree of the repository at `checkout`. */
export const isWorktreeOfEffect = ({
  run,
  checkout,
  dir,
}: {
  run: Run
  checkout: string
  dir: string
}): Effect.Effect<boolean, HostOperationFailure> =>
  Effect.gen(function* () {
    const listed = yield* hostSync(() => run('git', ['worktree', 'list', '--porcelain'], checkout))
    if (listed.status !== 0) return false
    const wanted = yield* resolveEffect(dir)
    for (const line of listed.output.split('\n')) {
      if (!line.startsWith('worktree ')) continue
      if ((yield* resolveEffect(line.slice('worktree '.length).trim())) === wanted) return true
    }
    return false
  })

/** Whether `dir` is registered as a worktree of the repository at `checkout`. */
export function isWorktreeOf(options: { run: Run; checkout: string; dir: string }): boolean {
  return runHostSync(isWorktreeOfEffect(options))
}
