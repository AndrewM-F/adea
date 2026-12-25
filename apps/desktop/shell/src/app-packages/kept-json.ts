// Reads the small JSON files app packages are kept in (the installed list, sources, trust, an
// app's own values). Only a file that isn't there means "nothing saved yet". A damaged one is
// moved aside as `<name>.corrupt-<time>`, so the next save can't replace what may still be
// recovered; one that can't be read, or that a newer Adea wrote, stays where it is and is refused,
// so nothing is saved over it.
import { readFileSync, renameSync } from 'node:fs'
import { basename } from 'node:path'

/** The file is there and must not be replaced: every save that would do so fails with this. */
class KeptFileError extends Error {
  constructor(path: string, reason: string) {
    super(`app_data_unreadable: ${basename(path)} (${reason})`)
  }
}

/**
 * The checked contents of `path`, or undefined when there is none (or a damaged one was moved
 * aside). `check` returns undefined for a shape no Adea wrote, and `'newer'` for a later one.
 */
export function readKeptJson<T extends object>(
  path: string,
  check: (raw: unknown) => T | 'newer' | undefined,
  /** Reads the text. An error of its own, with no system code, means the file is not one to use. */
  readText: () => string = () => readFileSync(path, 'utf8')
): T | undefined {
  let text: string | undefined
  try {
    text = readText()
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException
    if (code === 'ENOENT') return undefined
    if (code) throw new KeptFileError(path, code)
  }
  let value: T | 'newer' | undefined
  try {
    value = text === undefined ? undefined : check(JSON.parse(text))
  } catch {
    value = undefined
  }
  if (value === 'newer') throw new KeptFileError(path, 'newer version')
  if (value !== undefined) return value
  const aside = `${path}.corrupt-${Date.now()}`
  try {
    renameSync(path, aside)
  } catch (error) {
    throw new KeptFileError(path, (error as NodeJS.ErrnoException).code ?? 'error')
  }
  console.warn(`[app-packages] ${basename(path)} is damaged; moved to ${basename(aside)}`)
  return undefined
}
