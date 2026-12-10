// The developer app's stable checkout: a git worktree at `origin/main`, refreshed on every launch.
//
// The live app used to run from the GitButler workspace, so it showed whatever the applied branches
// merged to, and a bad merge resolution there broke the window with no warning. This launcher keeps
// a separate worktree (`Adea (Dev)`, beside this checkout by default) checked out at `origin/main`
// and hands off to the same live runner in it:
//
//   bun run desktop:live:install --main   # the installed "Adea (Dev)" app runs this
//   bun apps/desktop/scripts/live-main.ts --hosted
//
// The only update it performs is a fast-forward: `git fetch origin main` then `git reset --hard
// origin/main`. Local edits in the worktree are never discarded; the launcher refuses instead,
// except a lockfile only its own install rewrote, which is restored to HEAD first.
// `desktop:live` in the main checkout still runs the workspace, for previewing a branch.
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { type RunResult, isWorktreeOf, updateMainWorktree } from './main-worktree.ts'

const here = import.meta.dir
const repositoryRoot = dirname(dirname(dirname(here)))
const BRANCH = 'main'
const REMOTE = 'origin'
const worktree = process.env.ADEA_DEV_WORKTREE_PATH || join(dirname(repositoryRoot), 'Adea (Dev)')

/** Run a command to completion; every caller wants { status, output }. */
function run(command: string, args: readonly string[], cwd: string): RunResult {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', timeout: 600_000 })
  return { status: result.status, output: `${result.stdout ?? ''}${result.stderr ?? ''}` }
}

function fail(message: string): never {
  console.error(`desktop main: ${message}`)
  process.exit(1)
}

// A worktree that already exists but is not ours (a stray clone, say) is left alone.
if (existsSync(worktree) && !isWorktreeOf({ run, checkout: repositoryRoot, dir: worktree }))
  fail(
    `${worktree} exists and is not a worktree of this repository; move it away or set ADEA_DEV_WORKTREE_PATH`
  )

if (!existsSync(worktree)) {
  console.log(`desktop main: creating the ${worktree} worktree at ${REMOTE}/${BRANCH}`)
  mkdirSync(dirname(worktree), { recursive: true })
  const added = run(
    'git',
    ['worktree', 'add', '--detach', worktree, `${REMOTE}/${BRANCH}`],
    repositoryRoot
  )
  if (added.status !== 0) fail(`could not create the worktree: ${added.output.trim()}`)
}

// Fast-forward only: a clean worktree can still hold commits of its own, and this must never move
// HEAD off them (see main-worktree.ts).
const updated = updateMainWorktree({ run, worktreePath: worktree, remote: REMOTE, branch: BRANCH })
if (!updated.ok) fail(updated.message)
if (updated.commits > 0) console.log(`desktop main: ${BRANCH} ${updated.message}`)

// Dependencies follow the lockfile, not the clock. The marker lives in the worktree's node_modules,
// which is ignored by git, so a fresh worktree installs once and every later launch is a hash compare.
const lockPath = join(worktree, 'bun.lock')
const markerPath = join(worktree, 'node_modules', '.adea-dev-lock')
const lockHash = existsSync(lockPath)
  ? createHash('sha256').update(readFileSync(lockPath)).digest('hex')
  : undefined
const installed = existsSync(markerPath) ? readFileSync(markerPath, 'utf8').trim() : undefined
if (lockHash && (installed !== lockHash || !existsSync(join(worktree, 'node_modules', 'vite')))) {
  console.log('desktop main: installing dependencies for this checkout')
  const install = spawnSync('bun', ['install', '--frozen-lockfile'], {
    cwd: worktree,
    stdio: 'inherit',
  })
  if (install.status !== 0) fail('dependency installation failed')
  mkdirSync(dirname(markerPath), { recursive: true })
  writeFileSync(markerPath, `${lockHash}\n`, 'utf8')
}

// The dev server imports built workspace packages (the database config and friends), which a fresh
// worktree does not have: build them, letting the orchestrator's cache make later launches cheap.
console.log('desktop main: building the packages the client imports')
const built = spawnSync('bun', ['run', 'build:desktop-client-deps'], {
  cwd: worktree,
  stdio: 'inherit',
})
if (built.status !== 0) fail('building the client dependencies failed')

// Hand off to the same live runner, in the worktree, so it serves that checkout's UI and shell.
// ADEA_LIVE_MAIN_WORKTREE tells it not to follow the GitButler workspace: from inside a plain
// worktree `but` still resolves to the repository's workspace, and following that would pull and
// rebase the branches the other checkout is working on.
//
// A worktree pinned to a commit that predates that support must not be started at all: its runner
// would follow the workspace and move the user's branches. The next launch after the change lands
// on main fast-forwards past this check on its own.
const runner = join(worktree, 'apps/desktop/scripts/live.ts')
const supportsMainWorktree =
  existsSync(runner) && readFileSync(runner, 'utf8').includes('ADEA_LIVE_MAIN_WORKTREE')
if (!supportsMainWorktree)
  fail(
    `${worktree} predates main-worktree support (${run('git', ['rev-parse', '--short', 'HEAD'], worktree).output.trim()}); land the launcher change on main, or point ADEA_DEV_WORKTREE_PATH at a checkout that has it, and launch again`
  )
const child = spawn(
  process.execPath,
  [join(worktree, 'apps/desktop/scripts/live.ts'), ...process.argv.slice(2)],
  {
    cwd: worktree,
    stdio: 'inherit',
    env: {
      ...process.env,
      ADEA_LIVE_MAIN_WORKTREE: '1',
      ADEA_DEV_WORKTREE: '1',
      ADEA_DEV_WORKTREE_PATH: worktree,
    },
  }
)
// A killed wrapper must take the runner with it: the runner is what reaps the shell and its helpers,
// so leaving it orphaned is how a window ends up alive with no launcher behind it.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.on(signal, () => {
    try {
      child.kill(signal)
    } catch {
      // already gone
    }
  })
}
child.on('error', (error) => fail(`could not start the live runner: ${error.message}`))
child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal)
  else process.exit(code ?? 0)
})
