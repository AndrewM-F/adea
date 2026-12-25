// The shell's own on-disk log (#267). A packaged app's stdout and stderr go to /dev/null, so a
// refusal that only reaches `console.log` is invisible after the fact. Lines worth keeping are also
// appended to `<data dir>/logs/shell.log`, owner-only, rotated once to `shell.log.1` when it passes
// SHELL_LOG_ROTATE_BYTES.
//
// Callers pass fixed sentences and typed reasons only: never a URL, code, nonce, state, token or
// error message that could echo one. The updater's lines are the exception: the framework describes
// a failure without the credentials or query of a URL. Writing never throws; a log that cannot be
// written must not take the shell down.
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { join } from 'node:path'

/** Past this size the log moves to `shell.log.1` (replacing the older one) before the next line. */
export const SHELL_LOG_ROTATE_BYTES = 1024 * 1024

export function shellLogPath(dataDir: string): string {
  return join(dataDir, 'logs', 'shell.log')
}

export type ShellLog = (line: string) => void

/** A logger that writes to the console and to the rotating on-disk log under `dataDir`. */
export function createShellLog(
  dataDir: string,
  options: { now?: () => Date; console?: (line: string) => void } = {}
): ShellLog {
  const now = options.now ?? (() => new Date())
  const echo = options.console ?? ((line: string) => console.log(line))
  const file = shellLogPath(dataDir)
  return (line) => {
    echo(line)
    try {
      mkdirSync(join(dataDir, 'logs'), { recursive: true, mode: 0o700 })
      try {
        if (statSync(file).size > SHELL_LOG_ROTATE_BYTES) renameSync(file, `${file}.1`)
      } catch {
        // No log yet.
      }
      appendFileSync(file, `${now().toISOString()} ${line.replace(/[\r\n]+/gu, ' ')}\n`, {
        mode: 0o600,
      })
    } catch {
      // Best effort: the console line above is still emitted.
    }
  }
}
