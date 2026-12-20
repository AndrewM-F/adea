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
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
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

// ---- the base clone ---------------------------------------------------------------------------
//
// Adea (Dev) runs from its own clone, not from a worktree of the person's checkout. A linked
// worktree shares that checkout's branches, stash and GitButler workspace, so every agent working
// there could see it, write to it and leave edits that stop the next launch. The base clone has a
// `.git` of its own, tracks only `origin/main`, carries the `adea.devbase` marker, and tells agents
// that open it not to edit it. Nothing here moves HEAD past a fast-forward or discards an edit.

/** The local git config key that marks the developer app's base clone. */
export const DEV_BASE_CONFIG_KEY = 'adea.devbase'

/** Local files that ask agents to leave the base clone alone; kept out of `git status`. */
export const DEV_BASE_GUARD_FILES = ['AGENTS.override.md', 'CLAUDE.local.md'] as const

const DEV_BASE_GUARD = `# Adea (Dev) base clone: do not edit

This checkout is the base clone the installed Adea (Dev) app runs from. The launcher fast-forwards
it to \`origin/main\` on every start and refuses to start while it has local changes or commits.

Do not edit, commit, stash, run snapshot updates, or check out anything here. Work in your own
checkout or worktree of the adea repository instead, and land the change on \`main\`; this clone
picks it up on the next launch.
`

/** Whether `dir` is the top of a clone that carries the base-clone marker. */
export function isDevBaseClone({ run, dir }: { run: Run; dir: string }): boolean {
  if (!existsSync(join(dir, '.git')) || !statSync(join(dir, '.git')).isDirectory()) return false
  const marked = run('git', ['config', '--local', '--get', DEV_BASE_CONFIG_KEY], dir)
  return marked.status === 0 && marked.output.trim() === 'true'
}

/** A refused or completed preparation of the base clone. */
export type DevBasePreparation =
  | { ok: false; message: string }
  | { ok: true; action: 'created' | 'converted' | 'kept' }

/** A refusal naming what failed, with git's last line. */
const failed = (what: string, result: RunResult): DevBasePreparation => ({
  ok: false,
  message: `${what}${lastLine(result.output) ? `: ${lastLine(result.output)}` : ''}`,
})

/**
 * Makes `dir` the base clone of the repository at `checkout`, which supplies the objects (a local
 * clone hardlinks them) and the `origin` URL:
 *
 *   - missing: cloned, then checked out detached at `<remote>/<branch>`;
 *   - a linked worktree of `checkout` (the old layout): converted in place when it is clean, so
 *     its installed dependencies and build output stay where they are;
 *   - already the base clone: kept, and its guard files are rewritten;
 *   - anything else: refused, and left alone.
 */
export function prepareDevBaseClone({
  run,
  checkout,
  dir,
  remote = 'origin',
  branch = 'main',
}: {
  run: Run
  checkout: string
  dir: string
  remote?: string
  branch?: string
}): DevBasePreparation {
  if (existsSync(dir) && isDevBaseClone({ run, dir })) {
    writeDevBaseGuards(dir)
    return { ok: true, action: 'kept' }
  }

  const url = run('git', ['remote', 'get-url', remote], checkout)
  if (url.status !== 0) return failed(`could not read ${remote} of ${checkout}`, url)

  if (!existsSync(dir)) {
    mkdirSync(dirname(dir), { recursive: true })
    const cloned = run(
      'git',
      ['clone', '--quiet', '--no-checkout', '--single-branch', '--no-tags', checkout, dir],
      dirname(dir)
    )
    if (cloned.status !== 0) return failed(`could not clone ${checkout}`, cloned)
    const set = configureDevBase({ run, dir, url: url.output.trim(), remote, branch })
    if (!set.ok) return set
    // configureDevBase left HEAD detached at the fetched branch; this writes its files.
    const checkedOut = run('git', ['checkout', '--quiet', 'HEAD', '--', '.'], dir)
    if (checkedOut.status !== 0)
      return failed(`could not check out ${remote}/${branch}`, checkedOut)
    return finishDevBase({ run, dir, action: 'created' })
  }

  if (!runHostSync(isWorktreeOfEffect({ run, checkout, dir })))
    return {
      ok: false,
      message: `${dir} exists and is neither the base clone nor a worktree of this repository; move it away or set ADEA_DEV_WORKTREE_PATH`,
    }

  // The old layout: a linked worktree. Only a clean one is converted, and its files stay put:
  // a clone's `.git` replaces the worktree's `.git` file, and the index is rebuilt from the same
  // HEAD, so `git status` reads clean before and after.
  const dirty = run('git', ['status', '--porcelain'], dir)
  if (dirty.status !== 0) return failed(`could not read ${dir}`, dirty)
  const changed = dirty.output
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => line.trim())
  if (changed.length > 0)
    return {
      ok: false,
      message: `${dir} has local changes (${changed.slice(0, 3).join(', ')}); commit or discard them, then try again`,
    }
  const head = run('git', ['rev-parse', 'HEAD'], dir)
  const adminDir = run('git', ['rev-parse', '--absolute-git-dir'], dir)
  if (head.status !== 0 || adminDir.status !== 0) return failed(`could not read ${dir}`, head)

  const staging = `${dir}.base-clone`
  if (existsSync(staging))
    return {
      ok: false,
      message: `${staging} is left from an earlier attempt; remove it and launch again`,
    }
  const cloned = run(
    'git',
    ['clone', '--quiet', '--no-checkout', '--single-branch', '--no-tags', checkout, staging],
    dirname(dir)
  )
  if (cloned.status !== 0) return failed(`could not clone ${checkout}`, cloned)

  const link = join(dir, '.git')
  const linkBody = readFileSync(link, 'utf8')
  rmSync(link)
  try {
    renameSync(join(staging, '.git'), link)
  } catch (error) {
    writeFileSync(link, linkBody, 'utf8')
    rmSync(staging, { recursive: true, force: true })
    return { ok: false, message: `could not move the clone into ${dir}: ${String(error)}` }
  }
  rmSync(staging, { recursive: true, force: true })

  const set = configureDevBase({
    run,
    dir,
    url: url.output.trim(),
    remote,
    branch,
    head: head.output.trim(),
  })
  if (!set.ok) return set
  const indexed = run('git', ['reset', '--quiet'], dir)
  if (indexed.status !== 0) return failed(`could not rebuild the index of ${dir}`, indexed)

  // The checkout no longer needs to know about the worktree it used to have.
  rmSync(adminDir.output.trim(), { recursive: true, force: true })
  run('git', ['worktree', 'prune'], checkout)
  return finishDevBase({ run, dir, action: 'converted' })
}

/**
 * Points a fresh local clone at the real remote, tracking only `<remote>/<branch>`, with HEAD
 * detached (at `head`, or at the fetched branch) and no local branches.
 */
function configureDevBase({
  run,
  dir,
  url,
  remote,
  branch,
  head,
}: {
  run: Run
  dir: string
  url: string
  remote: string
  branch: string
  head?: string
}): DevBasePreparation {
  const steps: (readonly string[])[] = [
    ['remote', 'set-url', remote, url],
    ['config', `remote.${remote}.fetch`, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`],
  ]
  for (const args of steps) {
    const result = run('git', args, dir)
    if (result.status !== 0)
      return { ok: false, message: `git ${args[0]} failed: ${lastLine(result.output)}` }
  }
  // The local clone named the checkout's own branches; none of them belong here.
  const refs = run(
    'git',
    ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes'],
    dir
  )
  const fetched = run('git', ['fetch', '--quiet', remote, branch], dir)
  if (fetched.status !== 0 && head === undefined)
    return { ok: false, message: `fetch failed: ${lastLine(fetched.output)}` }
  const target = head ?? run('git', ['rev-parse', `${remote}/${branch}`], dir).output.trim()
  const detached = run('git', ['update-ref', '--no-deref', 'HEAD', target], dir)
  if (detached.status !== 0)
    return { ok: false, message: `could not detach HEAD: ${lastLine(detached.output)}` }
  for (const ref of refs.output.split('\n').map((line) => line.trim())) {
    if (ref === '' || ref === `refs/remotes/${remote}/${branch}`) continue
    run('git', ['update-ref', '--no-deref', '-d', ref], dir)
  }
  return { ok: true, action: 'kept' }
}

/** Marks the clone and writes the guard files agents read. */
function finishDevBase({
  run,
  dir,
  action,
}: {
  run: Run
  dir: string
  action: 'created' | 'converted'
}): DevBasePreparation {
  const marked = run('git', ['config', DEV_BASE_CONFIG_KEY, 'true'], dir)
  if (marked.status !== 0)
    return { ok: false, message: `could not mark ${dir}: ${lastLine(marked.output)}` }
  writeDevBaseGuards(dir)
  return { ok: true, action }
}

/** Writes the guard files and keeps them out of `git status` through `.git/info/exclude`. */
function writeDevBaseGuards(dir: string): void {
  for (const file of DEV_BASE_GUARD_FILES) writeFileSync(join(dir, file), DEV_BASE_GUARD, 'utf8')
  const exclude = join(dir, '.git', 'info', 'exclude')
  mkdirSync(dirname(exclude), { recursive: true })
  const current = existsSync(exclude) ? readFileSync(exclude, 'utf8') : ''
  const missing = DEV_BASE_GUARD_FILES.map((file) => `/${file}`).filter(
    (line) => !current.split('\n').includes(line)
  )
  if (missing.length > 0)
    writeFileSync(
      exclude,
      `${current}${current === '' || current.endsWith('\n') ? '' : '\n'}${missing.join('\n')}\n`,
      'utf8'
    )
}
