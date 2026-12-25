// One change to a shared store at a time, across the processes of this user (the app, `adea serve`
// and other `adea` commands): each reads what is there and writes it back, so two at once would
// lose one of the changes.
import { closeSync, mkdirSync, openSync, rmSync, statSync } from 'node:fs'
import { dirname } from 'node:path'

/**
 * Runs `change` while no other process holds `path`, waiting up to `waitMs` for one that does. A
 * lock older than `staleMs` is a crash's and is taken over. `change` hears whether it runs alone:
 * a lock that cannot be made (a full disk) or stays held does not stop it here.
 */
export function withChangeLock<T>(
  path: string,
  change: (alone: boolean) => T,
  options: Readonly<{ waitMs: number; staleMs: number }>
): T {
  const giveUpAt = performance.now() + options.waitMs
  let held = false
  while (!held && performance.now() < giveUpAt) {
    try {
      closeSync(openSync(path, 'wx', 0o600))
      held = true
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      else if (code !== 'EEXIST') break
      else
        try {
          if (Date.now() - statSync(path).mtimeMs > options.staleMs) rmSync(path)
          else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2)
        } catch {
          // Released in between: try again.
        }
    }
  }
  try {
    return change(held)
  } finally {
    if (held) rmSync(path, { force: true })
  }
}
