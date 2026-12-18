import { spawn, type ChildProcess } from 'node:child_process'
import { Effect, Result } from 'effect'
import { HostOperationFailure, hostNative, runHostEffect } from '../tooling/host-effect.ts'

/** One preparation step: the command and the arguments it is run with. */
export interface PreparationCommand {
  readonly command: string
  readonly args: readonly string[]
}

// These steps use independent runner resources and must all finish before the
// browser suite starts. In particular, keep the full Playwright system
// dependency install: its fonts and native libraries are part of the CI
// browser environment.
export const e2ePreparationCommands = [
  { command: 'bun', args: ['scripts/e2e/e2e-setup.ts'] },
  { command: 'bunx', args: ['playwright', 'install', '--with-deps', 'chromium'] },
  { command: 'bun', args: ['run', 'build:web-deps'] },
]

/** Runs one preparation step; a test injects a fake that never spawns. */
export type PreparationRunner = (
  command: string,
  args: string[],
  signal?: AbortSignal
) => Promise<unknown>

/** The `code` a failed system call carries, when it carries one. */
function errorCode(cause: unknown): unknown {
  return typeof cause === 'object' && cause !== null && 'code' in cause
    ? (cause as { code?: unknown }).code
    : undefined
}

/**
 * Runs one command with the terminal inherited. The abort signal stops its process tree and the
 * command fails once it has closed; interrupting the effect does the same and waits for the close.
 */
export function runInheritedCommandEffect(
  command: string,
  args: readonly string[],
  abortSignal?: AbortSignal | null,
  environment: NodeJS.ProcessEnv = process.env
): Effect.Effect<void, HostOperationFailure> {
  return Effect.callback<void, HostOperationFailure>((resume) => {
    const fail = (cause: unknown) => resume(Effect.fail(new HostOperationFailure(cause)))
    if (abortSignal?.aborted) return fail(new Error('Preparation aborted'))
    let child: ChildProcess
    try {
      child = spawn(command, [...args], {
        stdio: 'inherit',
        detached: process.platform !== 'win32',
        env: environment,
      })
    } catch (cause) {
      return fail(cause)
    }
    let error: unknown
    let closed = false
    let afterClose: (() => void) | undefined
    const stop = () => {
      try {
        if (process.platform === 'win32') child.kill('SIGTERM')
        else if (child.pid) process.kill(-child.pid, 'SIGTERM')
      } catch (cause) {
        if (errorCode(cause) !== 'ESRCH') error ??= cause
      }
    }
    abortSignal?.addEventListener('abort', stop, { once: true })
    if (abortSignal?.aborted) stop()
    child.once('error', (cause) => {
      error ??= cause
    })
    child.once('close', (status, signal) => {
      closed = true
      abortSignal?.removeEventListener('abort', stop)
      afterClose?.()
      if (error) return fail(error)
      if (status === 0 && !abortSignal?.aborted) return resume(Effect.void)
      fail(
        new Error(
          `${command} ${args.join(' ')} failed with ${
            abortSignal?.aborted
              ? 'interruption'
              : status === null
                ? `signal ${signal ?? 'unknown'}`
                : `exit code ${status}`
          }`
        )
      )
    })
    // An interrupted run still owns its process tree: stop it and wait until it has closed.
    return Effect.callback<void>((done) => {
      if (closed) return done(Effect.void)
      afterClose = () => done(Effect.void)
      stop()
    })
  })
}

export function runInheritedCommand(
  command: string,
  args: readonly string[],
  abortSignal?: AbortSignal | null,
  environment: NodeJS.ProcessEnv = process.env
): Promise<void> {
  return runHostEffect(runInheritedCommandEffect(command, args, abortSignal, environment))
}

/**
 * Runs every preparation step at once and waits for each to settle before reporting failures, so
 * a sibling process is never abandoned when one command fails early.
 */
export function runE2ePreparationEffect(
  runCommand?: PreparationRunner,
  commands: readonly PreparationCommand[] = e2ePreparationCommands,
  signal?: AbortSignal
): Effect.Effect<void, HostOperationFailure> {
  return Effect.gen(function* () {
    const results = yield* Effect.all(
      commands.map(({ command, args }) =>
        runCommand
          ? hostNative(() => runCommand(command, [...args], signal))
          : runInheritedCommandEffect(command, args, signal)
      ),
      { concurrency: 'unbounded', mode: 'result' }
    )
    const failures = results.flatMap((result, index) => {
      if (Result.isSuccess(result)) return []
      const { command, args } = commands[index]
      const cause = result.failure.original
      const reason = cause instanceof Error ? cause.message : String(cause)
      return [new Error(`${command} ${args.join(' ')} failed: ${reason}`, { cause })]
    })
    if (failures.length > 0)
      return yield* Effect.fail(
        new HostOperationFailure(new AggregateError(failures, 'E2E preparation failed'))
      )
  })
}

// Wait for every preparation process to settle before reporting failures. This
// avoids abandoning a sibling process if one command fails early.
export function runE2ePreparation(
  runCommand: PreparationRunner = runInheritedCommand,
  commands: readonly PreparationCommand[] = e2ePreparationCommands,
  signal?: AbortSignal
): Promise<void> {
  return runHostEffect(
    runE2ePreparationEffect(
      runCommand === runInheritedCommand ? undefined : runCommand,
      commands,
      signal
    )
  )
}
