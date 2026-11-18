// The developer app's stable checkout: a git worktree at `origin/main`, refreshed on every launch.
//
// The live app used to run from the GitButler workspace, so it showed whatever the applied branches
// merged to, and a bad merge resolution there broke the window with no warning. This launcher keeps
// a separate worktree (`Adea (Dev)`, beside this checkout by default) checked out at `origin/main`
// and hands off to the same live runner in it:
//
//   bun run desktop:live:install --main   # the installed "Adea (Dev)" app runs this
//   bun apps/desktop/scripts/live-main.mjs --hosted
//
// The only update it performs is a fast-forward: `git fetch origin main` then `git reset --hard
// origin/main`. Local edits in the worktree are never discarded; the launcher refuses instead.
// `desktop:live` in the main checkout still runs the workspace, for previewing a branch.
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repositoryRoot = dirname(dirname(dirname(here)))
const BRANCH = 'main'
const REMOTE = 'origin'
const worktree = process.env.ADEA_DEV_WORKTREE_PATH || join(dirname(repositoryRoot), 'Adea (Dev)')

/** Run a command to completion; every caller wants { status, output }. */
function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', timeout: 600_000 })
  return { status: result.status, output: `${result.stdout ?? ''}${result.stderr ?? ''}` }
}

function fail(message) {
  console.error(`desktop main: ${message}`)
  process.exit(1)
}

/** Whether `dir` is already a worktree of this repository, from `git worktree list`. */
function isWorktreeOfThisRepository(dir) {
  const listed = run('git', ['worktree', 'list', '--porcelain'], repositoryRoot)
  if (listed.status !== 0) return false
  const wanted = relative(repositoryRoot, dir) || '.'
  return listed.output
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .some((line) => {
      const path = line.slice('worktree '.length).trim()
      return path === dir || path.endsWith(`/${wanted}`)
    })
}

// A worktree that already exists but is not ours (a stray clone, say) is left alone.
if (existsSync(worktree) && !isWorktreeOfThisRepository(worktree))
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

// Never throw away someone's edits: reset --hard is only safe in a clean worktree.
const dirty = run('git', ['status', '--porcelain'], worktree)
if (dirty.status !== 0) fail(`could not read ${worktree}: ${dirty.output.trim()}`)
if (dirty.output.trim() !== '')
  fail(`${worktree} has local changes; commit or discard them, then launch again`)

const before = run('git', ['rev-parse', 'HEAD'], worktree).output.trim()
const fetched = run('git', ['fetch', '--prune', REMOTE, BRANCH], worktree)
if (fetched.status !== 0) fail(`fetch failed: ${fetched.output.trim()}`)
const reset = run('git', ['reset', '--hard', `${REMOTE}/${BRANCH}`], worktree)
if (reset.status !== 0) fail(`could not move to ${REMOTE}/${BRANCH}: ${reset.output.trim()}`)
const after = run('git', ['rev-parse', 'HEAD'], worktree).output.trim()
if (before !== after) {
  const count = run('git', ['rev-list', '--count', `${before}..${after}`], worktree).output.trim()
  console.log(
    `desktop main: ${BRANCH} moved ${before.slice(0, 7)}..${after.slice(0, 7)} (${count} commit(s))`
  )
}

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

// The dev server imports built workspace packages (`@adea-ai/db/config` and friends), which a fresh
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
const runner = join(worktree, 'apps/desktop/scripts/live.mjs')
const supportsMainWorktree =
  existsSync(runner) && readFileSync(runner, 'utf8').includes('ADEA_LIVE_MAIN_WORKTREE')
if (!supportsMainWorktree)
  fail(
    `${worktree} is at ${after.slice(0, 7)}, which predates main-worktree support; land the launcher change on main (or point ADEA_DEV_WORKTREE_PATH at a checkout that has it) and launch again`
  )
const child = spawn(
  process.execPath,
  [join(worktree, 'apps/desktop/scripts/live.mjs'), ...process.argv.slice(2)],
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
child.on('error', (error) => fail(`could not start the live runner: ${error.message}`))
child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal)
  else process.exit(code ?? 0)
})
