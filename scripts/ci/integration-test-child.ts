import { spawn, type ChildProcess } from 'node:child_process'
import { Effect } from 'effect'
import { hostSync, runHostEffect } from '../tooling/host-effect.ts'

/** A child exit that could not be confirmed: the owner must retain what the run still owns. */
export interface UnconfirmedChildExit extends Error {
  childExitUnconfirmed: true
}

/** How the test child ended: its exit status, or the signal that ended it. */
export interface IntegrationTestOutcome {
  status: number | null
  signal: NodeJS.Signals | null
}

export interface RunIntegrationTestOptions {
  cwd?: string
  env?: NodeJS.ProcessEnv
  signal: AbortSignal
  /** Overrides the host platform, so a test can prove the Windows path anywhere. */
  platform?: NodeJS.Platform
}

// The child owns a new process group on POSIX so cancellation reaches its
// descendants without signalling any other run. An unconfirmed exit is
// reported to the owner, which must retain the database rather than assume it
// is safe to remove.
export function cancellationNeedsUnconfirmedReceipt(platform: string, aborted: boolean): boolean {
  return aborted && platform === 'win32'
}

/** Marks `error` as an exit whose cleanup could not be confirmed, keeping the original error. */
function unconfirmed(error: unknown): UnconfirmedChildExit {
  const failed = error instanceof Error ? error : new Error(String(error))
  return Object.assign(failed, { childExitUnconfirmed: true as const })
}

/** What the child has reported so far: its exit, or the error it raised. */
interface ChildWatch {
  child: ChildProcess
  exit?: IntegrationTestOutcome
  error?: unknown
  notify: Set<() => void>
  onExit: (status: number | null, signal: NodeJS.Signals | null) => void
  onError: (error: unknown) => void
}

/** Resumes when the child exits or errors, or when `signal` aborts (`'abort'`). */
function nextEvent(
  watch: ChildWatch,
  signal?: AbortSignal
): Effect.Effect<'exit' | 'error' | 'abort'> {
  return Effect.callback((resume) => {
    const settle = () => {
      if (watch.error !== undefined) resume(Effect.succeed('error'))
      else if (watch.exit) resume(Effect.succeed('exit'))
      else if (signal?.aborted) resume(Effect.succeed('abort'))
      else return false
      return true
    }
    if (settle()) return
    const listener = () => void settle()
    watch.notify.add(listener)
    signal?.addEventListener('abort', listener, { once: true })
    return Effect.sync(() => {
      watch.notify.delete(listener)
      signal?.removeEventListener('abort', listener)
    })
  })
}

/**
 * Runs the integration test child to its exit. Cancellation through `options.signal` stops the
 * child's process group, and an exit whose cleanup cannot be confirmed fails as unconfirmed. An
 * interruption of the effect itself kills the group before the scope closes.
 */
export const runIntegrationTestEffect = (
  command: string,
  args: readonly string[],
  options: RunIntegrationTestOptions
): Effect.Effect<IntegrationTestOutcome, unknown> =>
  Effect.scoped(
    Effect.gen(function* () {
      const platform = options.platform ?? process.platform
      const grouped = platform !== 'win32'
      const watch = yield* Effect.acquireRelease(
        hostSync((): ChildWatch => {
          const child = spawn(command, args, {
            cwd: options.cwd,
            env: options.env,
            stdio: 'inherit',
            detached: grouped,
          })
          const state: ChildWatch = {
            child,
            notify: new Set(),
            onExit: (status, signal) => {
              state.exit = { status, signal }
              for (const done of state.notify) done()
            },
            onError: (error) => {
              state.error = error
              for (const done of state.notify) done()
            },
          }
          child.once('exit', state.onExit)
          child.once('error', state.onError)
          return state
        }).pipe(Effect.mapError((failure) => failure.original)),
        (state) =>
          Effect.sync(() => {
            state.child.off('exit', state.onExit)
            state.child.off('error', state.onError)
            state.notify.clear()
            // An interrupted run leaves no child behind: a still-running group is killed.
            if (!state.exit && state.error === undefined && state.child.pid) {
              try {
                if (grouped) process.kill(-state.child.pid, 'SIGKILL')
                else state.child.kill('SIGKILL')
              } catch {
                // The group is already gone.
              }
            }
          })
      )
      const { child } = watch
      const send = (signal: NodeJS.Signals) =>
        Effect.try({
          try: () => {
            try {
              if (grouped && child.pid) process.kill(-child.pid, signal)
              else child.kill(signal)
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
            }
          },
          catch: unconfirmed,
        })
      const failed = () => Effect.fail(child.pid ? unconfirmed(watch.error) : watch.error)

      const first = yield* nextEvent(watch, options.signal)
      if (first === 'error') return yield* failed()
      if (first === 'exit') return watch.exit!

      // Cancelled: the group is asked to stop, killed after a second, and its exit must be
      // confirmed within three seconds of the cancellation.
      yield* send('SIGTERM')
      const settled = Effect.gen(function* () {
        if ((yield* nextEvent(watch)) === 'error') return yield* failed()
        const outcome = watch.exit!
        if (cancellationNeedsUnconfirmedReceipt(platform, true)) {
          return yield* Effect.fail(
            unconfirmed(
              new Error('Windows integration test process tree exit could not be confirmed')
            )
          )
        }
        yield* send('SIGKILL')
        if (!grouped || !child.pid) return outcome
        // A reaped group leader does not prove its descendants have exited.
        const pid = child.pid
        const deadline = Date.now() + 2000
        for (;;) {
          const probe = yield* Effect.sync(() => {
            try {
              process.kill(-pid, 0)
              return { gone: false as const }
            } catch (error) {
              return { gone: true as const, error }
            }
          })
          if (probe.gone) {
            if ((probe.error as NodeJS.ErrnoException).code === 'ESRCH') return outcome
            return yield* Effect.fail(unconfirmed(probe.error))
          }
          if (Date.now() >= deadline) {
            return yield* Effect.fail(
              unconfirmed(new Error('integration test process group exit could not be confirmed'))
            )
          }
          yield* Effect.sleep(25)
        }
      })
      const killLater = Effect.sleep(1000).pipe(
        Effect.andThen(send('SIGKILL')),
        Effect.andThen(Effect.never)
      )
      const confirmation = Effect.sleep(3000).pipe(
        Effect.andThen(
          Effect.fail(unconfirmed(new Error('integration test child exit could not be confirmed')))
        )
      )
      return yield* Effect.raceAllFirst([settled, killLater, confirmation])
    })
  )

export function runIntegrationTest(
  command: string,
  args: readonly string[],
  options: RunIntegrationTestOptions
): Promise<IntegrationTestOutcome> {
  return runHostEffect(runIntegrationTestEffect(command, args, options))
}
