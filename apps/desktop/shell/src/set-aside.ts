import { readFileSync, renameSync } from 'node:fs'

/** Whether a read failed because nothing was saved yet, not because it could not be read. */
export const isMissing = (error: unknown): boolean =>
  (error as NodeJS.ErrnoException).code === 'ENOENT'

/**
 * A saved file's text; undefined when nothing was saved yet. Throws when the file is there but
 * cannot be read just now: it may be whole, so a save must be refused rather than replace it.
 */
export function readSaved(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    if (isMissing(error)) return undefined
    throw error
  }
}

/** Whether a saved file names a later format than this version writes: its choices are whole. */
export const isNewerFormat = (version: unknown, known: number): boolean =>
  typeof version === 'number' && version > known

/**
 * Moves a damaged saved file (never one that is only unreadable or from a newer version) aside as `<name>.corrupt-<time>`, so the save that follows never destroys what it held. Throws
 * when it cannot be moved: that save must not happen either.
 */
export function setAsideUnusable(path: string): void {
  try {
    renameSync(path, `${path}.corrupt-${Date.now()}`)
  } catch (error) {
    if (!isMissing(error)) throw error
  }
}
