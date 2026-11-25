/*
 * Repositories already cloned on this device. Source control used to count a repository as
 * cloned only when the runtime's registry had a record for it, and records are only minted when
 * a project is imported, so a checkout that was on disk before ADEA (~/Developer/Adea/control-plane)
 * listed as "not cloned yet" even though it was right there. This model finds those checkouts:
 * it lists the usual code folders, the folders around every registered repository, and their
 * subfolders a bounded depth down, through `dev.project.browse` with `remotes: true` (names and
 * redacted remote URLs only; listing grants nothing), and matches them to provider repositories
 * by any of their remotes, normalized so https, ssh, scp-like, `.git`, ports, and case all agree.
 *
 * Pure apart from the injected `browse`: no Solid, no runtime.
 */

/** One remote of a checkout, as the browse reply redacts it. */
export type CheckoutRemote = Readonly<{
  provider?: 'github' | 'gitlab' | 'other'
  host: string
  ownerPath: string
}>

/** A git checkout on this device and every remote it has configured, in config order. */
export type LocalClone = Readonly<{ path: string; remotes: readonly CheckoutRemote[] }>

/** One folder a browse reply lists. */
export type BrowsedFolder = Readonly<{
  name: string
  fullPath: string
  remotes?: readonly CheckoutRemote[]
}>

export type Browse = (directory: string) => Promise<readonly BrowsedFolder[] | undefined>

/**
 * The identity two spellings of one repository share: the host without user-info, port, or a
 * leading `www.`, and the path without slashes at either end or a `.git` suffix, both lowercased
 * (GitHub and GitLab paths are case-insensitive).
 */
export function remoteKey(host: string, path: string): string {
  const cleanHost = host
    .trim()
    .toLowerCase()
    .replace(/^[^@]*@/, '')
    .replace(/:\d+$/, '')
    .replace(/^www\./, '')
  const cleanPath = path
    .trim()
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '')
    .toLowerCase()
  return `${cleanHost}/${cleanPath}`
}

/** Folders that never hold a checkout worth listing. */
const SKIPPED = /^(node_modules|\.|library$|applications$|pictures$|music$|movies$|public$)/i

/** Home folders where code usually lives (the project picker's discovery roots). */
export const DEFAULT_CODE_ROOTS: readonly string[] = [
  '~/Developer/',
  '~/Projects/',
  '~/Code/',
  '~/dev/',
  '~/src/',
  '~/repos/',
  '~/git/',
  '~/GitHub/',
  '~/GitLab/',
  '~/workspace/',
]

const separatorOf = (path: string) => (path.includes('\\') && !path.includes('/') ? '\\' : '/')
const withoutTrailing = (path: string) => (path.length > 1 ? path.replace(/[\\/]+$/, '') : path)
const parentOf = (path: string): string | undefined => {
  const trimmed = withoutTrailing(path)
  const at = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  if (at <= 0) return undefined
  return trimmed.slice(0, at)
}
const inside = (path: string) => {
  const trimmed = withoutTrailing(path)
  return trimmed.endsWith('/') || trimmed.endsWith('\\')
    ? trimmed
    : `${trimmed}${separatorOf(trimmed)}`
}

/**
 * The folders to list, most specific first: the parent of every registered checkout (its
 * siblings are the likeliest clones: ~/Developer/Adea/adea puts ~/Developer/Adea first), each
 * checkout's own folder (a project bound to a folder of checkouts), then the usual code roots.
 * The home folder itself is never listed whole.
 */
export function discoveryRoots(
  knownRoots: readonly string[],
  codeRoots: readonly string[] = DEFAULT_CODE_ROOTS
): string[] {
  const roots: string[] = []
  const seen = new Set<string>()
  const add = (path: string | undefined) => {
    if (!path) return
    const listed = inside(path)
    const key = listed.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    roots.push(listed)
  }
  for (const root of knownRoots) add(parentOf(root))
  for (const root of knownRoots) add(root)
  for (const root of codeRoots) add(root)
  return roots
}

export type DiscoveryOptions = Readonly<{
  /** How many folder levels below a root are searched for checkouts. */
  maxDepth?: number
  /** At most this many folder listings per discovery, so a huge tree stays cheap. */
  maxListings?: number
}>

/**
 * Lists each root, keeps every folder that is a checkout (it has remotes), and descends into the
 * other folders breadth first, `maxDepth` levels at most and `maxListings` listings in all. A
 * checkout is never descended into, and a listing that fails (a root that does not exist) is
 * skipped. Checkouts are returned once each, in discovery order.
 */
export async function discoverLocalClones(
  browse: Browse,
  roots: readonly string[],
  options: DiscoveryOptions = {}
): Promise<LocalClone[]> {
  const maxDepth = options.maxDepth ?? 3
  const maxListings = options.maxListings ?? 60
  const clones = new Map<string, LocalClone>()
  const listed = new Set<string>()
  let listings = 0
  let level: string[] = [...roots]
  for (let depth = 1; depth <= maxDepth && level.length > 0; depth += 1) {
    const next: string[] = []
    for (const directory of level) {
      const key = inside(directory).toLowerCase()
      if (listed.has(key)) continue
      if (listings >= maxListings) return [...clones.values()]
      listed.add(key)
      listings += 1
      let entries: readonly BrowsedFolder[]
      try {
        entries = (await browse(inside(directory))) ?? []
      } catch {
        continue
      }
      for (const entry of entries) {
        if (SKIPPED.test(entry.name)) continue
        if (entry.remotes && entry.remotes.length > 0) {
          const path = withoutTrailing(entry.fullPath)
          if (!clones.has(path.toLowerCase()))
            clones.set(path.toLowerCase(), { path, remotes: entry.remotes })
          continue
        }
        next.push(entry.fullPath)
      }
    }
    level = next
  }
  return [...clones.values()]
}

/** A path under the home folder as `~/…`, for display. */
export function tildePath(path: string): string {
  const home = /^(\/Users\/[^/]+|\/home\/[^/]+|[A-Za-z]:\\Users\\[^\\]+)(?=[\\/]|$)/.exec(path)
  return home ? `~${path.slice(home[1]!.length)}` : path
}
