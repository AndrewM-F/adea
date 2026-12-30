/*
 * Source control pane model (#399): grouping of `GitStatus` entries into
 * staged/unstaged/untracked/conflicted buckets, status-code labels, and the
 * bounded plain-text unified-diff fallback renderer. Pure data work.
 */
import type { DiffHunk, GitStatus } from '@adea-ai/types/dev-runtime'

type StatusEntry = GitStatus['entries'][number]

export type GroupedStatus = Readonly<{
  staged: readonly StatusEntry[]
  unstaged: readonly StatusEntry[]
  untracked: readonly StatusEntry[]
  conflicted: readonly StatusEntry[]
}>

/** Porcelain codes that mean "merge conflict present" for the entry. */
const CONFLICT_CODES: ReadonlySet<string> = new Set(['U', 'A', 'D'])

export function groupStatus(status: Pick<GitStatus, 'entries'>): GroupedStatus {
  const staged: StatusEntry[] = []
  const unstaged: StatusEntry[] = []
  const untracked: StatusEntry[] = []
  const conflicted: StatusEntry[] = []
  for (const entry of status.entries) {
    if (entry.untracked) {
      untracked.push(entry)
      continue
    }
    const conflict =
      entry.staged === 'U' ||
      entry.unstaged === 'U' ||
      (CONFLICT_CODES.has(entry.staged) && entry.staged === entry.unstaged) ||
      entry.staged === 'AA' ||
      entry.staged === 'DD'
    if (conflict) {
      conflicted.push(entry)
      continue
    }
    if (entry.staged !== '.') staged.push(entry)
    if (entry.unstaged !== '.') unstaged.push(entry)
  }
  return { staged, unstaged, untracked, conflicted }
}

/**
 * A re-read status whose unchanged entries are the previous read's objects.
 * Every watcher push re-reads status, and each read deserialises fresh entry
 * objects, so the keyed status lists unmounted and remounted every row (up to
 * the 500-entry page) although nothing about most of them changed.
 */
export function keepStatusEntries<T extends Pick<GitStatus, 'entries'>>(
  previous: T | undefined,
  next: T
): T {
  if (!previous || previous.entries.length === 0) return next
  const known = new Map<string, StatusEntry>()
  for (const entry of previous.entries) known.set(entry.path.relativePath, entry)
  let reused = 0
  const entries = next.entries.map((entry) => {
    const before = known.get(entry.path.relativePath)
    if (before && sameStatusEntry(before, entry)) {
      reused += 1
      return before
    }
    return entry
  })
  return reused === 0 ? next : { ...next, entries }
}

function sameStatusEntry(left: StatusEntry, right: StatusEntry): boolean {
  return (
    left.staged === right.staged &&
    left.unstaged === right.unstaged &&
    left.untracked === right.untracked &&
    JSON.stringify(left.path) === JSON.stringify(right.path)
  )
}

export type CheckState = 'checked' | 'unchecked' | 'indeterminate'

/**
 * One row of the Changes list: a changed path shown once, whether its changes are staged,
 * unstaged or both. The list model (one merged list, a three-state stage box per row and one for
 * the whole list) is adapted from Terax's source control panel; see NOTICE.
 */
export type ChangeEntry = Readonly<{
  path: string
  /** The last path segment. */
  name: string
  /** The folder the file is in, relative to the worktree; empty at its root. */
  directory: string
  /** The status letter the row shows: the worktree's change when there is one, else the index's. */
  code: string
  /** Staged in full, not at all, or in part (staged with later edits on top). */
  check: CheckState
  /** The side a click on the row shows: the worktree's changes when there are any. */
  diffMode: 'worktree' | 'staged'
  untracked: boolean
  conflicted: boolean
  /** Has tracked worktree changes, so Discard applies. */
  discardable: boolean
}>

function splitPath(path: string): { name: string; directory: string } {
  const index = path.lastIndexOf('/')
  return index < 0
    ? { name: path, directory: '' }
    : { name: path.slice(index + 1), directory: path.slice(0, index) }
}

/** The Changes list: conflicts first, then every other changed path in the order git reported. */
export function changeEntries(status: Pick<GitStatus, 'entries'>): readonly ChangeEntry[] {
  const grouped = groupStatus(status)
  const conflicted = new Set(grouped.conflicted)
  const rows: ChangeEntry[] = []
  for (const entry of [
    ...grouped.conflicted,
    ...status.entries.filter((e) => !conflicted.has(e)),
  ]) {
    const isConflict = conflicted.has(entry)
    const staged = !isConflict && !entry.untracked && entry.staged !== '.'
    const unstaged = isConflict || entry.untracked || entry.unstaged !== '.'
    if (!staged && !unstaged) continue
    rows.push({
      path: entry.path.relativePath,
      ...splitPath(entry.path.relativePath),
      code: isConflict ? '!' : entry.untracked ? 'U' : unstaged ? entry.unstaged : entry.staged,
      check: staged ? (unstaged ? 'indeterminate' : 'checked') : 'unchecked',
      diffMode: unstaged ? 'worktree' : 'staged',
      untracked: entry.untracked,
      conflicted: isConflict,
      discardable: !isConflict && !entry.untracked && entry.unstaged !== '.',
    })
  }
  return rows
}

/** The paths Stage All names. A conflicted file is left out: staging it says that it is resolved.
 *  `.` stands for everything where the list is only the first page of the changes, or holds a name
 *  that no path can carry (a backslash); the host leaves conflicted files out of it too. A guest's
 *  index takes named files only. */
export function stageAllPaths(
  rows: readonly ChangeEntry[],
  list: Readonly<{ partial: boolean; namedOnly: boolean }>
): readonly string[] {
  if (!list.namedOnly && (list.partial || rows.some((row) => row.path.includes('\\')))) return ['.']
  return rows.filter((row) => !row.conflicted && row.check !== 'checked').map((row) => row.path)
}

/** The list's own stage box: checked when every row is staged in full. */
export function listCheckState(rows: readonly ChangeEntry[]): CheckState {
  if (rows.length === 0) return 'unchecked'
  if (rows.every((row) => row.check === 'checked')) return 'checked'
  return rows.some((row) => row.check !== 'unchecked') ? 'indeterminate' : 'unchecked'
}

/** What a row shows for its status letter, for the tooltip and assistive names. */
export function changeLabel(row: Pick<ChangeEntry, 'code'>): string {
  if (row.code === '!') return 'conflict'
  if (row.code === 'U') return 'untracked'
  return statusLabel(row.code)
}

/** The row a list key moves to from `current`, clamped to the list. */
export function moveChangeFocus(count: number, current: number, step: 1 | -1): number {
  if (count === 0) return -1
  return Math.min(count - 1, Math.max(0, current + step))
}

/** Human label for a porcelain code (editor-facing copy). */
export function statusLabel(code: string): string {
  switch (code) {
    case '.':
      return 'clean'
    case 'A':
      return 'added'
    case 'M':
      return 'modified'
    case 'D':
      return 'deleted'
    case 'R':
      return 'renamed'
    case 'C':
      return 'copied'
    case 'U':
      return 'conflict'
    case '?':
      return 'untracked'
    case '!':
      return 'ignored'
    default:
      return code
  }
}

/** The Commit button's tooltip: what a press commits, or why it cannot. */
export function commitHint(
  staged: number,
  hasMessage: boolean,
  shortcut: string,
  more = false
): string {
  if (staged === 0) return 'Stage changes to commit'
  if (!hasMessage) return 'Enter a commit message'
  const commit = `Commit ${staged.toLocaleString('en-US')}${more ? '+' : ''} staged ${staged === 1 && !more ? 'file' : 'files'}`
  // Empty while the shortcut is turned off.
  return shortcut ? `${commit} (${shortcut})` : commit
}

/** Branch/upstream read-model line: `main`, `main…origin/main`, detached. */
export function branchLabel(status: Pick<GitStatus, 'headRef' | 'headSha'>): string {
  return (
    status.headRef ?? `detached HEAD${status.headSha ? ` @ ${status.headSha.slice(0, 7)}` : ''}`
  )
}

export type RenderedDiffLine = Readonly<{
  kind: 'meta' | 'context' | 'add' | 'delete'
  text: string
}>

/** Plain-text unified diff fallback with a hard line budget: oversized diffs
 *  truncate with an explicit marker instead of freezing the pane. */
export function renderUnifiedDiff(
  hunks: readonly DiffHunk[],
  budgetLines = 4000
): readonly RenderedDiffLine[] {
  const lines: RenderedDiffLine[] = []
  let emitted = 0
  for (const hunk of hunks) {
    if (emitted >= budgetLines) break
    lines.push({ kind: 'meta', text: hunkHeader(hunk) })
    emitted += 1
    for (const line of hunk.lines) {
      if (emitted >= budgetLines) break
      const prefix = line.kind === 'add' ? '+' : line.kind === 'delete' ? '-' : ' '
      lines.push({ kind: line.kind, text: `${prefix}${line.text}` })
      emitted += 1
    }
  }
  return lines
}

/** The `@@ -a,b +c,d @@` header line for one hunk (the provider's DTO carries
 *  the ranges structurally, so the header is derived, never parsed). */
export function hunkHeader(hunk: DiffHunk): string {
  return `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@ ${hunk.path.relativePath}`
}

function sameFileIdentity(
  left: DiffHunk['path']['rootIdentity'],
  right: DiffHunk['path']['rootIdentity']
): boolean {
  return (
    left === right ||
    (left.device === right.device &&
      left.inode === right.inode &&
      left.birthtimeNs === right.birthtimeNs &&
      left.mtimeNs === right.mtimeNs &&
      left.size === right.size &&
      left.contentSha256 === right.contentSha256)
  )
}

function sameWorkspacePath(
  left: DiffHunk['path'] | undefined,
  right: DiffHunk['path'] | undefined
): boolean {
  if (left === right) return true
  if (!left || !right) return false
  return (
    left.worktreeId === right.worktreeId &&
    left.relativePath === right.relativePath &&
    sameFileIdentity(left.rootIdentity, right.rootIdentity)
  )
}

/** Two diff line payloads carry the same kinds and text, without serializing
 *  either to compare them (a status refresh with an open large diff compared
 *  two multi-megabyte JSON strings on every tick). */
export function sameDiffLines(
  left: DiffHunk['lines'] | undefined,
  right: DiffHunk['lines'] | undefined
): boolean {
  if (left === right) return true
  if (!left || !right || left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!
    const b = right[index]!
    if (a === b) continue
    if (a.kind !== b.kind || a.text !== b.text) return false
  }
  return true
}

/** Structural equality of two fetched diff pages. Compares each field once
 *  and stops at the first difference; returns true only when the pane's
 *  structural render input (and the displayed lines) are identical. */
export function sameDiffHunks(left: readonly DiffHunk[], right: readonly DiffHunk[]): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!
    const b = right[index]!
    if (a === b) continue
    if (
      a.oldStart !== b.oldStart ||
      a.oldLines !== b.oldLines ||
      a.newStart !== b.newStart ||
      a.newLines !== b.newLines ||
      !sameWorkspacePath(a.path, b.path) ||
      !sameWorkspacePath(a.oldPath, b.oldPath) ||
      !sameDiffLines(a.lines, b.lines)
    )
      return false
  }
  return true
}

export type FileHunkGroup = Readonly<{
  path: string
  hunks: readonly DiffHunk[]
}>

/** Client-side hunk splitting: group the provider's `DiffHunk` page (git
 *  emits file-grouped hunks in path order) into per-file hunk lists so the
 *  pane can offer per-hunk stage/unstage affordances. Pure data work — the
 *  patch itself is constructed provider-side from git's own output. */
export function splitFileHunks(hunks: readonly DiffHunk[]): readonly FileHunkGroup[] {
  const groups = new Map<string, DiffHunk[]>()
  for (const hunk of hunks) {
    const path = hunk.path.relativePath
    const bucket = groups.get(path)
    if (bucket) bucket.push(hunk)
    else groups.set(path, [hunk])
  }
  return [...groups.entries()].map(([path, group]) => ({ path, hunks: group }))
}
