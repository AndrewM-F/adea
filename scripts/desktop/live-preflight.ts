// Preflight for the live developer app (Adea (Dev)).
//
// The app runs the checkout, so it is only as current as the GitButler workspace under it.
// The framework's workspace follower already re-pulls every few minutes and restarts on
// dependency changes, but it cannot see two things this module fixes before the first build:
//
//  1. `but pull` does not fetch when the target branch has no upstream. A checkout whose
//     `main` tracks nothing therefore never learns that origin/main moved: the follower
//     reports "current" forever and the app quietly builds week-old code.
//  2. A previous instance that died without shutting down leaves its per-shell helpers (for
//     example `herdr-core connect`, pi-host, Electrobun's launcher) holding the lease and web
//     data; reap them while leaving durable `herdr-core serve` / `herdr-core hold` processes
//     untouched so running terminals and agents survive restarts.
//     and CEF where the build bundles it) reparented to launchd. The next launch then never becomes the instance owner.
//
// Everything here is a small, testable decision plus a thin command runner; the caller
// decides what to do with the results.
//
// The checkout's file, process and command IO runs on Effect here, in the host tooling; the
// desktop file (apps/desktop/scripts/live-preflight.ts) re-exports these names unchanged.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Effect } from 'effect'
import { isLauncherProcess } from '../../apps/desktop/scripts/live-launcher.ts'
import { HostOperationFailure, hostSync, runHostSync } from '../tooling/host-effect.ts'

/** What a command runner reports: its exit status and the output both streams produced. */
export type RunResult = { status: number | null; output: string }

/** Runs a command to completion; every caller wants a status and the output. */
export type Run = (command: string, args: readonly string[], cwd: string) => RunResult

/**
 * The runner's command line, in whatever extension the checkout or a pinned worktree has: both
 * are live instances, and a second launch must never race either.
 */
const RUNNER_COMMAND = /apps\/desktop\/scripts\/live(-main)?[.](?:mjs|ts)/

/** Runs a command to completion and reports its status and output. */
export const defaultRunEffect = (
  command: string,
  args: readonly string[],
  cwd: string
): Effect.Effect<RunResult, HostOperationFailure> =>
  hostSync(() => spawnSync(command, args, { cwd, encoding: 'utf8', timeout: 120_000 })).pipe(
    Effect.map((result) => ({
      status: result.status,
      output: `${result.stdout ?? ''}${result.stderr ?? ''}`,
    }))
  )

/** Runs a command and returns its status and output; tests substitute their own. */
export const defaultRun: Run = (command, args, cwd) =>
  runHostSync(defaultRunEffect(command, args, cwd))

export type TargetTracking = { tracked: false } | { tracked: true; upstream: string }

/**
 * Whether the target branch has an upstream to fetch from.
 *
 * `git rev-parse --abbrev-ref <branch>@{upstream}` fails on an untracked branch, which is
 * exactly the state that blinds `but pull`.
 */
export function targetTracking({
  run,
  checkout,
  branch = 'main',
}: {
  run: Run
  checkout: string
  branch?: string
}): TargetTracking {
  const result = run('git', ['rev-parse', '--abbrev-ref', `${branch}@{upstream}`], checkout)
  if (result.status !== 0) return { tracked: false }
  const upstream = (result.output ?? '').trim()
  return upstream ? { tracked: true, upstream } : { tracked: false }
}

export type TargetTrackingChange = { changed: boolean; upstream?: string }

/**
 * Gives the target branch its upstream when it has none, so `but pull` can fetch.
 *
 * Returns whether the tracking was set. Removing tracking is never done: a checkout that
 * tracks something unexpected is left alone.
 */
export function ensureTargetTracking({
  run,
  checkout,
  branch = 'main',
  remote = 'origin',
  log = () => {},
}: {
  run: Run
  checkout: string
  branch?: string
  remote?: string
  log?: (line: string) => void
}): TargetTrackingChange {
  const tracking = targetTracking({ run, checkout, branch })
  if (tracking.tracked) return { changed: false, upstream: tracking.upstream }

  const set = run('git', ['branch', '--set-upstream-to', `${remote}/${branch}`, branch], checkout)
  if (set.status !== 0) {
    const output = (set.output ?? '').trim().split('\n').slice(-1)[0] ?? 'unknown error'
    log(
      `desktop live: ${branch} tracks no upstream and could not be pointed at ${remote}/${branch} (${output})`
    )
    return { changed: false }
  }
  log(`desktop live: ${branch} now tracks ${remote}/${branch} (this is what lets but pull fetch)`)
  return { changed: true, upstream: `${remote}/${branch}` }
}

export type WorkspaceUpdate = { applied: boolean; checkOutput: string; output: string }

/**
 * Brings the workspace to the target branch, for a launch that has not spawned children.
 *
 * `but pull` is a no-op when current, so it is always safe to run here; the follower in
 * app-framework does the same thing while the app is up.
 */
export function updateWorkspace({
  run,
  checkout,
  log = () => {},
}: {
  run: Run
  checkout: string
  log?: (line: string) => void
}): WorkspaceUpdate {
  const check = run('but', ['pull', '--check'], checkout)
  const pull = run('but', ['pull'], checkout)
  const applied = pull.status === 0
  if (applied) {
    const detail = (pull.output ?? '').trim()
    log(
      detail === ''
        ? 'desktop live: workspace already at the target branch'
        : 'desktop live: workspace updated to the target branch'
    )
  } else {
    const reason = (pull.output ?? '').trim().split('\n')[0] ?? 'but pull failed'
    log(`desktop live: could not update the workspace (${reason}); building what is checked out`)
  }
  return { applied, checkOutput: (check.output ?? '').trim(), output: (pull.output ?? '').trim() }
}

/** One row of `ps -Ao pid=,ppid=,command=`. */
export type ProcessRow = { pid: number; ppid: number; command: string }

/** One row of `ps -Ao pid=,ppid=,command=`. */
export function parseProcessTable(text: string): ProcessRow[] {
  const rows: ProcessRow[] = []
  for (const line of (text ?? '').split('\n')) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/)
    if (!match) continue
    rows.push({ pid: Number(match[1]), ppid: Number(match[2]), command: match[3] })
  }
  return rows
}

const DURABLE_HERDR_PROCESS = /\bherdr-core(?:\.exe)?"?\s+(?:serve|hold)(?:\s|$)/

/**
 * Herdr Core's daemon (`serve`) and PTY holder (`hold`) intentionally outlive the desktop shell
 * so running agents and terminals survive restarts (`shell/src/herdr-core/host.ts`). Only the
 * per-shell `herdr-core connect` helper belongs to one shell instance and may be reaped.
 */
export function isDurableHerdrProcess(command: string): boolean {
  return DURABLE_HERDR_PROCESS.test(command)
}

/**
 * Processes left behind by a dead instance.
 *
 * The shell is spawned detached so it can restart without the launcher, which means it outlives a
 * launcher that was killed outright (a closed terminal, a test harness). The runner (`live.ts`) is
 * the thing that owns an instance: with no runner alive, everything the bundle is running is stale,
 * helpers and shell alike, and a new launch has to reap it or it can never become the owner.
 * Durable `herdr-core serve` and `herdr-core hold` processes are never reaped.
 */
export function staleInstancePids(
  rows: readonly ProcessRow[],
  { bundleFragment = 'Adea (Dev).app' }: { bundleFragment?: string } = {}
): number[] {
  const inBundle = rows.filter(
    (row) =>
      row.command.includes(bundleFragment) &&
      !isLauncherProcess(row.command) &&
      !isDurableHerdrProcess(row.command)
  )
  const runnerAlive = rows.some((row) => RUNNER_COMMAND.test(row.command))
  if (runnerAlive) return []
  return inBundle.map((row) => row.pid)
}

type ReapOptions = {
  pids: readonly number[]
  kill?: (pid: number, signal: NodeJS.Signals) => unknown
  log?: (line: string) => void
}

/** Signals each pid; a pid that cannot be stopped is logged and skipped, never a failure. */
export const reapProcessesEffect = ({
  pids,
  kill = process.kill.bind(process),
  log = () => {},
}: ReapOptions): Effect.Effect<number[]> =>
  Effect.gen(function* () {
    const killed: number[] = []
    for (const pid of pids) {
      const stopped = yield* hostSync(() => kill(pid, 'SIGTERM')).pipe(
        Effect.as(true),
        Effect.catch((failure) =>
          Effect.sync(() => {
            const code = (failure.original as NodeJS.ErrnoException).code
            if (code !== 'ESRCH') log(`desktop live: could not stop stale helper ${pid} (${code})`)
            return false
          })
        )
      )
      if (stopped) killed.push(pid)
    }
    if (killed.length)
      log(`desktop live: stopped ${killed.length} helper(s) left by a dead instance`)
    return killed
  })

/** Kills the given pids, logging what happened; returns the pids that were signalled. */
export function reapProcesses(options: ReapOptions): number[] {
  return runHostSync(reapProcessesEffect(options))
}

/** Whether a healthy instance is running (its shell process exists). */
export function liveInstanceRunning({
  run,
  checkout,
  selfPid = process.pid,
  parentPid = process.ppid,
}: {
  run: Run
  checkout: string
  selfPid?: number
  parentPid?: number
}): boolean {
  const result = run('ps', ['-Ao', 'pid=,ppid=,command='], checkout)
  if (result.status !== 0) return false
  // A runner owns the instance, whether or not its shell exists yet: it holds the ports, the window's
  // web data and the lease, and a second one would race it. The launcher wrapper that started this
  // runner (live-main.ts) matches the same pattern, so it is not another instance: counting it would
  // make every launch through the wrapper exit as "already running".
  return parseProcessTable(result.output).some(
    (row) => row.pid !== selfPid && row.pid !== parentPid && RUNNER_COMMAND.test(row.command)
  )
}

/**
 * Every pid running from the developer app bundle, live or not.
 *
 * The launcher's own exit uses this: by then "leave a healthy instance alone" no longer applies, and
 * a shell or helper that outlives the launcher holds the lease and the window's web data.
 */
export function bundlePids({
  run,
  checkout,
  bundleFragment = 'Adea (Dev).app',
}: {
  run: Run
  checkout: string
  bundleFragment?: string
}): number[] {
  const result = run('ps', ['-Ao', 'pid=,ppid=,command='], checkout)
  if (result.status !== 0) return []
  // The launcher app has the same name: its applet and supervisor are not the bundle's, and the
  // runner's exit reap must not kill the supervisor that is about to start it again.
  return parseProcessTable(result.output)
    .filter(
      (row) =>
        row.command.includes(bundleFragment) &&
        !isLauncherProcess(row.command) &&
        !isDurableHerdrProcess(row.command)
    )
    .map((row) => row.pid)
}

/** The pids of the developer app bundle currently running, from a live `ps` snapshot. */
export function devBundlePids({
  run,
  checkout,
  bundleFragment = 'Adea (Dev).app',
}: {
  run: Run
  checkout: string
  bundleFragment?: string
}): number[] {
  const result = run('ps', ['-Ao', 'pid=,ppid=,command='], checkout)
  if (result.status !== 0) return []
  return staleInstancePids(parseProcessTable(result.output), { bundleFragment })
}

/** Where a lockfile's install state reached this process: nothing installed, a marker, or a stat. */
export type LockfileSource = 'no-lockfile' | 'marker' | 'mtime' | 'not-installed'

export type LockfileState = {
  changed: boolean
  hash?: string | undefined
  source: LockfileSource
}

export type LockfileStateOptions = {
  lockfilePath: string
  markerPath: string
  nodeModulesPath?: string | undefined
  /** Reads bytes for the hash, and the marker's text when it is asked for one. */
  read?: (path: string, encoding?: 'utf8') => string | Buffer
  exists?: (path: string) => boolean
  stat?: (path: string) => { mtimeMs: number }
}

/**
 * Whether the lockfile differs from the one this checkout last installed.
 *
 * The marker lives beside the app's data folder so a fresh clone installs once and every
 * later launch compares hashes instead of reinstalling blindly.
 */
export const lockfileStateEffect = ({
  lockfilePath,
  markerPath,
  nodeModulesPath,
  read = (path: string) => readFileSync(path),
  exists = existsSync,
  stat = statSync,
}: LockfileStateOptions): Effect.Effect<LockfileState, HostOperationFailure> =>
  Effect.gen(function* () {
    if (!(yield* hostSync(() => exists(lockfilePath))))
      return { changed: false, hash: undefined, source: 'no-lockfile' } as const
    const bytes = yield* hostSync(() => read(lockfilePath))
    const hash = createHash('sha256').update(bytes).digest('hex')

    const marker = (yield* hostSync(() => exists(markerPath)))
      ? yield* hostSync(() => read(markerPath, 'utf8'))
      : undefined
    const previous = marker === undefined ? undefined : String(marker).trim()
    if (previous) return { changed: previous !== hash, hash, source: 'marker' } as const

    // No marker yet (first launch with this check, or a fresh clone): compare the install
    // time bun records in node_modules/.bun with the lockfile, rather than guessing.
    const installStamp = nodeModulesPath ? `${nodeModulesPath}/.bun` : undefined
    if (installStamp && (yield* hostSync(() => exists(installStamp)))) {
      const lockTime = (yield* hostSync(() => stat(lockfilePath))).mtimeMs
      const installedTime = (yield* hostSync(() => stat(installStamp))).mtimeMs
      return { changed: lockTime > installedTime, hash, source: 'mtime' } as const
    }
    return { changed: true, hash, source: 'not-installed' } as const
  })

/** Whether the lockfile differs from the one this checkout last installed. */
export function lockfileState(options: LockfileStateOptions): LockfileState {
  return runHostSync(lockfileStateEffect(options))
}

/** One dependency whose installed version disagrees with an exact `overrides` pin. */
export type OverrideDrift = { name: string; pinned: string; installed: string }

/**
 * Dependencies whose installed version differs from an exact pin in package.json's `overrides`.
 *
 * bun does not repair a stray real directory in node_modules: an install from an older lockfile
 * leaves one behind, `bun install` then reports "no changes", and the mismatched package wins
 * module resolution. That is how a zod 4.3.6 directory shadowed the pinned 4.6.7 and killed the
 * dev server's `zod/compile` resolution. Range pins are skipped, and a package that is not
 * hoisted to the root is not checked (its own copy is the nested one).
 */
export function overrideDrift({
  overrides,
  installedVersion,
}: {
  overrides?: Readonly<Record<string, string>> | undefined
  installedVersion: (name: string) => string | undefined
}): OverrideDrift[] {
  const drift: OverrideDrift[] = []
  for (const [name, pinned] of Object.entries(overrides ?? {})) {
    if (!/^\d+\.\d+\.\d+$/.test(pinned)) continue
    const installed = installedVersion(name)
    if (installed && installed !== pinned) drift.push({ name, pinned, installed })
  }
  return drift
}

/** The managed main worktree as `desktop:doctor` reports it. */
export type MainWorktreeState =
  | { exists: false }
  | { exists: true; readable: false; detail: string }
  | {
      exists: true
      readable: true
      head: string
      dirty: boolean
      behind: number
      ahead: number
    }

/**
 * The managed main worktree's state, for `desktop:doctor`: whether it exists, whether it has
 * local edits, and how far it is behind `origin/main` (`desktop:main` fast-forwards it on launch).
 */
export const mainWorktreeStateEffect = ({
  run,
  worktreePath,
  target = 'origin/main',
}: MainWorktreeStateOptions): Effect.Effect<MainWorktreeState, HostOperationFailure> =>
  Effect.gen(function* () {
    if (!(yield* hostSync(() => existsSync(worktreePath)))) return { exists: false } as const
    return worktreeStateFrom({ run, worktreePath, target })
  })

type MainWorktreeStateOptions = { run: Run; worktreePath: string; target?: string }

/** The managed main worktree's state, for `desktop:doctor`. */
export function mainWorktreeState(options: MainWorktreeStateOptions): MainWorktreeState {
  return runHostSync(mainWorktreeStateEffect(options))
}

/** The state of a worktree that exists, read through the injected runner. */
function worktreeStateFrom({
  run,
  worktreePath,
  target,
}: {
  run: Run
  worktreePath: string
  target: string
}): MainWorktreeState {
  const head = run('git', ['rev-parse', '--short', 'HEAD'], worktreePath)
  if (head.status !== 0) return { exists: true, readable: false, detail: head.output.trim() }
  const dirty = run('git', ['status', '--porcelain'], worktreePath)
  const behind = run('git', ['rev-list', '--count', `HEAD..${target}`], worktreePath)
  const ahead = run('git', ['rev-list', '--count', `${target}..HEAD`], worktreePath)
  return {
    exists: true,
    readable: true,
    head: head.output.trim(),
    dirty: dirty.status === 0 && dirty.output.trim() !== '',
    behind: Number.parseInt(behind.output.trim(), 10) || 0,
    ahead: Number.parseInt(ahead.output.trim(), 10) || 0,
  }
}

/** One syntax error in a file the checkout changed. */
export type ChangedFileProblem = { file: string; line: number; message: string }

/**
 * The checkout's own syntax errors, from the files that differ from the target branch.
 *
 * A merge that kept both sides of a conflict leaves duplicate declarations and mismatched JSX. Vite
 * then dies on its first Babel parse, or (worse) exhausts its heap retrying, minutes after the
 * launch looks healthy. oxlint parses the same files in about a second, so the launcher can refuse
 * to start instead of failing obscurely: only syntax-level errors count, never style rules.
 */
export function changedFileProblems({
  run,
  checkout,
  limit = 200,
}: {
  run: Run
  checkout: string
  limit?: number
}): ChangedFileProblem[] {
  const diff = run(
    'git',
    ['diff', '--name-only', '--diff-filter=ACM', 'origin/main', '--'],
    checkout
  )
  if (diff.status !== 0) return []
  const files = (diff.output ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /\.(c|m)?(t|j)sx?$/.test(line))
    .slice(0, limit)
  if (files.length === 0) return []
  const lint = run('bun', ['lint', '--no-script', '--deny-warnings', ...files], checkout)
  const problems: ChangedFileProblem[] = []
  for (const raw of (lint.output ?? '').split('\n')) {
    const line = raw.replace(/^.*?oxlint\s*/, '').trim()
    const match = /^([^\s:][^:]*):(\d+):(\d+): (?:error|Error)\s*(.*)$/.exec(line)
    if (!match) continue
    const [, file, row, , message] = match
    if (
      !/already been declared|Expected corresponding|Unexpected token|Unexpected character|Parse error|SyntaxError|Unterminated/i.test(
        message
      )
    )
      continue
    problems.push({ file, line: Number(row), message: message.replace(/^:\s*/, '').trim() })
  }
  return problems
}

/**
 * The marker that records what this checkout last installed.
 *
 * It is per checkout, not per app: the workspace and the managed main worktree have different
 * lockfiles, and a marker shared between them makes each launch look stale (and `desktop:doctor`
 * report an install that is not needed).
 */
export function lockMarkerPath({
  dataDir,
  checkout,
}: {
  dataDir: string
  checkout: string
}): string {
  const name = createHash('sha256').update(checkout).digest('hex').slice(0, 12)
  return join(dataDir, `installed-lockfile-${name}.sha256`)
}

type RecordLockfileOptions = {
  markerPath: string
  hash?: string | undefined
  write?: (path: string, data: string, encoding?: 'utf8') => void
}

/** Writes the installed lockfile hash to the marker; succeeds with whether it wrote. */
export const recordLockfileEffect = ({
  markerPath,
  hash,
  write = writeFileSync,
}: RecordLockfileOptions): Effect.Effect<boolean, HostOperationFailure> =>
  hash
    ? hostSync(() => write(markerPath, `${hash}\n`, 'utf8')).pipe(Effect.as(true))
    : Effect.succeed(false)

/** Records the installed lockfile hash; returns whether it wrote. */
export function recordLockfile(options: RecordLockfileOptions): boolean {
  return runHostSync(recordLockfileEffect(options))
}

/** What one preflight pass decided, for the caller's log and the doctor command. */
export type PreflightSummary = {
  alreadyRunning: boolean
  tracking: { tracked?: boolean; changed: boolean; upstream?: string }
  workspace: { applied: boolean }
  reaped: number[]
  lockfile: { changed: boolean }
}

type PreflightOptions = {
  run: Run
  checkout: string
  dataDir: string
  log?: (line: string) => void
  kill?: (pid: number, signal: NodeJS.Signals) => unknown
  followWorkspaceTarget?: boolean
  installArgs?: readonly string[]
}

/**
 * Runs the whole preflight in the order that matters: tracking first (or the pull below
 * cannot fetch), then the workspace, then stale helpers, then dependencies.
 *
 * Succeeds with a summary the caller can log and the doctor command can print.
 */
export const runPreflightEffect = ({
  run,
  checkout,
  dataDir,
  log = () => {},
  kill = process.kill.bind(process),
  followWorkspaceTarget = true,
  installArgs = ['install'],
}: PreflightOptions): Effect.Effect<PreflightSummary, HostOperationFailure> =>
  Effect.gen(function* () {
    // A healthy instance owns the ports, the window's web data and the lease. A second launch must not
    // pull, reinstall or reap beneath it, and must not start a competing Vite and shell: that is
    // how one window ends up half-working while another is still starting.
    if (liveInstanceRunning({ run, checkout })) {
      return {
        alreadyRunning: true,
        tracking: { tracked: true, changed: false },
        workspace: { applied: false },
        reaped: [],
        lockfile: { changed: false },
      }
    }

    // A checkout that is not the GitButler workspace must leave it alone: `but` resolves to the
    // repository's workspace even from inside a plain worktree, so a pull here would move the
    // branches the other checkout is working on. live-main.ts refreshes that worktree itself.
    const tracking = followWorkspaceTarget
      ? ensureTargetTracking({ run, checkout, log })
      : { tracked: true, changed: false }
    const workspace = followWorkspaceTarget
      ? updateWorkspace({ run, checkout, log })
      : { applied: false }

    const pids = devBundlePids({ run, checkout })
    const reaped = pids.length ? yield* reapProcessesEffect({ pids, kill, log }) : []

    const lockfilePath = join(checkout, 'bun.lock')
    const markerPath = lockMarkerPath({ dataDir, checkout })
    const lockfile = yield* lockfileStateEffect({
      lockfilePath,
      markerPath,
      nodeModulesPath: join(checkout, 'node_modules'),
    })
    if (lockfile.changed) {
      log('desktop live: dependencies changed since the last launch; installing')
      const install = run('bun', installArgs, checkout)
      if (install.status === 0) yield* recordLockfileEffect({ markerPath, hash: lockfile.hash })
      else log('desktop live: dependency installation failed; the app may not build')
    } else if (lockfile.hash) {
      // Already current: record the hash so later launches compare markers rather than
      // modification times.
      yield* recordLockfileEffect({ markerPath, hash: lockfile.hash })
    }

    return {
      alreadyRunning: false,
      tracking,
      workspace,
      reaped,
      lockfile: { changed: lockfile.changed },
    }
  })

/**
 * Runs the whole preflight in the order that matters: tracking first (or the pull below
 * cannot fetch), then the workspace, then stale helpers, then dependencies.
 *
 * Returns a summary the caller can log and the doctor command can print.
 */
export function runPreflight(options: PreflightOptions): PreflightSummary {
  return runHostSync(runPreflightEffect(options))
}
