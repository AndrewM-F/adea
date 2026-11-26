// Removes a test's scratch folder. On Windows a file another handle still holds (a SQLite store
// whose statement the collector has not finalized yet, an antivirus scan) fails with EBUSY or
// EPERM for a moment, so the removal collects garbage and tries again before it gives up.
import { rmSync } from 'node:fs'

const TRANSIENT = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY', 'EACCES'])
const ATTEMPTS = 10

export function removeScratch(path: string): void {
  for (let attempt = 1; ; attempt += 1) {
    try {
      rmSync(path, { recursive: true, force: true })
      return
    } catch (error) {
      const code = (error as { code?: unknown }).code
      if (attempt >= ATTEMPTS || typeof code !== 'string' || !TRANSIENT.has(code)) throw error
      Bun.gc(true)
      Bun.sleepSync(25 * attempt)
    }
  }
}
