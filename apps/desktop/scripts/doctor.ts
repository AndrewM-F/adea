// `bun run desktop:doctor` — why is Adea (Dev) stale, or not launching?
//
// The live app runs the checkout, so every failure it has had in practice came from the
// state *around* the code: a workspace the follower could not keep current, helpers from a
// dead instance, or dependencies that predate the lockfile. This prints each check with the
// command that fixes it, and exits non-zero when something needs attention.
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import {
  devBundlePids,
  liveInstanceRunning,
  lockMarkerPath,
  lockfileState,
  mainWorktreeState,
  overrideDrift,
  targetTracking,
} from './live-preflight.ts'

const repositoryRoot = join(import.meta.dir, '..', '..', '..')
const dataDir =
  process.env.ADEA_LIVE_DATA_DIR ??
  join(process.env.HOME ?? '.', 'Library/Application Support/Adea Live')

const run = (
  command: string,
  args: readonly string[],
  cwd: string
): { status: number | null; output: string } => {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', timeout: 120_000 })
  return { status: result.status, output: `${result.stdout ?? ''}${result.stderr ?? ''}` }
}

let problems = 0
const ok = (label: string, detail?: string): void =>
  console.log(`  ok    ${label}${detail ? `: ${detail}` : ''}`)
const warn = (label: string, detail?: string, fix?: string): void => {
  problems += 1
  console.log(`  FIX   ${label}${detail ? `: ${detail}` : ''}`)
  if (fix) console.log(`        → ${fix}`)
}

console.log(`Adea (Dev) doctor — checkout ${repositoryRoot}`)

// 1. Remote and tracking: `but pull` cannot fetch a target with no upstream, which is how
//    the app used to build week-old code while the follower reported "current".
const remote = run('git', ['remote', 'get-url', 'origin'], repositoryRoot)
if (remote.status !== 0) warn('origin remote', 'missing', 'git remote add origin <url>')
else ok('origin remote', (remote.output ?? '').trim())

const tracking = targetTracking({ run, checkout: repositoryRoot })
if (!tracking.tracked)
  warn(
    'main tracks no upstream',
    'but pull cannot fetch, so the workspace never learns that origin/main moved',
    'git branch --set-upstream-to=origin/main main'
  )
else ok('main tracks', tracking.upstream)

// 2. How far the workspace is behind the target, in but's own words.
if (tracking.tracked) {
  const check = run('but', ['pull', '--check'], repositoryRoot)
  const detail =
    (check.output ?? '')
      .trim()
      .split('\n')
      .find((line) => line.trim() !== '') ?? ''
  if (check.status !== 0) warn('workspace status', detail || 'but pull --check failed', 'but pull')
  else if (/behind|new commits|updat/i.test(detail)) warn('workspace behind', detail, 'but pull')
  else ok('workspace current', 'but pull --check reports nothing to do')
}

// 3. Helpers left behind by an instance that died: they hold the lease and the window's web data,
//    so the next launch never becomes the owner.
const stale = devBundlePids({ run, checkout: repositoryRoot })
if (stale.length)
  warn(
    'stale developer-app helpers',
    `pids ${stale.join(', ')}`,
    'quit the app, then bun run desktop:live'
  )
else ok('no stale helpers')

// 4. Dependencies installed from this lockfile.
const lockfile = lockfileState({
  lockfilePath: join(repositoryRoot, 'bun.lock'),
  markerPath: lockMarkerPath({ dataDir, checkout: repositoryRoot }),
  nodeModulesPath: join(repositoryRoot, 'node_modules'),
})
if (lockfile.changed)
  warn('dependencies stale', 'bun.lock changed since the last launch', 'bun install')
else ok('dependencies', 'installed from the current lockfile')

// 4b. An exact `overrides` pin must be what node_modules actually holds. bun reports "no changes"
//     for a tree that still has a stray directory from an older install, and the stray copy wins
//     module resolution, so a dependency can disagree with the lockfile with nothing to show for it.
const packageJson = JSON.parse(readFileSync(join(repositoryRoot, 'package.json'), 'utf8')) as {
  overrides?: Record<string, string>
}
const drift = overrideDrift({
  overrides: packageJson.overrides,
  installedVersion: (name: string) => {
    const manifest = join(repositoryRoot, 'node_modules', name, 'package.json')
    return existsSync(manifest)
      ? (JSON.parse(readFileSync(manifest, 'utf8')) as { version?: string }).version
      : undefined
  },
})
if (drift.length)
  warn(
    'dependency overrides',
    drift
      .map((item) => `${item.name} ${item.installed} installed, ${item.pinned} pinned`)
      .join('; '),
    `${drift.map((item) => `rm -rf node_modules/${item.name}`).join(' && ')} && bun install`
  )
else ok('dependency overrides', 'installed versions match the exact pins')

// 4c. The installed app runs a worktree at origin/main (desktop:main), so report the state of the
//     one this checkout owns: absent means the app runs the workspace (desktop:live) instead.
const worktreePath =
  process.env.ADEA_DEV_WORKTREE_PATH ?? join(dirname(repositoryRoot), 'Adea (Dev)')
const worktree = mainWorktreeState({ run, worktreePath })
if (!worktree.exists)
  ok('main worktree', `none at ${worktreePath} (the app would run the live workspace)`)
else if (!worktree.readable)
  warn(
    'main worktree',
    `cannot read ${worktreePath}: ${worktree.detail}`,
    'git worktree add --detach "<path>" origin/main'
  )
else if (worktree.dirty)
  warn(
    'main worktree has local changes',
    worktreePath,
    'commit or discard them; desktop:main refuses to reset them'
  )
else if (worktree.behind > 0)
  warn(
    'main worktree behind origin/main',
    `${worktree.behind} commit(s) at ${worktree.head}`,
    'bun run desktop:main (it fast-forwards), or Pull latest changes in the app'
  )
else ok('main worktree', `${worktree.head} at origin/main`)

// 5. Ports the live app needs. Held by the app itself is the normal, healthy case.
const running = liveInstanceRunning({ run, checkout: repositoryRoot })
for (const port of [5179, 4799]) {
  const inUse = run('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN'], repositoryRoot)
  const busy = inUse.status === 0 && (inUse.output ?? '').trim() !== ''
  if (busy && running) ok(`port ${port}`, 'held by the running app')
  else if (busy)
    warn(
      `port ${port} in use`,
      'something else is listening',
      `lsof -nP -iTCP:${port} -sTCP:LISTEN`
    )
  else ok(`port ${port}`, 'free')
}

// 6. Where the launcher writes, so "no log at all" never has to be guessed again.
// The installed launcher logs beside the app it starts: `Adea (Dev).log` for the
// framework's launcher, `Adea Live.log` for one written by an older install.
const logs = ['Adea (Dev).log', 'Adea Live.log'].map((name) =>
  join(process.env.HOME ?? '.', 'Library/Logs', name)
)
const log = logs.find((path) => existsSync(path))
if (log) ok('launcher log', log)
else warn('launcher log missing', logs[0], 'open "/Applications/ADEs/Adea (Dev).app"')

console.log(
  problems === 0
    ? 'Adea (Dev): everything checks out; open the app from /Applications/ADEs.'
    : `Adea (Dev): ${problems} item(s) need attention (see FIX lines).`
)
process.exit(problems === 0 ? 0 : 1)
