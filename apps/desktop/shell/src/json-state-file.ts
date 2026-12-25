import { readFileSync, renameSync } from 'node:fs'
import { basename } from 'node:path'

/**
 * The JSON object in a small state file, for a change that keeps the rest of it. Only a missing file
 * reads as nothing saved. A damaged one is moved aside as `<name>.corrupt-<time>`, so the write that
 * follows cannot destroy it. A file that cannot be read, or moved aside, throws: its contents may be
 * whole, so the caller must not write over them.
 */
export function readJsonStateForUpdate(path: string): Record<string, unknown> | undefined {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  try {
    const value: unknown = JSON.parse(text)
    if (value !== null && typeof value === 'object' && !Array.isArray(value))
      return value as Record<string, unknown>
  } catch {
    // Damaged: kept aside below.
  }
  const aside = `${path}.corrupt-${Date.now()}`
  renameSync(path, aside)
  console.warn(`[desktop-state] ${basename(path)} is malformed; moved to ${basename(aside)}`)
  return undefined
}
