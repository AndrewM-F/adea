// Preflight for the live developer app (Adea (Dev)).
//
// The app runs the checkout, so it is only as current as the GitButler workspace under it.
// The framework's workspace follower already re-pulls every few minutes and restarts on
// dependency changes, but it cannot see two things this module fixes before the first build:
//
//  1. `but pull` does not fetch when the target branch has no upstream. A checkout whose
//     `main` tracks nothing therefore never learns that origin/main moved: the follower
//     reports "current" forever and the app quietly builds week-old code.
//  2. A previous instance that died without shutting down leaves its helpers (herdr-core,
//     CEF) reparented to launchd. The next launch then never becomes the instance owner.
//
// Everything here is a small, testable decision plus a thin command runner; the caller
// decides what to do with the results.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** Runs a command and returns its status and output; tests substitute their own. */
export const defaultRun = (command, args, cwd) => {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', timeout: 120_000 })
  return { status: result.status, output: `${result.stdout ?? ''}${result.stderr ?? ''}` }
}

/**
 * Whether the target branch has an upstream to fetch from.
 *
 * `git rev-parse --abbrev-ref <branch>@{upstream}` fails on an untracked branch, which is
 * exactly the state that blinds `but pull`.
 */
export function targetTracking({ run, checkout, branch = 'main' }) {
  const result = run('git', ['rev-parse', '--abbrev-ref', `${branch}@{upstream}`], checkout)
  if (result.status !== 0) return { tracked: false }
  const upstream = (result.output ?? '').trim()
  return upstream ? { tracked: true, upstream } : { tracked: false }
}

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
}) {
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

/**
 * Brings the workspace to the target branch, for a launch that has not spawned children.
 *
 * `but pull` is a no-op when current, so it is always safe to run here; the follower in
 * app-framework does the same thing while the app is up.
 */
export function updateWorkspace({ run, checkout, log = () => {} }) {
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
export function parseProcessTable(text) {
  const rows = []
  for (const line of (text ?? '').split('\n')) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/)
    if (!match) continue
    rows.push({ pid: Number(match[1]), ppid: Number(match[2]), command: match[3] })
  }
  return rows
}

/**
 * Helpers left behind by a dead instance: processes running from the developer app bundle
 * whose parent (launchd) is not the app itself.
 *
 * A live instance is recognised by its shell (`Contents/MacOS/bun …/Resources/main.js`) —
 * when one is running, nothing is reaped, so a healthy instance is never disturbed.
 */
export function staleInstancePids(rows, { bundleFragment = 'Adea (Dev).app' } = {}) {
  const inBundle = rows.filter((row) => row.command.includes(bundleFragment))
  const liveMain = inBundle.some((row) =>
    /Contents\/MacOS\/bun\b.*Resources\/main\.js/.test(row.command)
  )
  if (liveMain) return []
  // Anything else from the bundle belongs to an instance that no longer has a shell.
  return inBundle.map((row) => row.pid)
}

/** Kills the given pids, logging what happened; returns the pids that were signalled. */
export function reapProcesses({ pids, kill = process.kill.bind(process), log = () => {} }) {
  const killed = []
  for (const pid of pids) {
    try {
      kill(pid, 'SIGTERM')
      killed.push(pid)
    } catch (error) {
      if (error.code !== 'ESRCH')
        log(`desktop live: could not stop stale helper ${pid} (${error.code})`)
    }
  }
  if (killed.length) log(`desktop live: stopped ${killed.length} helper(s) left by a dead instance`)
  return killed
}

/** Whether a healthy instance is running (its shell process exists). */
export function liveInstanceRunning({ run, checkout, bundleFragment = 'Adea (Dev).app' }) {
  const result = run('ps', ['-Ao', 'pid=,ppid=,command='], checkout)
  if (result.status !== 0) return false
  return parseProcessTable(result.output).some(
    (row) =>
      row.command.includes(bundleFragment) &&
      /Contents\/MacOS\/bun\b.*Resources\/main\.js/.test(row.command)
  )
}

/** The pids of the developer app bundle currently running, from a live `ps` snapshot. */
export function devBundlePids({ run, checkout, bundleFragment = 'Adea (Dev).app' }) {
  const result = run('ps', ['-Ao', 'pid=,ppid=,command='], checkout)
  if (result.status !== 0) return []
  return staleInstancePids(parseProcessTable(result.output), { bundleFragment })
}

/**
 * Whether the lockfile differs from the one this checkout last installed.
 *
 * The marker lives beside the app's data folder so a fresh clone installs once and every
 * later launch compares hashes instead of reinstalling blindly.
 */
export function lockfileState({
  lockfilePath,
  markerPath,
  nodeModulesPath,
  read = readFileSync,
  exists = existsSync,
  stat = statSync,
}) {
  if (!exists(lockfilePath)) return { changed: false, hash: undefined, source: 'no-lockfile' }
  const hash = createHash('sha256').update(read(lockfilePath)).digest('hex')

  const previous = exists(markerPath) ? read(markerPath, 'utf8').trim() : undefined
  if (previous) return { changed: previous !== hash, hash, source: 'marker' }

  // No marker yet (first launch with this check, or a fresh clone): compare the install
  // time bun records in node_modules/.bun with the lockfile, rather than guessing.
  const installStamp = nodeModulesPath ? `${nodeModulesPath}/.bun` : undefined
  if (installStamp && exists(installStamp)) {
    const lockTime = stat(lockfilePath).mtimeMs
    const installedTime = stat(installStamp).mtimeMs
    return { changed: lockTime > installedTime, hash, source: 'mtime' }
  }
  return { changed: true, hash, source: 'not-installed' }
}

/**
 * Dependencies whose installed version differs from an exact pin in package.json's `overrides`.
 *
 * bun does not repair a stray real directory in node_modules: an install from an older lockfile
 * leaves one behind, `bun install` then reports "no changes", and the mismatched package wins
 * module resolution. That is how a zod 4.3.6 directory shadowed the pinned 4.6.7 and killed the
 * dev server's `zod/compile` resolution. Range pins are skipped, and a package that is not
 * hoisted to the root is not checked (its own copy is the nested one).
 */
export function overrideDrift({ overrides, installedVersion }) {
  const drift = []
  for (const [name, pinned] of Object.entries(overrides ?? {})) {
    if (!/^\d+\.\d+\.\d+$/.test(pinned)) continue
    const installed = installedVersion(name)
    if (installed && installed !== pinned) drift.push({ name, pinned, installed })
  }
  return drift
}

/** Records the installed lockfile hash; returns whether it wrote. */
export function recordLockfile({ markerPath, hash, write = writeFileSync }) {
  if (!hash) return false
  write(markerPath, `${hash}\n`, 'utf8')
  return true
}

/**
 * Runs the whole preflight in the order that matters: tracking first (or the pull below
 * cannot fetch), then the workspace, then stale helpers, then dependencies.
 *
 * Returns a summary the caller can log and the doctor command can print.
 */
export function runPreflight({
  run,
  checkout,
  dataDir,
  log = () => {},
  kill = process.kill.bind(process),
}) {
  const tracking = ensureTargetTracking({ run, checkout, log })
  const workspace = updateWorkspace({ run, checkout, log })

  const pids = devBundlePids({ run, checkout })
  const reaped = pids.length ? reapProcesses({ pids, kill, log }) : []

  const lockfilePath = join(checkout, 'bun.lock')
  const markerPath = join(dataDir, 'installed-lockfile.sha256')
  const lockfile = lockfileState({
    lockfilePath,
    markerPath,
    nodeModulesPath: join(checkout, 'node_modules'),
  })
  if (lockfile.changed) {
    log('desktop live: dependencies changed since the last launch; installing')
    const install = run('bun', ['install'], checkout)
    if (install.status === 0) recordLockfile({ markerPath, hash: lockfile.hash })
    else log('desktop live: dependency installation failed; the app may not build')
  } else if (lockfile.hash) {
    // Already current: record the hash so later launches compare markers rather than
    // modification times.
    recordLockfile({ markerPath, hash: lockfile.hash })
  }

  return { tracking, workspace, reaped, lockfile: { changed: lockfile.changed } }
}
