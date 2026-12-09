import { spawn } from 'node:child_process'

// These steps use independent runner resources and must all finish before the
// browser suite starts. In particular, keep the full Playwright system
// dependency install: its fonts and native libraries are part of the CI
// browser environment.
export const e2ePreparationCommands = [
  { command: 'bun', args: ['scripts/e2e/e2e-setup.mjs'] },
  { command: 'bunx', args: ['playwright', 'install', '--with-deps', 'chromium'] },
  { command: 'bun', args: ['run', 'build:web-deps'] },
]

export function runInheritedCommand(command, args, abortSignal, environment = process.env) {
  return new Promise((resolve, reject) => {
    if (abortSignal?.aborted) return reject(new Error('Preparation aborted'))
    const child = spawn(command, args, {
      stdio: 'inherit',
      detached: process.platform !== 'win32',
      env: environment,
    })
    let error
    const stop = () => {
      try {
        if (process.platform === 'win32') child.kill('SIGTERM')
        else if (child.pid) process.kill(-child.pid, 'SIGTERM')
      } catch (cause) {
        if (cause?.code !== 'ESRCH') error ??= cause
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
  runCommand = runInheritedCommand,
  commands = e2ePreparationCommands,
  signal
) {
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
