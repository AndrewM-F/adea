// The managed main worktree's update: fast-forward only.
//
// The in-app "Pull latest changes" (apps/desktop/shell/src/dev-pull.ts) still uses these rules:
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
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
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
it to \`origin/main\` on every start. It saves stray edits and detached commits before moving.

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

export const READ_ONLY_MESSAGE =
  'Adea (Dev) is a read-only copy of main. Make changes in your own clone.'

export function strayStamp(date: Date = new Date()): string {
  return date.toISOString().replace(/[-:.]/g, '')
}

const refusingHook = `#!/bin/sh
echo "${READ_ONLY_MESSAGE}" >&2
exit 1
`

/** Protect only the isolated clone, never the developer repository or an old shared worktree. */
export function protectDevBaseClone({
  run,
  worktreePath,
}: {
  run: Run
  worktreePath: string
}): { ok: true } | { ok: false; message: string } {
  if (!isDevBaseClone({ run, dir: worktreePath }))
    return { ok: false, message: `${worktreePath} is not a marked base clone` }
  const hooksPath = join(worktreePath, '.git', 'adea-dev-hooks')
  mkdirSync(hooksPath, { recursive: true })
  for (const hook of ['pre-commit', 'pre-push'])
    writeFileSync(join(hooksPath, hook), refusingHook, { encoding: 'utf8', mode: 0o755 })
  const wired = run('git', ['config', '--local', 'core.hooksPath', hooksPath], worktreePath)
  if (wired.status !== 0)
    return { ok: false, message: `could not install the hooks: ${lastLine(wired.output)}` }
  return { ok: true }
}

/** Stray edits that were set aside: the patch, its file list and the stash that holds them. */
export type StrayEdits = { patch: string; files: string; stash: string; count: number }

/** A refused or failed refresh, and a completed one with what it set aside on the way. */
export type DevBaseRefresh =
  | { ok: false; message: string }
  | {
      ok: true
      from: string
      to: string
      commits: number
      message: string
      stray?: StrayEdits
      /** The backup ref made for commits that existed nowhere else. */
      backup?: string
      /** HEAD held commits not on the target, so the checkout was reset rather than merged. */
      diverged?: boolean
      /** A branch that was checked out here; it was left where it was and HEAD detached. */
      branchLeft?: string
    }

/** `-c` options that give git an identity when the machine has none, for the stash commit. */
function identityFallback(run: Run, worktreePath: string): string[] {
  const name = run('git', ['config', 'user.name'], worktreePath).output.trim()
  const email = run('git', ['config', 'user.email'], worktreePath).output.trim()
  return [
    ...(name ? [] : ['-c', 'user.name=Adea (Dev) launcher']),
    ...(email ? [] : ['-c', 'user.email=adea-dev@localhost']),
  ]
}

/**
 * Saves every local change in `worktreePath` as a patch under `strayDir` and then stashes it, so
 * the checkout is clean and nothing is lost. Fails, naming the patch, when the stash does not.
 */
function setAsideStrayEdits({
  run,
  worktreePath,
  strayDir,
  stamp,
  changed,
}: {
  run: Run
  worktreePath: string
  strayDir: string
  stamp: string
  changed: readonly string[]
}): { ok: true; stray: StrayEdits } | { ok: false; message: string } {
  mkdirSync(strayDir, { recursive: true })
  const canonical = realpathSync(strayDir)
  const location = relative(realpathSync(worktreePath), canonical)
  if (!isAbsolute(location) && location !== '..' && !location.startsWith(`..${sep}`))
    return { ok: false, message: 'Recovery storage must be outside the Dev checkout' }
  const recovery = mkdtempSync(join(canonical, `${stamp}-`))
  const patch = join(recovery, 'changes.patch')
  const files = join(recovery, 'changes.files')
  writeFileSync(files, `${changed.join('\n')}\n`, 'utf8')

  // Tracked changes, staged and unstaged, against HEAD; git writes the bytes itself, so binary and
  // non-UTF-8 content reach the patch unchanged.
  const tracked = run('git', ['diff', '--binary', `--output=${patch}`, 'HEAD'], worktreePath)
  if (tracked.status !== 0)
    return { ok: false, message: `could not save the local changes: ${lastLine(tracked.output)}` }

  // Untracked files, as new-file diffs appended to the same patch (`git apply` takes both).
  const untracked = run('git', ['ls-files', '--others', '--exclude-standard', '-z'], worktreePath)
  if (untracked.status !== 0)
    return { ok: false, message: `could not list untracked changes: ${lastLine(untracked.output)}` }
  const parts = [readFileSync(patch)]
  const piece = `${patch}.part`
  for (const file of untracked.output.split('\0').filter((name) => name !== '')) {
    rmSync(piece, { force: true })
    const added = run(
      'git',
      ['diff', '--binary', '--no-index', `--output=${piece}`, '--', '/dev/null', file],
      worktreePath
    )
    // --no-index exits 1 when the files differ, which is the expected case here.
    if (added.status !== 0 && added.status !== 1)
      return { ok: false, message: `could not save ${file}: ${lastLine(added.output)}` }
    if (existsSync(piece)) parts.push(readFileSync(piece))
  }
  rmSync(piece, { force: true })
  writeFileSync(patch, Buffer.concat(parts))

  const stash = `adea-dev stray edits ${recovery.slice(canonical.length + 1)}`
  const stashed = run(
    'git',
    [...identityFallback(run, worktreePath), 'stash', 'push', '--include-untracked', '-m', stash],
    worktreePath
  )
  if (stashed.status !== 0)
    return {
      ok: false,
      message: `could not stash the local changes (saved in ${patch}): ${lastLine(stashed.output)}`,
    }
  const after = run('git', ['status', '--porcelain'], worktreePath)
  if (after.status !== 0 || after.output.trim() !== '')
    return {
      ok: false,
      message: `${worktreePath} still has local changes after stashing them (saved in ${patch})`,
    }
  return { ok: true, stray: { patch, files, stash, count: changed.length } }
}

/** What trusting the base clone's mise config did: nothing to trust, no mise, or trusted. */
export type DevBaseMiseTrust =
  | Readonly<{ ok: true; trusted: boolean }>
  | Readonly<{ ok: false; message: string }>

/**
 * Trusts the base clone's own `.mise.toml` with mise, so the install and build steps it runs next
 * can start. Every `bun` and `node` on a mise machine is a shim, and a shim refuses to run in a
 * directory whose config file mise has not trusted: a fast-forward that changed `.mise.toml` made
 * the launch fail with "Config files in ... .mise.toml are not trusted" (Dec 20 omarchy run). The
 * clone only ever holds `origin/main`, so its config is the repository's own. It runs on every
 * launch, since a launch that failed after the fast-forward leaves nothing to fast-forward the
 * next time. Only that one file is trusted, never a parent directory. A machine without mise, or a
 * checkout without the file, needs nothing.
 */
export function trustDevBaseMise({
  run,
  worktreePath,
  exists = existsSync,
}: {
  run: Run
  worktreePath: string
  exists?: (path: string) => boolean
}): DevBaseMiseTrust {
  const config = join(worktreePath, '.mise.toml')
  if (!exists(config)) return { ok: true, trusted: false }
  const trusted = run('mise', ['trust', config], worktreePath)
  // A spawn that never started (no mise on PATH) has no status: nothing here runs through mise.
  if (trusted.status === null) return { ok: true, trusted: false }
  if (trusted.status !== 0)
    return {
      ok: false,
      message: `mise could not trust ${config}${lastLine(trusted.output) ? `: ${lastLine(trusted.output)}` : ''}. Run \`mise trust ${config}\` and launch again`,
    }
  return { ok: true, trusted: true }
}

/**
 * Brings the base clone at `worktreePath` to `<remote>/<branch>` whatever was left in it:
 * local changes are saved to a private directory under `strayDir` and stashed, a checked-out branch is left
 * where it is and HEAD detached, commits not on the target that no ref holds get
 * `refs/adea-dev/backup/<stamp>` before moving the detached checkout. The marker is required.
 */
export function refreshDevBaseClone({
  run,
  worktreePath,
  strayDir,
  stamp = strayStamp(),
  remote = 'origin',
  branch = 'main',
}: {
  run: Run
  worktreePath: string
  strayDir: string
  stamp?: string
  remote?: string
  branch?: string
}): DevBaseRefresh {
  if (!isDevBaseClone({ run, dir: worktreePath }))
    return { ok: false, message: `${worktreePath} is not a marked base clone` }
  const target = `${remote}/${branch}`

  const dirty = run('git', ['status', '--porcelain', '--untracked-files=all'], worktreePath)
  if (dirty.status !== 0)
    return {
      ok: false,
      message: `Could not read ${worktreePath}${lastLine(dirty.output) ? `: ${lastLine(dirty.output)}` : '.'}`,
    }
  const changed = dirty.output.split('\n').filter((line) => line.trim() !== '')
  const fetched = run('git', ['fetch', '--prune', remote, branch], worktreePath)
  if (fetched.status !== 0)
    return { ok: false, message: `fetch failed: ${lastLine(fetched.output)}` }

  let stray: StrayEdits | undefined
  if (changed.length > 0) {
    const saved = setAsideStrayEdits({ run, worktreePath, strayDir, stamp, changed })
    if (!saved.ok) return saved
    stray = saved.stray
  }

  // A branch checked out here (another agent switched to its own branch and committed, say) is
  // someone's real work: never reset it. Detach instead, so only this checkout's HEAD moves and
  // the branch keeps pointing where it did.
  let branchLeft: string | undefined
  const symbolic = run('git', ['symbolic-ref', '-q', '--short', 'HEAD'], worktreePath)
  if (symbolic.status !== 0 && symbolic.status !== 1)
    return { ok: false, message: `could not read the current branch: ${lastLine(symbolic.output)}` }
  if (symbolic.status === 0) {
    branchLeft = symbolic.output.trim()
    const detached = run(
      'git',
      ['checkout', '--quiet', '--no-overwrite-ignore', '--detach'],
      worktreePath
    )
    if (detached.status !== 0)
      return { ok: false, message: `could not detach HEAD: ${lastLine(detached.output)}` }
  }

  const head = run('git', ['rev-parse', '--verify', 'HEAD'], worktreePath)
  if (head.status !== 0)
    return { ok: false, message: `could not read HEAD: ${lastLine(head.output)}` }
  const from = head.output.trim()
  let backup: string | undefined
  const diverged =
    run('git', ['merge-base', '--is-ancestor', 'HEAD', target], worktreePath).status !== 0
  if (diverged) {
    // Commits a branch, remote branch, tag or earlier backup already holds are safe as they are;
    // only commits that exist nowhere else get a backup ref.
    const held = run(
      'git',
      [
        'for-each-ref',
        '--contains',
        'HEAD',
        '--count=1',
        '--format=%(refname)',
        'refs/heads',
        'refs/remotes',
        'refs/tags',
        'refs/adea-dev',
      ],
      worktreePath
    )
    if (held.status !== 0 || held.output.trim() === '') {
      backup = `refs/adea-dev/backup/${stamp}`
      const kept = run('git', ['update-ref', backup, from, '0'.repeat(from.length)], worktreePath)
      if (kept.status !== 0)
        return {
          ok: false,
          message: `could not back up the local commits: ${lastLine(kept.output)}; nothing was moved`,
        }
    }
  }
  // Never force checkout or overwrite ignored output if the target now tracks its path.
  const moved = run(
    'git',
    ['checkout', '--quiet', '--no-overwrite-ignore', '--detach', target],
    worktreePath
  )
  if (moved.status !== 0)
    return { ok: false, message: `could not move to ${target}: ${lastLine(moved.output)}` }
  const to = run('git', ['rev-parse', 'HEAD'], worktreePath).output.trim()
  const counted = run('git', ['rev-list', '--count', `${from}..${to}`], worktreePath)
  const commits = Number.parseInt(counted.output.trim(), 10) || 0
  const message = diverged
    ? `moved detached HEAD from ${from.slice(0, 7)} to ${target} (${to.slice(0, 7)})`
    : commits === 0
      ? `already at ${target} (${to.slice(0, 7)})`
      : `moved ${from.slice(0, 7)}..${to.slice(0, 7)} (${commits} commit(s))`
  return {
    ok: true,
    from,
    to,
    commits,
    message,
    ...(stray ? { stray } : {}),
    ...(backup ? { backup } : {}),
    ...(branchLeft ? { branchLeft } : {}),
    ...(diverged ? { diverged } : {}),
  }
}
