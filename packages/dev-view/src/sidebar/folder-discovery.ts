/*
 * Folders on this device that a project search finds without a typed path. The picker lists the
 * home folder and the usual places code lives (~/Developer, ~/Projects, ~/code, …) one or two
 * levels deep through `dev.project.browse`, which reads names only and grants nothing, so typing
 * "adea" finds ~/Developer/Adea/adea the way T3 Code's add-project search finds a folder once you
 * browse to it.
 */
import type { FilesystemBrowseEntry } from './t3-browse-path'

/** Home folders worth looking inside, lowercased. Code folders get a second level. */
const CODE_ROOTS = new Set([
  'developer',
  'development',
  'dev',
  'projects',
  'project',
  'code',
  'src',
  'source',
  'repos',
  'repositories',
  'git',
  'github',
  'gitlab',
  'workspace',
  'workspaces',
  'work',
  'sites',
])
/** Home folders searched one level only: they hold more than code. */
const SHALLOW_ROOTS = new Set(['desktop', 'documents'])

/** At most this many folder listings per discovery, so a huge home folder stays cheap. */
export const DISCOVERY_LISTING_LIMIT = 80
/** Folders whose names say they are not a project. */
const SKIPPED = /^(node_modules|\.|library$|applications$|pictures$|music$|movies$|public$)/i

export type DiscoveredFolder = Readonly<{
  name: string
  fullPath: string
  /** 1 for a folder in home, 2 for one inside a code root, and so on. */
  depth: number
}>

type Browse = (directoryPath: string) => Promise<readonly FilesystemBrowseEntry[] | undefined>

const separator = (path: string) => (path.includes('\\') && !path.includes('/') ? '\\' : '/')
/** The folder's path with a trailing separator, which `dev.project.browse` lists inside. */
const inside = (entry: FilesystemBrowseEntry) => `${entry.fullPath}${separator(entry.fullPath)}`

/**
 * Lists home, then the code and shallow roots in it, then each code root's folders, breadth
 * first, never more than `DISCOVERY_LISTING_LIMIT` listings. A listing that fails is skipped.
 */
export async function discoverFolders(
  browse: Browse,
  limit = DISCOVERY_LISTING_LIMIT
): Promise<readonly DiscoveredFolder[]> {
  const found = new Map<string, DiscoveredFolder>()
  let listings = 0
  const list = async (directory: string): Promise<readonly FilesystemBrowseEntry[]> => {
    if (listings >= limit) return []
    listings += 1
    try {
      return (await browse(directory)) ?? []
    } catch {
      return []
    }
  }
  const keep = (entry: FilesystemBrowseEntry, depth: number) => {
    if (SKIPPED.test(entry.name) || found.has(entry.fullPath)) return false
    found.set(entry.fullPath, { name: entry.name, fullPath: entry.fullPath, depth })
    return true
  }

  const home = await list('~/')
  const codeRoots: FilesystemBrowseEntry[] = []
  const shallowRoots: FilesystemBrowseEntry[] = []
  for (const entry of home) {
    if (!keep(entry, 1)) continue
    const key = entry.name.toLowerCase()
    if (CODE_ROOTS.has(key)) codeRoots.push(entry)
    else if (SHALLOW_ROOTS.has(key)) shallowRoots.push(entry)
  }
  const level2 = await Promise.all(
    [...codeRoots, ...shallowRoots].map(async (root) => ({
      root,
      entries: await list(inside(root)),
    }))
  )
  const nested: FilesystemBrowseEntry[] = []
  for (const { root, entries } of level2) {
    const deep = codeRoots.includes(root)
    for (const entry of entries) if (keep(entry, 2) && deep) nested.push(entry)
  }
  // A code root's folders are often groups (~/Developer/Adea/adea): one more level, in batches.
  for (let start = 0; start < nested.length; start += 8) {
    if (listings >= limit) break
    const batch = nested.slice(start, start + 8)
    const results = await Promise.all(batch.map((entry) => list(inside(entry))))
    for (const entries of results) for (const entry of entries) keep(entry, 3)
  }
  return [...found.values()]
}

/**
 * The discovered folders whose name matches the query: whole name, then name prefix, then a word
 * inside the name, then anywhere in the path; shallower first within a rank. Folders already
 * offered (recent ones) are left out.
 */
export function searchDiscoveredFolders(
  folders: readonly DiscoveredFolder[],
  query: string,
  options: Readonly<{ exclude?: ReadonlySet<string>; limit?: number }> = {}
): DiscoveredFolder[] {
  const needle = query.trim().toLowerCase()
  if (needle.length < 2) return []
  const rank = (folder: DiscoveredFolder): number => {
    const name = folder.name.toLowerCase()
    if (name === needle) return 0
    if (name.startsWith(needle)) return 1
    if (name.split(/[\s._-]+/).some((word) => word.startsWith(needle))) return 2
    if (name.includes(needle)) return 3
    return -1
  }
  return folders
    .filter((folder) => !options.exclude?.has(folder.fullPath))
    .map((folder) => ({ folder, rank: rank(folder) }))
    .filter((entry) => entry.rank >= 0)
    .toSorted(
      (left, right) =>
        left.rank - right.rank ||
        left.folder.depth - right.folder.depth ||
        left.folder.fullPath.length - right.folder.fullPath.length
    )
    .slice(0, options.limit ?? 8)
    .map((entry) => entry.folder)
}
