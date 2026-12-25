import { readFileSync, renameSync } from 'node:fs'
import { basename } from 'node:path'

/**
 * Parse a JSON state file. Absent, it is `fallback`. Unreadable or malformed,
 * it is also `fallback`, but no longer silently: the failure is logged by file
 * name and error class only (never contents), and a malformed file is moved
 * aside as `<name>.corrupt-<time>` so the next write cannot destroy what a
 * person could still recover.
 */
export function readStateFile(path: string, fallback: unknown): unknown {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      console.warn(
        `[desktop-state] cannot read ${basename(path)}: ${(error as NodeJS.ErrnoException).code ?? 'error'}`
      )
    return fallback
  }
  try {
    return JSON.parse(text)
  } catch {
    const aside = `${path}.corrupt-${Date.now()}`
    try {
      renameSync(path, aside)
      console.warn(`[desktop-state] ${basename(path)} is malformed; moved to ${basename(aside)}`)
    } catch {
      console.warn(`[desktop-state] ${basename(path)} is malformed`)
    }
    return fallback
  }
}
