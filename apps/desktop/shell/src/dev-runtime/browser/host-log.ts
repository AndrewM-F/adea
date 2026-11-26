// The browser host log: a packaged app discards its children's stderr, so Chrome's own stderr and
// the lane engine's failures are appended here instead.
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { dirname } from 'node:path'

/** Past this size the host log moves to `.1` (replacing the older one) before the next line. */
const HOST_LOG_ROTATE_BYTES = 1024 * 1024
const HOST_LOG_LINE_MAX = 2000

/**
 * Appends the host's stderr to `path`, owner-only and rotated once. A packaged app discards its
 * children's stderr, so a Chrome that would not start or crashed left no trace at all.
 */
export function hostLogWriter(path: string): (chunk: string) => void {
  return (chunk) => {
    try {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      try {
        if (statSync(path).size > HOST_LOG_ROTATE_BYTES) renameSync(path, `${path}.1`)
      } catch {
        // No log yet.
      }
      const at = new Date().toISOString()
      const lines = chunk
        .split(/\r?\n/u)
        .filter((line) => line.trim().length > 0)
        .map((line) => `${at} ${line.slice(0, HOST_LOG_LINE_MAX)}\n`)
      if (lines.length > 0) appendFileSync(path, lines.join(''), { mode: 0o600 })
    } catch {
      // Best effort: a log that cannot be written must not take the lane down.
    }
  }
}
