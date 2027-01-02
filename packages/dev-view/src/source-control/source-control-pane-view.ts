/*
 * Derived views for the Source Control pane: the changed-file projection and
 * commit-row formatting. Pure data work, kept apart so the pane's render paths
 * and tests can share one implementation.
 */
import type { GitStatus } from '@adea-ai/types/dev-runtime'
import type { ChangeEntry, CheckState } from './source-control-model'

type StatusEntry = GitStatus['entries'][number]

export type StatusSide = 'worktree' | 'staged'

/** Deterministic operation counts for a projector (benchmarks and regression bounds). */
export type StatusProjectionStats = {
  projections: number
  unchangedReuses: number
  fullDerivations: number
  entriesScanned: number
  entriesClassified: number
  rowsAllocated: number
  rowsReused: number
  rowIndexScans: number
  untrackedScans: number
  rowsScanned: number
}

export type StatusProjection = Readonly<{
  readonly rows: ChangeEntry[]
  readonly count: number
  /** Rows whose check is not `unchecked` (the commit tooltip's count). */
  readonly stagedCount: number
  /** The list's own stage box state. */
  readonly check: CheckState
  /** First row at `path`, or -1; scans once per projection and caches. */
  rowIndex(path: string): number
  /** Whether any row at `path` is untracked; scans once per projection and caches. */
  hasUntracked(path: string): boolean
}>

function createProjectionView(
  rows: ChangeEntry[],
  stagedCount: number,
  check: CheckState,
  stats?: StatusProjectionStats
): StatusProjection {
  let indexByPath: Map<string, number> | undefined
  let untrackedPaths: Set<string> | undefined
  return {
    rows,
    count: rows.length,
    stagedCount,
    check,
    rowIndex(path) {
      if (!indexByPath) {
        if (stats) {
          stats.rowIndexScans += 1
          stats.rowsScanned += rows.length
        }
        const index = new Map<string, number>()
        for (let at = 0; at < rows.length; at += 1) {
          const row = rows[at]!
          if (!index.has(row.path)) index.set(row.path, at)
        }
        indexByPath = index
      }
      return indexByPath.get(path) ?? -1
    },
    hasUntracked(path) {
      if (!untrackedPaths) {
        if (stats) {
          stats.untrackedScans += 1
          stats.rowsScanned += rows.length
        }
        const paths = new Set<string>()
        for (const row of rows) if (row.untracked) paths.add(row.path)
        untrackedPaths = paths
      }
      return untrackedPaths.has(path)
    },
  }
}

const EMPTY_STATUS_PROJECTION = createProjectionView([], 0, 'unchecked')

function sameEntrySequence(
  previous: readonly StatusEntry[],
  next: readonly StatusEntry[]
): boolean {
  if (previous === next) return true
  if (previous.length !== next.length) return false
  for (let at = 0; at < previous.length; at += 1) {
    if (previous[at] !== next[at]) return false
  }
  return true
}

function splitPath(path: string): { name: string; directory: string } {
  const index = path.lastIndexOf('/')
  return index < 0
    ? { name: path, directory: '' }
    : { name: path.slice(index + 1), directory: path.slice(0, index) }
}

const CONFLICT_CODES: ReadonlySet<string> = new Set(['U', 'A', 'D'])

type EntryProjection = Readonly<{ conflict: boolean; row: ChangeEntry | undefined }>

/** One status entry's row and conflict place, matching `changeEntries` + `groupStatus` exactly. */
function projectEntry(entry: StatusEntry): EntryProjection {
  const untracked = entry.untracked
  const stagedCode = entry.staged
  const unstagedCode = entry.unstaged
  const conflict =
    !untracked &&
    (stagedCode === 'U' ||
      unstagedCode === 'U' ||
      (CONFLICT_CODES.has(stagedCode) && stagedCode === unstagedCode) ||
      stagedCode === 'AA' ||
      stagedCode === 'DD')
  const staged = !conflict && !untracked && stagedCode !== '.'
  const unstaged = conflict || untracked || unstagedCode !== '.'
  if (!staged && !unstaged) return { conflict, row: undefined }
  const path = entry.path.relativePath
  return {
    conflict,
    row: {
      path,
      ...splitPath(path),
      code: conflict ? '!' : untracked ? 'U' : unstaged ? unstagedCode : stagedCode,
      check: staged ? (unstaged ? 'indeterminate' : 'checked') : 'unchecked',
      diffMode: unstaged ? 'worktree' : 'staged',
      untracked,
      conflicted: conflict,
      discardable: !conflict && !untracked && unstagedCode !== '.',
    },
  }
}

/**
 * Projects `GitStatus` entries into the Changes list. `keepStatusEntries`
 * hands a refresh the same entry objects when nothing changed, so:
 * - an identical entry sequence returns the previous projection untouched;
 * - a changed entry reuses its row from the previous read, allocating only the
 *   rows that actually changed.
 */
export function createStatusProjector(stats?: StatusProjectionStats) {
  let previousEntries: readonly StatusEntry[] | undefined
  let previousView: StatusProjection = EMPTY_STATUS_PROJECTION
  let entryCache = new WeakMap<StatusEntry, EntryProjection>()

  function projectionFor(entry: StatusEntry): EntryProjection {
    const cached = entryCache.get(entry)
    if (cached) {
      if (cached.row && stats) stats.rowsReused += 1
      return cached
    }
    const projected = projectEntry(entry)
    entryCache.set(entry, projected)
    if (stats) {
      stats.entriesClassified += 1
      if (projected.row) stats.rowsAllocated += 1
    }
    return projected
  }

  return {
    project(status: Pick<GitStatus, 'entries'> | undefined): StatusProjection {
      if (stats) stats.projections += 1
      if (!status) {
        previousEntries = undefined
        previousView = EMPTY_STATUS_PROJECTION
        return previousView
      }
      const entries = status.entries
      if (previousEntries && sameEntrySequence(previousEntries, entries)) {
        if (stats) stats.unchangedReuses += 1
        return previousView
      }
      if (stats) {
        stats.fullDerivations += 1
        stats.entriesScanned += entries.length
      }
      // Conflicts lead the list, each partition in status order.
      const conflictedRows: ChangeEntry[] = []
      const otherRows: ChangeEntry[] = []
      for (const entry of entries) {
        const projected = projectionFor(entry)
        if (!projected.row) continue
        if (projected.conflict) conflictedRows.push(projected.row)
        else otherRows.push(projected.row)
      }
      const rows = conflictedRows.length === 0 ? otherRows : conflictedRows.concat(otherRows)
      let stagedCount = 0
      let checkedCount = 0
      for (const row of rows) {
        if (row.check !== 'unchecked') stagedCount += 1
        if (row.check === 'checked') checkedCount += 1
      }
      const check: CheckState =
        rows.length === 0
          ? 'unchecked'
          : checkedCount === rows.length
            ? 'checked'
            : stagedCount > 0
              ? 'indeterminate'
              : 'unchecked'
      previousEntries = entries
      previousView = createProjectionView(rows, stagedCount, check, stats)
      return previousView
    },
    reset(): void {
      previousEntries = undefined
      previousView = EMPTY_STATUS_PROJECTION
      entryCache = new WeakMap<StatusEntry, EntryProjection>()
    },
  }
}

/**
 * The side of a file's diff to show and whether the status still lists it, in
 * one pass with no intermediate arrays. Matches the pane's previous
 * `entries.filter(...).flatMap(...)` semantics: the wanted side when its
 * changes exist, else the other side's, else the wanted side.
 */
export function statusPathSide(
  entries: readonly StatusEntry[],
  path: string,
  wanted: StatusSide
): Readonly<{ listed: boolean; side: StatusSide }> {
  let listed = false
  let bits = 0
  for (const entry of entries) {
    if (entry.path.relativePath !== path) continue
    listed = true
    if (entry.untracked || entry.unstaged !== '.') bits |= 1
    if (!entry.untracked && entry.staged !== '.') bits |= 2
  }
  const wantedBit = wanted === 'worktree' ? 1 : 2
  if (bits & wantedBit) return { listed, side: wanted }
  const otherBit = wanted === 'worktree' ? 2 : 1
  if (bits & otherBit) return { listed, side: wanted === 'worktree' ? 'staged' : 'worktree' }
  return { listed, side: wanted }
}

export type HistoryCommit = Readonly<{
  sha: string
  parents?: readonly string[]
  authorName: string
  authoredAt?: string
  subject: string
}>

export type HistoryCommitView = Readonly<{
  sha: string
  short: string
  merge: boolean
  authorName: string
  initial: string
  tone: number
  subject: string
  when: string
  authoredMs: number
  details: string
}>

/** Date parsing/formatting hooks, injectable so tests count calls without patching Date. */
export type HistoryFormat = Readonly<{
  parse(iso: string): number
  localeString(ms: number): string
  localeDate(ms: number): string
}>

const DEFAULT_HISTORY_FORMAT: HistoryFormat = {
  parse: (iso) => Date.parse(iso),
  localeString: (ms) =>
    new Date(ms).toLocaleString('en-US', {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    }),
  localeDate: (ms) => new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
}

/** The first non-empty age bucket for a parsed timestamp. */
function compactParsedAge(
  then: number,
  now: number,
  format: HistoryFormat = DEFAULT_HISTORY_FORMAT
): string {
  if (Number.isNaN(then)) return ''
  const minutes = Math.max(0, Math.floor((now - then) / 60_000))
  if (minutes < 1) return 'now'
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h`
  const days = Math.floor(hours / 24)
  if (days < 7) return `${days}d`
  if (days < 60) return `${Math.floor(days / 7)}w`
  return format.localeDate(then)
}

/** "4m", "3h", "2d", "5w", then a short date: the History column stays narrow. */
export function compactAge(
  iso: string | undefined,
  now: number,
  format: HistoryFormat = DEFAULT_HISTORY_FORMAT
): string {
  const then = iso === undefined ? Number.NaN : format.parse(iso)
  return compactParsedAge(then, now, format)
}

/** The author's first letter for the avatar: "A. Mahoney-Fernandes" is "A". */
export function authorInitial(name: string): string {
  const letter = /[\p{L}\p{N}]/u.exec(name)?.[0]
  return letter === undefined ? '?' : letter.toUpperCase()
}

/** A stable hue per author, so one person's commits read as one colour down the list. */
export function authorTone(name: string): number {
  let hash = 0
  for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) >>> 0
  return hash % 4
}

/** Everything a History row shows except the age, parsed and formatted once per read. */
export function historyCommitView(
  commit: HistoryCommit,
  format: HistoryFormat = DEFAULT_HISTORY_FORMAT
): HistoryCommitView {
  const short = commit.sha.slice(0, 7)
  const merge = (commit.parents?.length ?? 0) > 1
  const authoredMs = commit.authoredAt === undefined ? Number.NaN : format.parse(commit.authoredAt)
  const when = Number.isNaN(authoredMs) ? '' : format.localeString(authoredMs)
  const details = [commit.subject, [commit.authorName, when, short].filter(Boolean).join(' · ')]
    .filter(Boolean)
    .join('\n')
  return {
    sha: commit.sha,
    short,
    merge,
    authorName: commit.authorName,
    initial: authorInitial(commit.authorName),
    tone: authorTone(commit.authorName),
    subject: commit.subject,
    when,
    authoredMs,
    details,
  }
}

export function historyCommitViews(
  commits: readonly HistoryCommit[],
  format: HistoryFormat = DEFAULT_HISTORY_FORMAT
): readonly HistoryCommitView[] {
  return commits.map((commit) => historyCommitView(commit, format))
}

/** The age column, recomputed against the read time without re-parsing or re-formatting the date. */
export function historyCommitAge(
  commit: Pick<HistoryCommitView, 'authoredMs'>,
  now: number,
  format: HistoryFormat = DEFAULT_HISTORY_FORMAT
): string {
  return compactParsedAge(commit.authoredMs, now, format)
}
