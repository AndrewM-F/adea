// The developer app's stable checkout: a base clone at `origin/main`, refreshed on every launch.
//
// The live app used to run from the GitButler workspace, so it showed whatever the applied branches
// merged to, and a bad merge resolution there broke the window with no warning. Then it ran from a
// linked worktree of this checkout, which agents working here could see and edit. This launcher
// keeps a clone of its own (`Adea (Dev)`, beside this checkout by default, marked `adea.devbase`
// and tracking only `origin/main`) and hands off to the same live runner in it. An old linked
// worktree there is converted in place on the next launch:
//
//   bun run desktop:live:install --main   # the installed "Adea (Dev)" app runs this
//   bun apps/desktop/scripts/live-main.ts --hosted
//
// The only update it performs is a fast-forward: `git fetch origin main` then `git reset --hard
// origin/main`. Local edits in the worktree are never discarded; the launcher refuses instead,
// except a lockfile only its own install rewrote, which is restored to HEAD first.
// `desktop:live` in the main checkout still runs the workspace, for previewing a branch.
//
// The worktree, install and build steps run on Effect here, in the host tooling; the desktop file
// (apps/desktop/scripts/live-main.ts) is the process entry and calls `main`.
import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Data, Effect } from 'effect'

import {
  type RunResult,
  defaultRunEffect,
  prepareDevBaseClone,
  updateMainWorktree,
} from './main-worktree.ts'
import {
  type HostOperationFailure,
  hostSync,
  runHostEffect,
  runHostSync,
} from '../tooling/host-effect.ts'

const repositoryRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const BRANCH = 'main'
const REMOTE = 'origin'

/** A refusal or failure that stops the launch, with the sentence to show. */
export class LiveMainStop extends Data.TaggedError('LiveMainStop')<{ readonly message: string }> {}

/** Run a command to completion; every caller wants { status, output }. */
function run(command: string, args: readonly string[], cwd: string): RunResult {
  return runHostSync(defaultRunEffect(command, args, cwd))
}

const stop = (message: string) => Effect.fail(new LiveMainStop({ message }))

/** Runs a command with the terminal attached, for the install and build steps. */
const inherit = (
  command: string,
  args: readonly string[],
  cwd: string
): Effect.Effect<number | null, HostOperationFailure> =>
  hostSync(() => spawnSync(command, [...args], { cwd, stdio: 'inherit' }).status)

/** The base clone's path: ADEA_DEV_WORKTREE_PATH, or `Adea (Dev)` beside this checkout. */
export function mainWorktreePath(
  environment: Readonly<Record<string, string | undefined>> = process.env
): string {
  return environment.ADEA_DEV_WORKTREE_PATH || join(dirname(repositoryRoot), 'Adea (Dev)')
}

/**
 * Creates, converts or fast-forwards the base clone, installs and builds what the client needs, and
 * returns the runner to hand off to. Every refusal fails with LiveMainStop and moves nothing.
 */
export const prepareMainWorktreeEffect = (
  worktree: string = mainWorktreePath()
): Effect.Effect<string, LiveMainStop | HostOperationFailure> =>
  Effect.gen(function* () {
    // The base clone: created on the first launch, converted in place from the old linked
    // worktree, kept otherwise. Anything else at the path is refused and left alone.
    const prepared = yield* hostSync(() =>
      prepareDevBaseClone({
        run,
        checkout: repositoryRoot,
        dir: worktree,
        remote: REMOTE,
        branch: BRANCH,
      })
    )
    if (!prepared.ok) return yield* stop(prepared.message)
    if (prepared.action !== 'kept')
      yield* Effect.sync(() =>
        console.log(
          `desktop main: ${prepared.action === 'created' ? 'created' : 'converted'} the ${worktree} base clone at ${REMOTE}/${BRANCH}`
        )
      )

    // Fast-forward only: a clean worktree can still hold commits of its own, and this must never
    // move HEAD off them (see main-worktree.ts).
    const updated = yield* hostSync(() =>
      updateMainWorktree({ run, worktreePath: worktree, remote: REMOTE, branch: BRANCH })
    )
    if (!updated.ok) return yield* stop(updated.message)
    if (updated.commits > 0)
      yield* Effect.sync(() => console.log(`desktop main: ${BRANCH} ${updated.message}`))

    // Dependencies follow the lockfile, not the clock. The marker lives in the worktree's
    // node_modules, which is ignored by git, so a fresh worktree installs once and every later
    // launch is a hash compare.
    const lockPath = join(worktree, 'bun.lock')
    const markerPath = join(worktree, 'node_modules', '.adea-dev-lock')
    const lockHash = (yield* hostSync(() => existsSync(lockPath)))
      ? createHash('sha256')
          .update(yield* hostSync(() => readFileSync(lockPath)))
          .digest('hex')
      : undefined
    const installed = (yield* hostSync(() => existsSync(markerPath)))
      ? (yield* hostSync(() => readFileSync(markerPath, 'utf8'))).trim()
      : undefined
    if (
      lockHash &&
      (installed !== lockHash ||
        !(yield* hostSync(() => existsSync(join(worktree, 'node_modules', 'vite')))))
    ) {
      yield* Effect.sync(() =>
        console.log('desktop main: installing dependencies for this checkout')
      )
      if ((yield* inherit('bun', ['install', '--frozen-lockfile'], worktree)) !== 0)
        return yield* stop('dependency installation failed')
      yield* hostSync(() => {
        mkdirSync(dirname(markerPath), { recursive: true })
        writeFileSync(markerPath, `${lockHash}\n`, 'utf8')
      })
    }

    // The dev server imports built workspace packages (the database config and friends), which a
    // fresh worktree does not have: build them, letting the orchestrator's cache make later
    // launches cheap.
    yield* Effect.sync(() => console.log('desktop main: building the packages the client imports'))
    if ((yield* inherit('bun', ['run', 'build:desktop-client-deps'], worktree)) !== 0)
      return yield* stop('building the client dependencies failed')

    // A worktree pinned to a commit that predates main-worktree support must not be started at
    // all: its runner would follow the workspace and move the user's branches. The next launch
    // after the change lands on main fast-forwards past this check on its own.
    const runner = join(worktree, 'apps/desktop/scripts/live.ts')
    const supportsMainWorktree =
      (yield* hostSync(() => existsSync(runner))) &&
      (yield* hostSync(() => readFileSync(runner, 'utf8'))).includes('ADEA_LIVE_MAIN_WORKTREE')
    if (!supportsMainWorktree) {
      const head = (yield* defaultRunEffect(
        'git',
        ['rev-parse', '--short', 'HEAD'],
        worktree
      )).output.trim()
      return yield* stop(
        `${worktree} predates main-worktree support (${head}); land the launcher change on main, or point ADEA_DEV_WORKTREE_PATH at a checkout that has it, and launch again`
      )
    }
    return runner
  })

function fail(message: string): never {
  console.error(`desktop main: ${message}`)
  process.exit(1)
}

/**
 * Hands off to the same live runner, in the worktree, so it serves that checkout's UI and shell.
 * ADEA_LIVE_MAIN_WORKTREE tells it not to follow the GitButler workspace: from inside a plain
 * worktree `but` still resolves to the repository's workspace, and following that would pull and
 * rebase the branches the other checkout is working on.
 */
const handOffEffect = (
  worktree: string,
  runner: string,
  argv: readonly string[]
): Effect.Effect<ChildProcess, HostOperationFailure> =>
  hostSync(() => {
    const child = spawn(process.execPath, [runner, ...argv], {
      cwd: worktree,
      stdio: 'inherit',
      env: {
        ...process.env,
        ADEA_LIVE_MAIN_WORKTREE: '1',
        ADEA_DEV_WORKTREE: '1',
        ADEA_DEV_WORKTREE_PATH: worktree,
      },
    })
    // A killed wrapper must take the runner with it: the runner is what reaps the shell and its
    // helpers, so leaving it orphaned is how a window ends up alive with no launcher behind it.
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
    return child
  })

/** Prepares the worktree and hands off; the process then follows the runner's exit. */
export const mainEffect = (
  argv: readonly string[]
): Effect.Effect<void, LiveMainStop | HostOperationFailure> =>
  Effect.gen(function* () {
    const worktree = mainWorktreePath()
    const runner = yield* prepareMainWorktreeEffect(worktree)
    yield* handOffEffect(worktree, runner, argv)
  })

/** The `desktop:main` entry: a refusal prints its sentence and exits 1, as before. */
export async function main(argv: readonly string[]): Promise<void> {
  try {
    await runHostEffect(mainEffect(argv))
  } catch (error) {
    if (error instanceof LiveMainStop) fail(error.message)
    throw error
  }
}
