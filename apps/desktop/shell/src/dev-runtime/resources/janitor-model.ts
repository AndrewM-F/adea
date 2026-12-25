// Machine-wide janitor model (owner follow-up #3): the pure half of the
// janitor — section roots, path-derived ids, display labels, worktree-list
// filtering, the bounded size walk, plan digests, and trash naming — over an
// injected filesystem seam, so the safety properties are testable without a
// real filesystem.
//
// Safety contract (spec "Machine-wide janitor"):
// - The scan universe is closed over the well-known junk roots plus git
//   worktrees of every repository the bounded home search or the configured
//   scan roots reach, wherever those worktrees live. Only first-level entries
//   of a junk root are listed; symlinked entries are skipped, never followed.
// - Every disposal re-proves the item's on-disk identity (device + inode)
//   immediately before acting, and the default disposal is the platform Trash.
// - Sizes are computed with bounded budgets; an unmeasured item stays
//   unknown, never zero.
import { createHash } from 'node:crypto'

export type JanitorIdentity = Readonly<{ device: string; inode: string }>

/** The minimal filesystem surface the janitor reads; tests script it. */
export type JanitorFsEntry = Readonly<{
  isDirectory: boolean
  isFile: boolean
  isSymbolicLink: boolean
  identity: JanitorIdentity
  /** Preferred byte estimate: allocated blocks when reported, else size. */
  bytes: number
  mtimeMs: number
  /** When the entry was last written, renamed or put here; unpacking or moving a file keeps its old
   * `mtimeMs`. */
  ctimeMs?: number
}>

export type JanitorFs = Readonly<{
  lstat(path: string): JanitorFsEntry | undefined
  readdir(path: string): readonly string[]
  rename(from: string, to: string): void
  removeRecursive(path: string): void | Promise<void>
  /** First bytes of a small regular file (a worktree's `.git` pointer);
   * absent when unreadable. Optional so a scripted filesystem may omit it. */
  readText?(path: string): string | undefined
}>

export type JanitorSectionKind =
  | 'derived_data'
  | 'xcode'
  | 'dev_cache'
  | 'build_artifacts'
  | 'cache'
  | 'logs'
  | 'temp'
  | 'trash'
  | 'worktree'

export type JanitorDisposal = 'trash' | 'trash_empty' | 'prune'

/** The closed scan universe: four well-known junk roots under the home
 * directory. The Trash root itself and the home are never items. */
export function janitorSectionRoots(
  home: string
): Readonly<
  Record<
    Exclude<JanitorSectionKind, 'worktree' | 'xcode' | 'dev_cache' | 'temp' | 'build_artifacts'>,
    string
  >
> {
  return {
    derived_data: `${home}/Library/Developer/Xcode/DerivedData`,
    cache: `${home}/Library/Caches`,
    logs: `${home}/Library/Logs`,
    trash: `${home}/.Trash`,
  }
}

/** One more well-known junk location. `children` lists the first-level
 * entries of `root` (each its own item); `self` offers `root` itself as one
 * item. `minAgeMs` keeps recent entries out (shared temp space). */
export type JanitorExtraRoot = Readonly<{
  section: 'xcode' | 'dev_cache' | 'temp'
  root: string
  mode: 'children' | 'self'
  /** Item label for `self`; the prefix before the entry name for `children`. */
  label: string
  minAgeMs?: number
  /** Entry names (prefix match) a `children` root never offers. */
  skipPrefixes?: readonly string[]
}>

const DAY_MS = 86_400_000
/** Shared temp entries younger than this are never offered. */
export const TEMP_MIN_AGE_MS = DAY_MS

/** The rest of the closed junk universe: rebuildable developer-tool caches,
 * Xcode archives and device-support leftovers, and stale shared temp entries.
 * Every one is a fixed path under the home (or the shared temp root); the
 * scan never walks outside these roots, and each item is disposed of the same
 * proven, recoverable way as the four primary roots. */
export function janitorExtraRoots(
  home: string,
  tmpRoot = '/private/tmp'
): readonly JanitorExtraRoot[] {
  const xcode = `${home}/Library/Developer/Xcode`
  return [
    { section: 'xcode', root: `${xcode}/Archives`, mode: 'children', label: 'Archives' },
    ...(['iOS', 'watchOS', 'tvOS', 'visionOS'] as const).map(
      (platform) =>
        ({
          section: 'xcode',
          root: `${xcode}/${platform} DeviceSupport`,
          mode: 'children',
          label: `${platform} DeviceSupport`,
        }) as const
    ),
    {
      section: 'xcode',
      root: `${home}/Library/Developer/CoreSimulator/Caches`,
      mode: 'children',
      label: 'Simulator caches',
    },
    { section: 'dev_cache', root: `${home}/.npm/_cacache`, mode: 'self', label: 'npm cache' },
    {
      section: 'dev_cache',
      root: `${home}/.bun/install/cache`,
      mode: 'self',
      label: 'Bun install cache',
    },
    { section: 'dev_cache', root: `${home}/.pnpm-store`, mode: 'self', label: 'pnpm store' },
    {
      section: 'dev_cache',
      root: `${home}/Library/pnpm/store`,
      mode: 'self',
      label: 'pnpm store (Library)',
    },
    {
      section: 'dev_cache',
      root: `${home}/.yarn/berry/cache`,
      mode: 'self',
      label: 'Yarn cache',
    },
    {
      section: 'dev_cache',
      root: `${home}/.cargo/registry/cache`,
      mode: 'self',
      label: 'Cargo download cache',
    },
    {
      section: 'dev_cache',
      root: `${home}/.cargo/registry/src`,
      mode: 'self',
      label: 'Cargo extracted sources',
    },
    { section: 'dev_cache', root: `${home}/.gradle/caches`, mode: 'self', label: 'Gradle caches' },
    {
      section: 'dev_cache',
      root: `${home}/.m2/repository`,
      mode: 'self',
      label: 'Maven repository',
    },
    { section: 'dev_cache', root: `${home}/.node-gyp`, mode: 'self', label: 'node-gyp headers' },
    { section: 'dev_cache', root: `${home}/.cache`, mode: 'children', label: '~/.cache' },
    {
      section: 'temp',
      root: tmpRoot,
      mode: 'children',
      label: 'tmp',
      minAgeMs: TEMP_MIN_AGE_MS,
      skipPrefixes: ['.', 'com.apple.', 'launchd', 'powerlog', 'CoreSimulator', 'TemporaryItems'],
    },
  ]
}

/** Stable, path-derived id: a compact sha256 of the canonical path. The host
 * binds authority through the plan, not the id, so a truncated digest is
 * enough; it stays deterministic across scans so the sheet can hold a
 * selection. */
export function janitorItemId(canonicalPath: string): string {
  return `jn-${createHash('sha256').update(canonicalPath).digest('hex').slice(0, 32)}`
}

/** Home-abbreviated display path; the absolute path never leaves the host. */
export function janitorPathLabel(home: string, absolutePath: string): string {
  if (absolutePath === home) return '~'
  if (absolutePath.startsWith(`${home}/`)) return `~${absolutePath.slice(home.length)}`
  return absolutePath
}

export type JanitorScanEntry = Readonly<{
  id: string
  section: JanitorSectionKind
  canonicalPath: string
  pathLabel: string
  label: string
  disposal: JanitorDisposal
  identity: JanitorIdentity
  /** Entry stat facts available at discovery time. */
  modifiedAt?: string
  isDirectory: boolean
  /** Modification time proven at discovery; a stale-artifact item is skipped
   * at commit when the directory changed after it (something used it). */
  scanMtimeMs?: number
  worktree?: Readonly<{
    branchLabel?: string
    prunableReason?: string
    repoLabel?: string
    registered: false
  }>
}>

type JanitorWorktreeInput = Readonly<{
  path: string
  branchRef?: string
  detached: boolean
  bare: boolean
  locked: boolean
  prunable?: string
}>

export type JanitorWorktreeFilterInput = Readonly<{
  /** `git worktree list --porcelain` entries for one repository root. */
  entries: readonly JanitorWorktreeInput[]
  /** The scan root itself — its primary checkout is never an item. */
  root: string
  /** Canonical roots Adea already registers; those keep their own lifecycle. */
  registeredRoots: readonly string[]
  home: string
}>

export type JanitorWorktreeCandidate = Readonly<{
  canonicalPath: string
  label: string
  pathLabel: string
  disposal: JanitorDisposal
  branchLabel?: string
  prunableReason?: string
  /** The repository's name (basename of the primary checkout). */
  repoLabel: string
}>

/** The worktree half of the closed scan universe: unregistered worktrees of
 * one repository root. The primary checkout and every Adea-registered root
 * are never candidates, and a locked worktree never is — the lock is the
 * user's own pin, and Git itself would refuse to prune it. A prunable entry
 * (Git says the directory is gone) is a prune candidate; a real directory is
 * a move-to-Trash candidate, with the host proving existence (and capturing
 * the identity the commit re-proves) before the item is listed. */
export function janitorWorktreeCandidates(
  input: JanitorWorktreeFilterInput
): readonly JanitorWorktreeCandidate[] {
  const registered = new Set(input.registeredRoots)
  const candidates: JanitorWorktreeCandidate[] = []
  for (const [index, entry] of input.entries.entries()) {
    if (entry.bare || entry.locked) continue
    const primary = index === 0
    if (primary || registered.has(entry.path)) continue
    const branchLabel = branchLabelOf(entry)
    if (entry.prunable === undefined) {
      // Git lists the worktree as healthy: a real directory the user may want
      // to reclaim. The host lists it only after lstat proves the directory,
      // so a stale registry race never surfaces a nonexistent path.
      candidates.push({
        canonicalPath: entry.path,
        label: branchLabel ?? basenameOf(entry.path),
        ...(branchLabel !== undefined ? { branchLabel } : {}),
        disposal: 'trash',
        pathLabel: janitorPathLabel(input.home, entry.path),
        repoLabel: basenameOf(input.root),
      })
      continue
    }
    candidates.push({
      canonicalPath: entry.path,
      label: branchLabel ?? basenameOf(entry.path),
      ...(branchLabel !== undefined ? { branchLabel } : {}),
      ...(entry.prunable !== undefined ? { prunableReason: entry.prunable } : {}),
      disposal: 'prune',
      pathLabel: janitorPathLabel(input.home, entry.path),
      repoLabel: basenameOf(input.root),
    })
  }
  return candidates
}

function branchLabelOf(entry: JanitorWorktreeInput): string | undefined {
  if (entry.branchRef) return entry.branchRef.replace(/^refs\/heads\//, '')
  if (entry.detached) return 'detached'
  return undefined
}

export function basenameOf(path: string): string {
  const index = path.lastIndexOf('/')
  return index >= 0 ? path.slice(index + 1) : path
}

export type JanitorWorktreePorcelainEntry = Readonly<{
  path: string
  branchRef?: string
  detached: boolean
  bare: boolean
  locked: boolean
  prunable?: string
}>

/** Minimal `git worktree list --porcelain` field parser for the janitor:
 * attribute lines are matched exactly, so hostile path text can never become
 * an attribute. */
export function parseWorktreePorcelain(stdout: string): readonly JanitorWorktreePorcelainEntry[] {
  const entries: JanitorWorktreePorcelainEntry[] = []
  let current:
    | {
        path: string
        branchRef?: string
        detached: boolean
        bare: boolean
        locked: boolean
        prunable?: string
      }
    | undefined
  for (const line of stdout.split('\n')) {
    if (line.length === 0) {
      if (current) entries.push(current)
      current = undefined
      continue
    }
    if (line.startsWith('worktree ')) {
      if (current) entries.push(current)
      current = {
        path: line.slice('worktree '.length),
        detached: false,
        bare: false,
        locked: false,
      }
      continue
    }
    if (!current) continue
    if (line.startsWith('branch ')) current.branchRef = line.slice('branch '.length)
    else if (line === 'detached') current.detached = true
    else if (line === 'bare') current.bare = true
    // `git worktree lock --reason` adds the reason after the attribute.
    else if (line === 'locked' || line.startsWith('locked ')) current.locked = true
    else if (line.startsWith('prunable ')) current.prunable = line.slice('prunable '.length)
  }
  if (current) entries.push(current)
  return entries
}

/** Cooperation hooks for the long filesystem walks. `yieldNow` hands the
 * event loop back (the host stays responsive while a large home is walked);
 * `aborted` lets a newer scan, or the owner's stop, end a walk early. */
export type JanitorCooperation = Readonly<{
  yieldNow?: () => Promise<void>
  aborted?: () => boolean
}>

/** Bounded byte walk: no symlink follow, bounded depth, a shared deadline,
 * and per-walk entry budget. Returns measured bytes, `stale` when the budget
 * ran out (keeping any previous answer), and `unreadable` when the entry
 * itself cannot be proven. */
export async function measureBytes(
  fs: JanitorFs,
  root: string,
  budget: Readonly<{ deadlineMs: number; maxEntries: number; maxDepth: number }>,
  now: () => number,
  cooperation: JanitorCooperation = {}
): Promise<
  | { state: 'measured'; bytes: number }
  | { state: 'stale'; bytes: number | undefined }
  | { state: 'unreadable' }
> {
  const presented = fs.lstat(root)
  if (!presented || presented.isSymbolicLink) return { state: 'unreadable' }
  if (!presented.isDirectory) return { state: 'measured', bytes: presented.bytes }
  let total = 0
  let entries = 0
  const stack: Readonly<{ path: string; depth: number }>[] = [{ path: root, depth: 0 }]
  while (stack.length > 0) {
    const current = stack.pop() as { path: string; depth: number }
    await cooperation.yieldNow?.()
    let names: readonly string[]
    try {
      names = fs.readdir(current.path)
    } catch {
      continue // An unreadable subdirectory contributes nothing.
    }
    for (const name of names) {
      entries += 1
      if (entries % 64 === 0) await cooperation.yieldNow?.()
      if (entries > budget.maxEntries || now() > budget.deadlineMs) {
        return { state: 'stale', bytes: undefined }
      }
      const child = fs.lstat(`${current.path}/${name}`)
      if (!child || child.isSymbolicLink) continue
      if (child.isDirectory) {
        total += child.bytes
        if (current.depth < budget.maxDepth) {
          stack.push({ path: `${current.path}/${name}`, depth: current.depth + 1 })
        }
      } else {
        total += child.bytes
      }
    }
  }
  return { state: 'measured', bytes: total }
}

/** Bounds of one shared-temp proof; past them the entry is not offered. */
const TEMP_PROOF_MAX_ENTRIES = 20_000
const TEMP_CHECKOUT_DEPTH = 2

/** Whether a shared-temp entry is provably left over: nothing in it changed or
 * was put there since `since`, and it holds no socket or pipe (a running program's, such as a
 * terminal multiplexer's), no other disk mounted inside, and no Git checkout.
 * A folder's own change time says nothing about files being written inside it.
 * `unproven` when the bounds end the walk or a folder cannot be read. */
export async function proveLeftoverTemp(
  fs: JanitorFs,
  root: string,
  since: number,
  deadlineMs: number,
  now: () => number,
  cooperation: JanitorCooperation = {}
): Promise<'leftover' | 'in_use' | 'unproven'> {
  const presented = fs.lstat(root)
  if (!presented) return 'unproven'
  const settled = (entry: JanitorFsEntry): boolean =>
    (entry.isDirectory || entry.isFile || entry.isSymbolicLink) &&
    entry.identity.device === presented.identity.device &&
    !(Math.max(entry.mtimeMs, entry.ctimeMs ?? 0) > since)
  if (!settled(presented)) return 'in_use'
  if (!presented.isDirectory) return 'leftover'
  let entries = 0
  const queue: Readonly<{ path: string; depth: number }>[] = [{ path: root, depth: 0 }]
  for (const current of queue) {
    let names: readonly string[]
    try {
      names = fs.readdir(current.path)
    } catch {
      return 'unproven'
    }
    if (current.depth <= TEMP_CHECKOUT_DEPTH && names.includes('.git')) return 'in_use'
    for (const name of names) {
      entries += 1
      if (entries % 64 === 0) await cooperation.yieldNow?.()
      if (entries > TEMP_PROOF_MAX_ENTRIES || now() > deadlineMs) return 'unproven'
      const path = `${current.path}/${name}`
      const child = fs.lstat(path)
      if (!child) continue
      if (!settled(child)) return 'in_use'
      if (child.isDirectory && !child.isSymbolicLink) queue.push({ path, depth: current.depth + 1 })
    }
  }
  return 'leftover'
}

/** Canonical plan digest (registry `sha256`): key order sorted so the same
 * facts always produce the same digest across plan and commit. */
export function janitorPlanDigest(
  facts: readonly Readonly<{
    id: string
    /** `delete`: a quick clean removes the item for good instead of its usual disposal. */
    disposal: JanitorDisposal | 'delete'
    identity: JanitorIdentity
  }>[],
  generation: number
): string {
  const sorted = facts.toSorted((left, right) =>
    left.id < right.id ? -1 : left.id > right.id ? 1 : 0
  )
  const canonical = JSON.stringify({
    generation,
    items: sorted.map((fact) => ({
      disposal: fact.disposal,
      id: fact.id,
      identity: { device: fact.identity.device, inode: fact.identity.inode },
    })),
  })
  return createHash('sha256').update(canonical).digest('hex')
}

/** The Trash destination name: recognizable, and unique inside the Trash
 * without overwriting anything (`name`, `name-2`, `name-3`, …). A Mac disk
 * treats two letter cases, and two spellings of an accent, as one name. */
export function trashDestinationName(existing: readonly string[], base: string): string {
  const same = (name: string): string => name.normalize('NFC').toLowerCase()
  const taken = new Set(existing.map(same))
  if (!taken.has(same(base))) return base
  for (let index = 2; ; index += 1) {
    const candidate = `${base}-${index}`
    if (!taken.has(same(candidate))) return candidate
  }
}

/** Identity re-proof: the on-disk entry must still be the exact directory
 * (device + inode) the scan proved, and never a symlink. */
export function identityMatches(
  presented: JanitorFsEntry | undefined,
  expected: JanitorIdentity,
  requireDirectory: boolean
): boolean {
  if (!presented || presented.isSymbolicLink) return false
  if (requireDirectory && !presented.isDirectory) return false
  return (
    presented.identity.device === expected.device && presented.identity.inode === expected.inode
  )
}

/** Whether nothing is at `path`, proven by listing the nearest folder above it
 * that exists. A path inside a folder this user may not open is not proven. */
export function provenGone(fs: JanitorFs, path: string): boolean {
  let child = path
  while (fs.lstat(child) === undefined) {
    const parent = child.slice(0, child.lastIndexOf('/')) || '/'
    if (parent === child) return false
    if (fs.lstat(parent)) {
      try {
        return !fs.readdir(parent).includes(basenameOf(child))
      } catch {
        return false
      }
    }
    child = parent
  }
  return false
}

/** ISO modified time from an entry stat; unprovable stays absent. */
export function modifiedAtOf(mtimeMs: number, now: () => number): string | undefined {
  if (!Number.isFinite(mtimeMs) || mtimeMs <= 0 || mtimeMs > now()) return undefined
  return new Date(mtimeMs).toISOString()
}

/** A worktree path the janitor may ever offer: absolute and canonical, never
 * the home itself, an ancestor of the home, anything under `~/Library`, or the
 * Trash. Git lists whatever path a worktree was registered at, so the filter
 * is the janitor's own, not Git's. */
export function worktreePathAllowed(home: string, path: string): boolean {
  if (!path.startsWith('/') || path.split('/').some((part) => part === '.' || part === '..')) {
    return false
  }
  const trimmed = path.replace(/\/+$/, '')
  if (trimmed === '' || trimmed === home) return false
  if (home.startsWith(`${trimmed}/`)) return false
  for (const protectedRoot of [`${home}/Library`, `${home}/.Trash`]) {
    if (trimmed === protectedRoot || trimmed.startsWith(`${protectedRoot}/`)) return false
  }
  return true
}

/** Tells whether a path is a checkout someone registered, or a folder that holds
 * one. Compared by path and by on-disk identity: Git may list a checkout in
 * another letter case than the one Adea registered it under. */
export function registeredCheckoutGuard(
  fs: JanitorFs,
  roots: readonly string[]
): (path: string, presented: JanitorFsEntry | undefined) => boolean {
  const paths = new Set<string>()
  const identities = new Set<string>()
  for (const root of roots) {
    let path = root.replace(/\/+$/, '')
    while (path !== '' && !paths.has(path)) {
      paths.add(path)
      const entry = fs.lstat(path)
      if (entry) identities.add(`${entry.identity.device}:${entry.identity.inode}`)
      path = path.slice(0, Math.max(0, path.lastIndexOf('/')))
    }
  }
  return (path, presented) =>
    paths.has(path) ||
    (presented !== undefined &&
      identities.has(`${presented.identity.device}:${presented.identity.inode}`))
}

/** The bounds of the home-wide repository search. */
export type JanitorDiscoveryLimits = Readonly<{
  /** Directory levels below a search root that may hold a repository. */
  maxDepth: number
  /** Directory entries examined across the whole search. */
  maxEntries: number
  maxRepositories: number
  deadlineMs: number
}>

/** Home folders the search never enters: macOS protects some behind a
 * consent prompt the user never asked for, the rest hold no checkouts. */
const SEARCH_SKIP_HOME_NAMES = new Set([
  'Library',
  'Applications',
  'Desktop',
  'Documents',
  'Downloads',
  'Movies',
  'Music',
  'Pictures',
  'Public',
])

/** Folders that never hold a checkout worth searching, at any depth. */
const SEARCH_SKIP_NAMES = new Set([
  'node_modules',
  'vendor',
  'target',
  'build',
  'dist',
  'Pods',
  'venv',
  '__pycache__',
])

/** Hidden folders that legitimately hold agent or editor worktrees. */
const SEARCH_HIDDEN_ALLOW = new Set(['.worktrees', '.claude', '.codex', '.cursor', '.conductor'])

/** The main repository a linked worktree's `.git` pointer file names:
 * `gitdir: <main>/.git/worktrees/<name>`. Submodule pointers (`.git/modules`)
 * and anything else read as absent. */
export function mainRepositoryOfGitFile(contents: string): string | undefined {
  const firstLine = contents.split('\n', 1)[0] ?? ''
  if (!firstLine.startsWith('gitdir: ')) return undefined
  const gitdir = firstLine.slice('gitdir: '.length).trim()
  const marker = '/.git/worktrees/'
  const at = gitdir.lastIndexOf(marker)
  if (!gitdir.startsWith('/') || at <= 0) return undefined
  return gitdir.slice(0, at)
}

export type JanitorDiscoveryResult = Readonly<{
  /** Canonical repository roots (primary checkouts), de-duplicated. */
  repositories: readonly string[]
  /** True when a bound stopped the search before it finished. */
  truncated: boolean
}>

/** Bounded, read-only search for repositories below `searchRoots`: a
 * repository is a directory holding a `.git` directory; a linked worktree
 * (a `.git` pointer file) contributes its main repository instead. The walk
 * never follows symlinks, never enters a repository, and stops at its
 * bounds, reporting truncation rather than pretending to be complete. */
export async function discoverRepositoryRoots(
  fs: JanitorFs,
  home: string,
  searchRoots: readonly string[],
  limits: JanitorDiscoveryLimits,
  now: () => number,
  cooperation: JanitorCooperation = {}
): Promise<JanitorDiscoveryResult> {
  const found = new Set<string>()
  let examined = 0
  let truncated = false
  const queue: { path: string; depth: number }[] = searchRoots.map((path) => ({ path, depth: 0 }))
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    await cooperation.yieldNow?.()
    if (cooperation.aborted?.()) {
      truncated = true
      break
    }
    if (now() > limits.deadlineMs || examined > limits.maxEntries) {
      truncated = true
      break
    }
    const current = queue[cursor] as { path: string; depth: number }
    // A search root that is itself a repository counts as one.
    const marker = fs.lstat(`${current.path}/.git`)
    if (marker && !marker.isSymbolicLink) {
      if (marker.isDirectory) {
        found.add(current.path)
      } else if (marker.isFile && fs.readText) {
        const main = mainRepositoryOfGitFile(fs.readText(`${current.path}/.git`) ?? '')
        const mainMarker = main !== undefined ? fs.lstat(`${main}/.git`) : undefined
        if (main !== undefined && mainMarker?.isDirectory && !mainMarker.isSymbolicLink) {
          found.add(main)
        }
      }
      if (found.size >= limits.maxRepositories) {
        truncated = true
        break
      }
      continue // Never enter a checkout.
    }
    if (current.depth >= limits.maxDepth) continue
    let names: readonly string[]
    try {
      names = fs.readdir(current.path)
    } catch {
      continue
    }
    for (const name of names) {
      examined += 1
      if (examined % 64 === 0) await cooperation.yieldNow?.()
      if (SEARCH_SKIP_NAMES.has(name) || name === '.git') continue
      if (current.path === home && SEARCH_SKIP_HOME_NAMES.has(name)) continue
      if (name.startsWith('.') && !SEARCH_HIDDEN_ALLOW.has(name)) continue
      const child = fs.lstat(`${current.path}/${name}`)
      if (!child || child.isSymbolicLink || !child.isDirectory) continue
      queue.push({ path: `${current.path}/${name}`, depth: current.depth + 1 })
    }
  }
  return { repositories: [...found].toSorted(), truncated }
}

/** An artifact is stale only after this long without any use. */
export const STALE_ARTIFACT_MS = 30 * 86_400_000

/** Dependency and build-output folders a project regenerates on demand. Each is
 * offered only when Git ignores it (the host proves that) and the project has
 * been untouched for `STALE_ARTIFACT_MS`. */
const ARTIFACT_NAMES = [
  'node_modules',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.turbo',
  '.parcel-cache',
  '.gradle',
  '.venv',
  'venv',
  'Pods',
  'dist',
  'build',
  'target',
] as const

/** Monorepo folders whose children carry their own artifacts. */
const MONOREPO_PARENTS = ['apps', 'packages', 'services', 'libs'] as const
const MONOREPO_CHILD_LIMIT = 200

/** When the project was last worked in: the newer of its Git index (or HEAD)
 * and its own folder. A linked worktree reads its admin directory through the
 * `.git` pointer file. Unreadable reads as absent, never as old. */
export function projectActivityMs(fs: JanitorFs, projectRoot: string): number | undefined {
  const marker = fs.lstat(`${projectRoot}/.git`)
  if (!marker || marker.isSymbolicLink) return undefined
  let gitDir: string | undefined
  if (marker.isDirectory) {
    gitDir = `${projectRoot}/.git`
  } else if (marker.isFile && fs.readText) {
    const first = (fs.readText(`${projectRoot}/.git`) ?? '').split('\n', 1)[0] ?? ''
    const pointed = first.startsWith('gitdir: ') ? first.slice('gitdir: '.length).trim() : ''
    if (pointed.startsWith('/')) gitDir = pointed
  }
  if (gitDir === undefined) return undefined
  const times = [`${gitDir}/index`, `${gitDir}/HEAD`, projectRoot]
    .map((path) => fs.lstat(path))
    .filter((entry): entry is JanitorFsEntry => entry !== undefined && !entry.isSymbolicLink)
    .map((entry) => entry.mtimeMs)
  return times.length > 0 ? Math.max(...times) : undefined
}

export type StaleArtifactCandidate = Readonly<{
  path: string
  /** Path relative to the project root (`node_modules`, `apps/web/dist`). */
  relativePath: string
  identity: JanitorIdentity
  mtimeMs: number
  /** The newer of the folder's own change time and the project's activity. */
  lastUsedMs: number
}>

/** Dependency and build-output folders of one project that are old enough to
 * offer: real directories (never symlinks) at the project root or one level
 * under a monorepo parent, whose own change time and whose project's activity
 * are both at least `STALE_ARTIFACT_MS` old. The caller still proves each
 * path is Git-ignored. A project whose activity cannot be read offers
 * nothing. */
export function staleArtifactCandidates(
  fs: JanitorFs,
  projectRoot: string,
  now: () => number
): readonly StaleArtifactCandidate[] {
  const activity = projectActivityMs(fs, projectRoot)
  if (activity === undefined || now() - activity < STALE_ARTIFACT_MS) return []
  const bases = [''] as string[]
  for (const parent of MONOREPO_PARENTS) {
    const listed = fs.lstat(`${projectRoot}/${parent}`)
    if (!listed || listed.isSymbolicLink || !listed.isDirectory) continue
    let children: readonly string[]
    try {
      children = fs.readdir(`${projectRoot}/${parent}`)
    } catch {
      continue
    }
    for (const child of children.slice(0, MONOREPO_CHILD_LIMIT)) {
      if (!child.startsWith('.')) bases.push(`${parent}/${child}/`)
    }
  }
  const found: StaleArtifactCandidate[] = []
  for (const base of bases) {
    for (const name of ARTIFACT_NAMES) {
      const relativePath = `${base}${name}`
      const path = `${projectRoot}/${relativePath}`
      const presented = fs.lstat(path)
      if (!presented || presented.isSymbolicLink || !presented.isDirectory) continue
      if (now() - presented.mtimeMs < STALE_ARTIFACT_MS) continue
      found.push({
        path,
        relativePath,
        identity: presented.identity,
        mtimeMs: presented.mtimeMs,
        lastUsedMs: Math.max(presented.mtimeMs, activity),
      })
    }
  }
  return found
}

/** Folder preference values: the extra folders the user asked the janitor to
 * search. Stored home-abbreviated (`~/Work`), never relative, never `.`/`..`,
 * never the filesystem root or a single top-level folder, deduplicated and
 * bounded. Anything unusable is dropped. */
export function normalizeSearchFolders(value: unknown, home: string): readonly string[] {
  if (!Array.isArray(value)) return []
  const result: string[] = []
  for (const raw of value) {
    if (typeof raw !== 'string' || raw.length === 0 || raw.length > 512 || raw.includes('\0')) {
      continue
    }
    let path = raw.trim()
    if (path === '~') path = home
    else if (path.startsWith('~/')) path = `${home}${path.slice(1)}`
    path = path.replace(/\/+$/, '')
    if (!path.startsWith('/') || path.split('/').some((part) => part === '.' || part === '..')) {
      continue
    }
    if (path.split('/').filter((part) => part.length > 0).length < 2 && path !== home) continue
    if (home.startsWith(`${path}/`)) continue // An ancestor of the home.
    const stored =
      path === home ? '~' : path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path
    if (!result.includes(stored)) result.push(stored)
    if (result.length >= 16) break
  }
  return result
}

/** The absolute folders a stored preference names. */
export function expandSearchFolders(stored: readonly string[], home: string): readonly string[] {
  return stored.map((entry) =>
    entry === '~' ? home : entry.startsWith('~/') ? `${home}${entry.slice(1)}` : entry
  )
}

/** Sections a one-click quick clean removes for good: caches, logs, stale
 * temp entries and rebuildable developer caches, all recreated on demand.
 * Worktrees, stale project dependencies, Xcode archives and the Trash keep
 * their own, reviewable disposal. */
export const JANITOR_QUICK_CLEAN_SECTIONS: ReadonlySet<JanitorSectionKind> = new Set([
  'cache',
  'dev_cache',
  'derived_data',
  'logs',
  'temp',
])
