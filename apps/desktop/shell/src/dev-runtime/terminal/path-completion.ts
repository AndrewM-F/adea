// Path completion for the Adea view input: the files and folders that
// complete the word being typed, listed from the terminal's working directory.
//
// The cwd is the one the authenticated shell wrapper last reported (or where
// the terminal started). Only names and whether each is a folder are returned;
// nothing is read from a file, and the listing reaches no further than the
// shell itself could with `ls`.
import { readdirSync, statSync, type Dirent } from 'node:fs'
import { isAbsolute, join } from 'node:path'

export type PathCompletion = Readonly<{ value: string; directory: boolean }>

export type PathCompletionDeps = Readonly<{
  home: string | undefined
  readdir: (path: string) => Dirent[]
  isDirectory: (path: string) => boolean
}>

const MAX_PREFIX = 1024

function nodePathCompletionDeps(home = process.env.HOME): PathCompletionDeps {
  return {
    home,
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
 * folder ends with `/`, so accepting one keeps completing inside it.
 */
export function completePath(
  input: { cwd: string; prefix: string; limit?: number },
  deps: PathCompletionDeps = nodePathCompletionDeps()
): PathCompletion[] {
  const prefix = input.prefix
  if (prefix.length > MAX_PREFIX || /[\0\n]/.test(prefix) || !isAbsolute(input.cwd)) return []
  const slash = prefix.lastIndexOf('/')
  const typedDir = slash < 0 ? '' : prefix.slice(0, slash + 1)
  const partial = slash < 0 ? prefix : prefix.slice(slash + 1)
  let directory: string
  if (typedDir === '') directory = input.cwd
  else if (typedDir.startsWith('~/') || typedDir === '~/') {
    if (!deps.home) return []
    directory = join(deps.home, typedDir.slice(2))
  } else if (typedDir.startsWith('/')) directory = typedDir
  else directory = join(input.cwd, typedDir)
  let entries: Dirent[]
  try {
    entries = deps.readdir(directory)
  } catch {
    return []
  }
  const showHidden = partial.startsWith('.')
  const matches: PathCompletion[] = []
  for (const entry of entries) {
    const name = entry.name
    if (!name.startsWith(partial) || (!showHidden && name.startsWith('.'))) continue
    const isDirectory =
      entry.isDirectory() || (entry.isSymbolicLink() && deps.isDirectory(join(directory, name)))
    matches.push({ value: `${typedDir}${name}${isDirectory ? '/' : ''}`, directory: isDirectory })
  }
  const limit = Math.max(1, Math.min(200, input.limit ?? 50))
  return matches
    .toSorted((a, b) => Number(b.directory) - Number(a.directory) || a.value.localeCompare(b.value))
    .slice(0, limit)
}
