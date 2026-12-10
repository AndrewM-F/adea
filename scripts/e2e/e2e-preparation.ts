import { spawn } from 'node:child_process'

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

export function runInheritedCommand(
  command: string,
  args: readonly string[],
  abortSignal?: AbortSignal | null,
  environment: NodeJS.ProcessEnv = process.env
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (abortSignal?.aborted) return reject(new Error('Preparation aborted'))
    const child = spawn(command, [...args], {
      stdio: 'inherit',
      detached: process.platform !== 'win32',
      env: environment,
    })
    let error: unknown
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
      abortSignal?.removeEventListener('abort', stop)
      if (error) return reject(error)
      if (status === 0 && !abortSignal?.aborted) return resolve()
      reject(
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
  })
}

// Wait for every preparation process to settle before reporting failures. This
// avoids abandoning a sibling process if one command fails early.
export async function runE2ePreparation(
  runCommand: PreparationRunner = runInheritedCommand,
  commands: readonly PreparationCommand[] = e2ePreparationCommands,
  signal?: AbortSignal
): Promise<void> {
  const results = await Promise.allSettled(
    commands.map(({ command, args }) => runCommand(command, [...args], signal))
  )
  const failures = results.flatMap((result, index) => {
    if (result.status === 'fulfilled') return []
    const { command, args } = commands[index]
    const reason = result.reason instanceof Error ? result.reason.message : String(result.reason)
    return [new Error(`${command} ${args.join(' ')} failed: ${reason}`, { cause: result.reason })]
  })
  if (failures.length > 0) throw new AggregateError(failures, 'E2E preparation failed')
}
