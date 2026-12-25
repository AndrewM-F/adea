// Runs a harness's own CLI sign-in for Settings › Providers.
//
// Claude Code and Codex keep their subscription sign-in themselves: `claude auth login` and
// `codex login` open the browser, take the callback on loopback and store the tokens where the
// CLI reads them. Adea starts the discovered executable with that fixed argv and waits for it to
// exit; it never reads the CLI's output beyond its exit code and never sees a token. This is the
// same sign-in OpenCode delegates to `claude auth login`.
import { envPath, joinPathList, withPath } from '../../env-path'
import { spawn } from 'node:child_process'
import { dirname } from 'node:path'

import { withTelemetryOptOut } from '../../telemetry-opt-out'
import { devError } from '../dev-error'

/** The fixed sign-in argv per harness; nothing a caller sends reaches the command line. */
export const HARNESS_SIGN_IN_ARGS = Object.freeze({
  'claude-code': Object.freeze(['auth', 'login']),
  codex: Object.freeze(['login']),
} as const)

/** How long a sign-in may stay open in the browser before Adea gives up on it. */
const HARNESS_SIGN_IN_TIMEOUT_MS = 10 * 60_000

export function runHarnessCliSignIn(
  executable: string,
  args: readonly string[],
  options: { timeoutMs?: number; env?: NodeJS.ProcessEnv; signal?: AbortSignal } = {}
): Promise<void> {
  const env = options.env ?? process.env
  const { signal } = options
  return new Promise((resolve, reject) => {
    // A GUI launch has no shell PATH: the executable's own directory carries its runtime (node).
    const child = spawn(executable, [...args], {
      stdio: 'ignore',
      env: withTelemetryOptOut(withPath(env, joinPathList([dirname(executable), envPath(env)]))),
    })
    const timer = setTimeout(() => {
      child.kill('SIGTERM')
      reject(devError('timeout', 'the sign-in was not finished in the browser in time', true))
    }, options.timeoutMs ?? HARNESS_SIGN_IN_TIMEOUT_MS)
    // Settled by the exit below: the CLI's local callback port is free again only then.
    signal?.addEventListener('abort', () => child.kill('SIGTERM'), { once: true })
    child.once('error', () => {
      clearTimeout(timer)
      reject(devError('spawn_failed', 'the harness sign-in could not start', true))
    })
    child.once('exit', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve()
      else if (signal?.aborted) reject(startedOver())
      else reject(devError('auth_required', 'the sign-in did not finish', true))
    })
  })
}

const startedOver = () => devError('cancelled', 'another sign-in was started')

export type HarnessSignInRun = (
  executable: string,
  args: readonly string[],
  options: { signal: AbortSignal }
) => Promise<void>

/**
 * One sign-in at a time: a new one ends the one still waiting. Nothing says that a person closed
 * the browser, so an abandoned sign-in would otherwise refuse every other until it timed out.
 */
export function createHarnessSignIn(
  run: HarnessSignInRun = runHarnessCliSignIn
): (executable: string, args: readonly string[]) => Promise<void> {
  let open: { abort: AbortController; done: Promise<void> } | undefined
  return (executable, args) => {
    const abort = new AbortController()
    open?.abort.abort()
    const before = open?.done ?? Promise.resolve()
    const signIn = before.then(() => {
      if (abort.signal.aborted) throw startedOver()
      return run(executable, args, { signal: abort.signal })
    })
    open = { abort, done: signIn.catch(() => undefined) }
    return signIn
  }
}
