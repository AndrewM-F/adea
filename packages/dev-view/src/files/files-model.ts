/*
 * Files pane model (#399): a lazily-loaded directory tree over the paged
 * `dev.files.list` DTO, a visible-row flattening for rendering, client-side
 * filtering with quick-open ranking, and git modified markers from
 * `dev.git.status`. Pure data work — no DOM, no runtime access.
 */
import type { FileEntry } from '@adea-ai/types/dev-runtime'

export type FileTreeNode = Readonly<{
  name: string
  relativePath: string
  kind: FileEntry['kind']
  identity?: FileEntry['identity']
  children: readonly FileTreeNode[]
}>

export type VisibleRow = Readonly<{
  node: FileTreeNode
  depth: number
  hasChildren: boolean
}>

/** Merge one paged directory listing into the tree. Listing entries carry
 *  worktree-relative paths; directories sort before files, then by name —
 *  the same order the provider lists in.
 *
 *  The merge is copy-on-write: only the levels a page actually touches are
 *  copied, and only those levels are re-sorted. Cloning the whole tree per
 *  page made a second page cost as much as the first, which a listing of any
 *  size pays hundreds of times over. */
export function mergeListing(
  nodes: readonly FileTreeNode[],
  entries: readonly FileEntry[]
): readonly FileTreeNode[] {
  if (entries.length === 0) return nodes
  const levels = new Map<string, OpenLevel>()
  const root: OpenLevel = { nodes: nodes.slice() as MutableNode[], positions: new Map() }
  root.nodes.forEach((node, at) => root.positions.set(node.relativePath, at))
  levels.set('', root)

  /** The writable view of a level this merge already owns. */
  const derivedLevel = (node: MutableNode): OpenLevel => {
    const opened: OpenLevel = { nodes: node.children, positions: new Map() }
    opened.nodes.forEach((child, at) => opened.positions.set(child.relativePath, at))
    node.children = opened.nodes
    return opened
  }

  /** The writable view of one level, copied once per merge. The copy replaces
   *  the parent's `children` so the caller's tree is never written to. */
  const openLevel = (
    parentPath: string,
    originals: readonly FileTreeNode[],
    parent: MutableNode
  ): OpenLevel => {
    const existing = levels.get(parentPath)
    if (existing) {
      parent.children = existing.nodes
      return existing
    }
    const opened: OpenLevel = { nodes: originals.slice() as MutableNode[], positions: new Map() }
    opened.nodes.forEach((node, at) => opened.positions.set(node.relativePath, at))
    levels.set(parentPath, opened)
    parent.children = opened.nodes
    return opened
  }

  for (const item of entries) {
    const segments = item.path.relativePath.split('/')
    // `originals` is the level as the caller's tree holds it; it is shorter
    // than the opened level whenever this merge derived nodes of its own, so a
    // missing original means the node is already ours.
    let originals: readonly FileTreeNode[] = nodes
    let open = root
    let parentPath = ''
    for (const [position, segment] of segments.entries()) {
      const pathSoFar = parentPath.length === 0 ? segment : `${parentPath}/${segment}`
      const isLeaf = position === segments.length - 1
      const at = open.positions.get(pathSoFar)
      let childOriginals: readonly FileTreeNode[] | undefined

      if (at === undefined) {
        const created: MutableNode = {
          name: segment,
          relativePath: pathSoFar,
          // An intermediate segment the listing has not reported yet is a
          // directory by construction.
          kind: isLeaf ? item.kind : 'directory',
          ...(isLeaf ? { identity: item.identity } : {}),
          children: [],
        }
        open.nodes.push(created)
        open.positions.set(pathSoFar, open.nodes.length - 1)
        markDirty(open)
        if (isLeaf) {
          // A directory the listing reported as a row of its own still has to
          // be readable as a level once its children arrive.
          if (created.kind === 'directory') levels.set(pathSoFar, derivedLevel(created))
          continue
        }
        const childLevel = derivedLevel(created)
        levels.set(pathSoFar, childLevel)
        open = childLevel
        parentPath = pathSoFar
        continue
      }

      const original = originals[at] as FileTreeNode | undefined
      let node = open.nodes[at] as MutableNode
      if (original !== undefined) {
        if (node === (original as unknown as MutableNode)) {
          // First touch: copy the node. Its children array is shared until the
          // level below is opened, and opening a level always copies it.
          node = {
            name: node.name,
            relativePath: node.relativePath,
            kind: node.kind,
            ...(node.identity !== undefined ? { identity: node.identity } : {}),
            children: node.children,
          }
          open.nodes[at] = node
        }
        childOriginals = original.children
      }

      if (isLeaf) {
        if (node.kind !== item.kind) markDirty(open)
        node.kind = item.kind
        node.identity = item.identity
        continue
      }

      const childLevel =
        childOriginals === undefined
          ? (levels.get(pathSoFar) ?? derivedLevel(open.nodes[at] as MutableNode))
          : openLevel(pathSoFar, childOriginals, open.nodes[at] as MutableNode)
      levels.set(pathSoFar, childLevel)
      open = childLevel
      parentPath = pathSoFar
      if (childOriginals !== undefined) originals = childOriginals
    }
  }

  for (const level of levels.values()) if (level.dirty) sortNodesInPlace(level.nodes)
  return root.nodes
}

type OpenLevel = {
  nodes: MutableNode[]
  positions: Map<string, number>
  dirty?: boolean
}

function markDirty(level: OpenLevel): void {
  level.dirty = true
}

type MutableNode = {
  name: string
  relativePath: string
  kind: FileEntry['kind']
  identity?: FileEntry['identity']
  children: MutableNode[]
}

function sortNodesInPlace(level: MutableNode[]): MutableNode[] {
  const sorted = level.toSorted((left, right) => {
    const leftDir = left.kind === 'directory' ? 0 : 1
    const rightDir = right.kind === 'directory' ? 0 : 1
    if (leftDir !== rightDir) return leftDir - rightDir
    return left.name.localeCompare(right.name)
  })
  sorted.forEach((node, index) => {
    level[index] = node
  })
  return sorted
}

/**
 * One row object per tree node. A row is a pure function of its node (the
 * depth follows from the node's path), and the tree is copy-on-write, so a
 * node that an expand, collapse or listing did not touch keeps its row object
 * and the keyed row list keeps its DOM instead of remounting every row.
 */
const rowByNode = new WeakMap<FileTreeNode, VisibleRow>()

function rowFor(node: FileTreeNode, depth: number): VisibleRow {
  const known = rowByNode.get(node)
  if (known && known.depth === depth) return known
  const row: VisibleRow = { node, depth, hasChildren: node.kind === 'directory' }
  rowByNode.set(node, row)
  return row
}

/**
 * The node at `relativePath`, found by walking its path segments: each level
 * holds only the paths under its parent, so the walk reads one level per
 * segment instead of searching the whole loaded tree (which every click,
 * expand and refresh used to do).
 */
export function findNode(
  nodes: readonly FileTreeNode[],
  relativePath: string
): FileTreeNode | undefined {
  let level = nodes
  for (let at = relativePath.indexOf('/'); ; at = relativePath.indexOf('/', at + 1)) {
    const prefix = at === -1 ? relativePath : relativePath.slice(0, at)
    const node = level.find((candidate) => candidate.relativePath === prefix)
    if (!node || at === -1) return node
    level = node.children
  }
}

/** Every loaded file path, depth first, collected into one array. */
export function flattenPaths(
  nodes: readonly FileTreeNode[],
  paths: string[] = []
): readonly string[] {
  for (const node of nodes) {
    if (node.kind === 'file') paths.push(node.relativePath)
    flattenPaths(node.children, paths)
  }
  return paths
}

/** Depth-first visible rows: expanded directories expose their children. */
export function visibleRows(
  nodes: readonly FileTreeNode[],
  expanded: ReadonlySet<string>,
  depth = 0
): readonly VisibleRow[] {
  const rows: VisibleRow[] = []
  for (const node of nodes) {
    const row = rowFor(node, depth)
    const hasChildren = row.hasChildren
    rows.push(row)
    if (hasChildren && expanded.has(node.relativePath)) {
      // Append in place rather than spreading: a directory's whole flattened
      // subtree is passed as one call argument, and a large enough directory
      // overflows the engine's argument limit. Measured on this runtime the
      // spread form survives ~500k arguments and throws a RangeError by ~1M, so
      // this removes a distant but real ceiling rather than a routine one.
      const children = visibleRows(node.children, expanded, depth + 1)
      for (const child of children) rows.push(child)
    }
  }
  return rows
}

/** Characters that start a "word" inside a path: a match right after one of
 *  these (or at position 0) is worth more than a mid-word match. */
const BOUNDARY_CHARS = new Set(['/', '-', '_', '.', ' '])

type Scored = { path: string; score: number }

function compareScored(left: Scored, right: Scored): number {
  return left.score !== right.score
    ? right.score - left.score
    : left.path.length - right.path.length || left.path.localeCompare(right.path)
}

/** Keeps the best `limit` entries in rank order, in one pass (insertion into
 *  a short sorted array) instead of sorting every match: a one-letter query
 *  over a large tree matches nearly every path. Earlier entries stay ahead of
 *  equal later ones, as a stable full sort would keep them. */
function topRanked(scored: Iterable<Scored>, limit: number): Scored[] {
  const best: Scored[] = []
  for (const entry of scored) {
    if (best.length === limit && compareScored(entry, best[limit - 1]!) >= 0) continue
    let at = best.length
    while (at > 0 && compareScored(entry, best[at - 1]!) < 0) at -= 1
    best.splice(at, 0, entry)
    if (best.length > limit) best.pop()
  }
  return best
}

export type QuickOpenIndex = Readonly<{
  search: (query: string, limit?: number) => readonly string[]
}>

/**
 * Fuzzy quick-open over one set of loaded paths, for a query typed a key at a
 * time. Paths are lowercased once per path set rather than once per
 * keystroke, and a query that extends the previous one only re-scores the
 * paths the previous one matched (a path that does not contain "ab" as a
 * subsequence cannot contain "abc"). Results are the same as ranking every
 * path afresh.
 */
export function createQuickOpenIndex(paths: readonly string[]): QuickOpenIndex {
  let lowered: string[] | undefined
  let last: { needle: string; matches: number[] } | undefined
  return {
    search(query, limit = 20) {
      const needle = query.toLowerCase()
      if (needle.length === 0) return []
      lowered ??= paths.map((path) => path.toLowerCase())
      const candidates = last && needle.startsWith(last.needle) ? last.matches : undefined
      const matches: number[] = []
      const scored: Scored[] = []
      const consider = (index: number) => {
        const score = fuzzyScore(lowered![index]!, needle)
        if (score === undefined) return
        matches.push(index)
        scored.push({ path: paths[index]!, score })
      }
      if (candidates) for (const index of candidates) consider(index)
      else for (let index = 0; index < paths.length; index += 1) consider(index)
      last = { needle, matches }
      return topRanked(scored, limit).map((entry) => entry.path)
    },
  }
}

/** Deterministic subsequence score: runs of consecutive matches and
 *  boundary-adjacent matches pay bonuses, and a filename-part match outranks a
 *  directory-part match. The better of the leftmost match and the text as typed
 *  (else a match inside the filename) counts, so a full file name wins whatever
 *  its folders are called. Returns undefined when the needle is not a
 *  subsequence of the candidate. */
function fuzzyScore(candidate: string, needle: string): number | undefined {
  const filenameStart = candidate.lastIndexOf('/') + 1
  const leftmost = scoreFrom(candidate, needle, 0, filenameStart)
  if (leftmost === undefined) return undefined
  const inName = candidate.indexOf(needle, filenameStart)
  const typed = inName === -1 ? candidate.lastIndexOf(needle) : inName
  const later = scoreFrom(candidate, needle, typed === -1 ? filenameStart : typed, filenameStart)
  const whole = typed === filenameStart && typed + needle.length === candidate.length
  return Math.max(leftmost, later ?? 0) + (whole ? 10 : 0)
}

function scoreFrom(
  candidate: string,
  needle: string,
  start: number,
  filenameStart: number
): number | undefined {
  let score = 0
  let needleIndex = 0
  let previousMatch = -2
  for (let index = start; index < candidate.length && needleIndex < needle.length; index += 1) {
    if (candidate[index] !== needle[needleIndex]) continue
    if (index === previousMatch + 1) score += 8
    if (index === 0 || BOUNDARY_CHARS.has(candidate[index - 1] as string)) score += 10
    if (index >= filenameStart) score += 6
    score += 1
    previousMatch = index
    needleIndex += 1
  }
  if (needleIndex < needle.length) return undefined
  return score
}

export type ModificationMarker = Readonly<{ staged: string; unstaged: string; untracked: boolean }>

type MarkerEntry = Readonly<{
  path: { relativePath: string }
  staged: string
  unstaged: string
  untracked: boolean
}>

/** relativePath → modification marker, for tree badges. */
export function markerMap(
  entries: readonly MarkerEntry[]
): ReadonlyMap<string, ModificationMarker> {
  const map = new Map<string, ModificationMarker>()
  for (const entry of entries) {
    map.set(entry.path.relativePath, {
      staged: entry.staged,
      unstaged: entry.unstaged,
      untracked: entry.untracked,
    })
  }
  return map
}

/** The children a directory listing reports, keyed by name, for one level. */
function levelOf(
  nodes: readonly FileTreeNode[],
  dirPath: string
): readonly FileTreeNode[] | undefined {
  if (dirPath === '') return nodes
  let level: readonly FileTreeNode[] = nodes
  let pathSoFar = ''
  for (const segment of dirPath.split('/')) {
    pathSoFar = pathSoFar === '' ? segment : `${pathSoFar}/${segment}`
    const node = level.find((candidate) => candidate.relativePath === pathSoFar)
    if (!node) return undefined
    level = node.children
  }
  return level
}

/**
 * Replace one directory's children with a complete fresh listing of it (`dirPath` '' is the
 * root). Unlike `mergeListing`, entries that are gone are dropped. A folder that is still there
 * keeps the children already loaded under it, so expanded folders stay expanded. Returns the
 * same tree when nothing changed, so a watcher pass over an unchanged worktree re-renders
 * nothing.
 */
export function replaceDirectoryListing(
  nodes: readonly FileTreeNode[],
  dirPath: string,
  entries: readonly FileEntry[]
): readonly FileTreeNode[] {
  const previous = levelOf(nodes, dirPath)
  if (previous === undefined) return mergeListing(nodes, entries)
  const prefix = dirPath === '' ? '' : `${dirPath}/`
  const byPath = new Map(previous.map((node) => [node.relativePath, node]))
  const fresh: FileTreeNode[] = []
  for (const entry of entries) {
    const relativePath = entry.path.relativePath
    if (!relativePath.startsWith(prefix)) continue
    const name = relativePath.slice(prefix.length)
    if (name.length === 0 || name.includes('/')) continue
    const kept = byPath.get(relativePath)
    if (kept && kept.kind === entry.kind && sameIdentity(kept.identity, entry.identity)) {
      fresh.push(kept)
      continue
    }
    fresh.push({
      name,
      relativePath,
      kind: entry.kind,
      identity: entry.identity,
      // A folder's own identity moves whenever a child changes; its loaded children stay.
      children: kept && kept.kind === entry.kind ? kept.children : [],
    })
  }
  const sorted = sortLevel(fresh)
  if (sorted.length === previous.length && sorted.every((node, at) => node === previous[at]))
    return nodes
  return withLevel(nodes, dirPath, sorted)
}

function sameIdentity(
  left: FileEntry['identity'] | undefined,
  right: FileEntry['identity'] | undefined
): boolean {
  if (left === right) return true
  if (!left || !right) return false
  return (
    left.mtimeNs === right.mtimeNs &&
    left.size === right.size &&
    left.inode === right.inode &&
    left.device === right.device
  )
}

function sortLevel(level: readonly FileTreeNode[]): FileTreeNode[] {
  return level.toSorted((left, right) => {
    const leftDir = left.kind === 'directory' ? 0 : 1
    const rightDir = right.kind === 'directory' ? 0 : 1
    if (leftDir !== rightDir) return leftDir - rightDir
    return left.name.localeCompare(right.name)
  })
}

/** Copy-on-write: a new tree whose `dirPath` level is `level`. */
function withLevel(
  nodes: readonly FileTreeNode[],
  dirPath: string,
  level: readonly FileTreeNode[]
): readonly FileTreeNode[] {
  if (dirPath === '') return level
  const segments = dirPath.split('/')
  const rebuild = (current: readonly FileTreeNode[], depth: number): readonly FileTreeNode[] => {
    const pathSoFar = segments.slice(0, depth + 1).join('/')
    return current.map((node) =>
      node.relativePath !== pathSoFar
        ? node
        : {
            ...node,
            children: depth === segments.length - 1 ? level : rebuild(node.children, depth + 1),
          }
    )
  }
  return rebuild(nodes, 0)
}

/** Every directory path and file path in the tree, by path, for O(1) lookups. */
export function indexNodes(nodes: readonly FileTreeNode[]): ReadonlyMap<string, FileTreeNode> {
  const index = new Map<string, FileTreeNode>()
  const walk = (level: readonly FileTreeNode[]) => {
    for (const node of level) {
      index.set(node.relativePath, node)
      if (node.children.length > 0) walk(node.children)
    }
  }
  walk(nodes)
  return index
}

/** The folders that hold `relativePath`, outermost first (`a/b/c.ts` → `a`, `a/b`). */
export function ancestorsOf(relativePath: string): readonly string[] {
  const segments = relativePath.split('/')
  const ancestors: string[] = []
  for (let end = 1; end < segments.length; end += 1)
    ancestors.push(segments.slice(0, end).join('/'))
  return ancestors
}

/** The folder a new entry goes into when `selected` is the focused row: the row itself when it
 *  is a folder, else the folder that holds it; '' is the worktree root. */
export function createTargetFolder(selected: FileTreeNode | undefined): string {
  if (!selected) return ''
  if (selected.kind === 'directory') return selected.relativePath
  const end = selected.relativePath.lastIndexOf('/')
  return end === -1 ? '' : selected.relativePath.slice(0, end)
}

/** Why a typed name cannot name a file or folder, or undefined when it can. Dotfiles are fine. */
export function entryNameProblem(name: string): string | undefined {
  if (name.length === 0) return 'Name a file or folder'
  if (name.includes('/') || name.includes('\\')) return 'Names cannot contain / or \\'
  if (name === '.' || name === '..') return 'Pick another name'
  if (name === '.git') return '.git is reserved'
  return undefined
}

/** A git change, as the tree tints a file name with it. */
export type GitTint = 'conflict' | 'deleted' | 'modified' | 'added' | 'renamed' | 'untracked'

/** The tint one status pair earns. Staged and unstaged both count; a conflict outranks all. */
export function markerTint(marker: ModificationMarker | undefined): GitTint | undefined {
  if (!marker) return undefined
  if (marker.untracked) return 'untracked'
  const codes = `${marker.staged}${marker.unstaged}`
  if (codes.includes('U')) return 'conflict'
  if (codes.includes('D')) return 'deleted'
  if (codes.includes('M') || codes.includes('T')) return 'modified'
  if (codes.includes('R') || codes.includes('C')) return 'renamed'
  if (codes.includes('A')) return 'added'
  return undefined
}

const TINT_RANK: Readonly<Record<GitTint, number>> = {
  conflict: 6,
  modified: 5,
  deleted: 4,
  renamed: 3,
  added: 2,
  untracked: 1,
}

/**
 * Tints for every changed file and, rolled up, for every folder that holds one, so a collapsed
 * folder still shows where the changes are (the convention Zed and Terax share). A folder takes
 * the strongest tint below it.
 */
export function tintMap(
  markers: ReadonlyMap<string, ModificationMarker>
): ReadonlyMap<string, GitTint> {
  const tints = new Map<string, GitTint>()
  for (const [path, marker] of markers) {
    const tint = markerTint(marker)
    if (!tint) continue
    tints.set(path, tint)
    // A folder that lost a file is changed, not deleted: it is still there.
    const below = tint === 'deleted' ? 'modified' : tint
    for (const folder of ancestorsOf(path)) {
      const existing = tints.get(folder)
      if (!existing || TINT_RANK[below] > TINT_RANK[existing]) tints.set(folder, below)
    }
  }
  return tints
}

/** A quick-open query split into the path part and an optional `:line[:column]` suffix. */
export type QuickOpenQuery = Readonly<{ text: string; line?: number; column?: number }>

/** `src/app.ts:42` opens at line 42 and `app:42:7` at line 42, column 7, as in Zed. */
export function parseQuickOpenQuery(raw: string): QuickOpenQuery {
  const trimmed = raw.trim()
  const match = /^(.*?):(\d+)(?::(\d+))?$/.exec(trimmed)
  if (!match || match[1] === undefined || match[1].length === 0) return { text: trimmed }
  const line = Number(match[2])
  const column = match[3] === undefined ? undefined : Number(match[3])
  return {
    text: match[1],
    ...(line > 0 ? { line } : {}),
    ...(column !== undefined && column > 0 ? { column } : {}),
  }
}

/**
 * Quick-open results: files opened recently come first (most recent first) when they match,
 * then the ranked matches, without repeats, capped at `limit`. An empty query lists the recent
 * files alone, as Zed's file finder does.
 */
export function withRecentFirst(
  ranked: readonly string[],
  recent: readonly string[],
  query: string,
  limit = 20
): readonly string[] {
  const recentMatches =
    query.length === 0
      ? recent
      : recent.filter((path) => fuzzyScore(path.toLowerCase(), query.toLowerCase()) !== undefined)
  const seen = new Set<string>()
  const merged: string[] = []
  for (const path of [...recentMatches, ...ranked]) {
    if (seen.has(path)) continue
    seen.add(path)
    merged.push(path)
    if (merged.length >= limit) break
  }
  return merged
}
