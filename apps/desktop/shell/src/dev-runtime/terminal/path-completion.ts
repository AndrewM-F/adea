// Path completion for the Adea view input: the files and folders that
// complete the word being typed, listed from the terminal's working directory.
//
// The cwd is the one the authenticated shell wrapper last reported (or where
// the terminal started). Only names and whether each is a folder are returned;
// nothing is read from a file, and the listing reaches no further than the
// shell itself could with `ls`.
//
// On Windows a typed word may use either separator and start with a drive
// (C:\) or a UNC share; names match without case, as the file system does.
import { readdirSync, statSync, type Dirent } from 'node:fs'
import { homedir } from 'node:os'
import { posix, win32 } from 'node:path'

export type PathCompletion = Readonly<{ value: string; directory: boolean }>

export type PathCompletionDeps = Readonly<{
  /** The platform whose paths are completed. Only 'win32' changes the rules; unset is POSIX. */
  platform?: NodeJS.Platform
  home: string | undefined
  readdir: (path: string) => Dirent[]
  isDirectory: (path: string) => boolean
}>

const MAX_PREFIX = 1024

export function nodePathCompletionDeps(
  platform: NodeJS.Platform = process.platform
): PathCompletionDeps {
  return {
    platform,
    home: platform === 'win32' ? (process.env.USERPROFILE ?? homedir()) : process.env.HOME,
    readdir: (path) => readdirSync(path, { withFileTypes: true }),
    isDirectory: (path) => {
      try {
        return statSync(path).isDirectory()
      } catch {
        return false
      }
    },
  }
}

/**
 * Entries that complete `prefix` (the word as typed: relative, absolute or
 * `~/…`) from `cwd`. Hidden entries show only when the typed name starts with
 * a dot. Folders come first; each value keeps the typed directory part and a
 * folder ends with `/` (on Windows, the separator the person typed, else `\`),
 * so accepting one keeps completing inside it.
 */
export function completePath(
  input: { cwd: string; prefix: string; limit?: number },
  deps: PathCompletionDeps = nodePathCompletionDeps()
): PathCompletion[] {
  const prefix = input.prefix
  const windows = deps.platform === 'win32'
  const paths = windows ? win32 : posix
  if (prefix.length > MAX_PREFIX || /[\0\n]/.test(prefix) || !paths.isAbsolute(input.cwd)) return []
  const slash = windows
    ? Math.max(prefix.lastIndexOf('/'), prefix.lastIndexOf('\\'))
    : prefix.lastIndexOf('/')
  const typedDir = slash < 0 ? '' : prefix.slice(0, slash + 1)
  const partial = slash < 0 ? prefix : prefix.slice(slash + 1)
  const separator = slash < 0 ? (windows ? '\\' : '/') : prefix[slash]!
  let directory: string
  if (typedDir === '') directory = input.cwd
  else if (typedDir.startsWith('~/') || (windows && typedDir.startsWith('~\\'))) {
    if (!deps.home) return []
    directory = paths.join(deps.home, typedDir.slice(2))
  } else if (!windows && typedDir.startsWith('/')) directory = typedDir
  // On Windows, resolve also places \folder on the cwd's drive and C:folder on drive C.
  else directory = windows ? win32.resolve(input.cwd, typedDir) : posix.join(input.cwd, typedDir)
  let entries: Dirent[]
  try {
    entries = deps.readdir(directory)
  } catch {
    return []
  }
  const showHidden = partial.startsWith('.')
  const lowerPartial = partial.toLowerCase()
  const matches: PathCompletion[] = []
  for (const entry of entries) {
    const name = entry.name
    const starts = windows ? name.toLowerCase().startsWith(lowerPartial) : name.startsWith(partial)
    if (!starts || (!showHidden && name.startsWith('.'))) continue
    const isDirectory =
      entry.isDirectory() ||
      (entry.isSymbolicLink() && deps.isDirectory(paths.join(directory, name)))
    matches.push({
      value: `${typedDir}${name}${isDirectory ? separator : ''}`,
      directory: isDirectory,
    })
  }
  const limit = Math.max(1, Math.min(200, input.limit ?? 50))
  return matches
    .toSorted((a, b) => Number(b.directory) - Number(a.directory) || a.value.localeCompare(b.value))
    .slice(0, limit)
}
