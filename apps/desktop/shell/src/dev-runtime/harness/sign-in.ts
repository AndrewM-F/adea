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

import type { DevError } from '../../../../../../packages/types/src/dev-runtime'
import { withTelemetryOptOut } from '../../telemetry-opt-out'

/** The fixed sign-in argv per harness; nothing a caller sends reaches the command line. */
export const HARNESS_SIGN_IN_ARGS = Object.freeze({
  'claude-code': Object.freeze(['auth', 'login']),
  codex: Object.freeze(['login']),
} as const)

/** How long a sign-in may stay open in the browser before Adea gives up on it. */
const HARNESS_SIGN_IN_TIMEOUT_MS = 10 * 60_000

function devError(code: DevError['code'], message: string, retryable = false): DevError {
  return { code, retryable, message }
}

export function runHarnessCliSignIn(
  executable: string,
  args: readonly string[],
  options: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {}
): Promise<void> {
  const env = options.env ?? process.env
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
    child.once('error', () => {
      clearTimeout(timer)
      reject(devError('spawn_failed', 'the harness sign-in could not start', true))
    })
    child.once('exit', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve()
      else reject(devError('auth_required', 'the sign-in did not finish', true))
    })
  })
}
