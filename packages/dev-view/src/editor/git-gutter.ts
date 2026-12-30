/*
 * The editor's git gutter (Zed and Terax draw one): a bar beside each line added or changed since
 * the index, and a mark where lines were removed. The base text is rebuilt from the file's own
 * `dev.git.diff` hunks, then the open text is diffed against it on every edit, so the gutter
 * follows typing without asking the host again.
 */

export type GutterHunk = Readonly<{
  newStart: number
  newLines: number
  lines: ReadonlyArray<Readonly<{ kind: 'context' | 'add' | 'delete'; text: string }>>
}>

/**
 * The index text of a file, from its text on disk and the hunks `git diff` reports for it.
 * Undefined when the hunks do not fit the text (the file changed since the diff was taken).
 */
export function baseTextFromHunks(
  diskText: string,
  hunks: readonly GutterHunk[]
): string | undefined {
  const current = diskText.split('\n')
  const base: string[] = []
  let cursor = 0
  const ordered = hunks.toSorted((left, right) => left.newStart - right.newStart)
  for (const hunk of ordered) {
    // A hunk that only removes lines names the line before the gap.
    const start = hunk.newLines === 0 ? hunk.newStart : hunk.newStart - 1
    if (start < cursor || start + hunk.newLines > current.length) return undefined
    for (let at = cursor; at < start; at++) base.push(current[at]!)
    let read = start
    for (const line of hunk.lines) {
      // Git keeps a CRLF line's carriage return; the editor's text has none.
      const text = line.text.replace(/\r$/, '')
      if (line.kind !== 'delete') {
        if (current[read] !== text) return undefined
        read += 1
      }
      if (line.kind !== 'add') base.push(text)
    }
    if (read !== start + hunk.newLines) return undefined
    cursor = read
  }
  for (let at = cursor; at < current.length; at++) base.push(current[at]!)
  return base.join('\n')
}

export type LineChangeKind = 'added' | 'modified' | 'deleted'

/** A 0-based line of the open text and how it differs from the base. */
export type LineChange = Readonly<{ line: number; kind: LineChangeKind }>

/** Past this many edits the changed middle is marked as one modified block. */
const MAX_EDIT_DISTANCE = 600

/** Smallest edit distance probed before spending work on a lower-bound check. */
const PROBE_EDIT_DISTANCE = 128

/** Upper bound on lines sampled by the multiset lower bound before giving up. */
const LOWER_BOUND_SCAN_LIMIT = 4096

/** Counts of each line in a base array, cached by array identity across keystrokes. */
const baseLineCounts = new WeakMap<readonly string[], ReadonlyMap<string, number>>()

function lineCountsFor(lines: readonly string[]): ReadonlyMap<string, number> {
  let counts = baseLineCounts.get(lines)
  if (!counts) {
    const built = new Map<string, number>()
    for (const line of lines) built.set(line, (built.get(line) ?? 0) + 1)
    counts = built
    baseLineCounts.set(lines, built)
  }
  return counts
}

/** Where `base` and `current` differ: the lines both start with, and the edits after them up to
 *  the lines both end with. */
export function changedMiddle(
  base: readonly string[],
  current: readonly string[]
): Readonly<{ start: number; script: readonly EditOp[] }> {
  let start = 0
  while (start < base.length && start < current.length && base[start] === current[start]) start += 1
  let baseEnd = base.length
  let currentEnd = current.length
  while (baseEnd > start && currentEnd > start && base[baseEnd - 1] === current[currentEnd - 1]) {
    baseEnd -= 1
    currentEnd -= 1
  }
  const oldMiddle = base.slice(start, baseEnd)
  const newMiddle = current.slice(start, currentEnd)
  const script =
    editScriptWithinBudget(oldMiddle, newMiddle, base) ?? fallbackScript(oldMiddle, newMiddle)
  return { start, script }
}

function fallbackScript(oldMiddle: readonly string[], newMiddle: readonly string[]): EditOp[] {
  const script: EditOp[] = []
  for (let at = 0; at < oldMiddle.length; at++) script.push('-')
  for (let at = 0; at < newMiddle.length; at++) script.push('+')
  return script
}

function editScriptWithinBudget(
  a: readonly string[],
  b: readonly string[],
  base: readonly string[]
): EditOp[] | undefined {
  const n = a.length
  const m = b.length
  // Every edit changes the length by at most one line.
  if (Math.abs(n - m) > MAX_EDIT_DISTANCE) return undefined
  // A short middle cannot exceed the budget, and a quick probe settles small edits without a scan.
  if (n + m > MAX_EDIT_DISTANCE && editDistanceWithin(a, b, PROBE_EDIT_DISTANCE) === undefined) {
    if (exceedsEditBudget(a.length, b, base)) return undefined
  }
  return editScript(a, b)
}

/** A lower bound on the shortest edit distance is above MAX_EDIT_DISTANCE. */
function exceedsEditBudget(
  oldLength: number,
  newMiddle: readonly string[],
  base: readonly string[]
): boolean {
  const n = oldLength
  const m = newMiddle.length
  const counts = lineCountsFor(base)
  const seen = new Map<string, number>()
  let matched = 0
  const scan = Math.min(m, LOWER_BOUND_SCAN_LIMIT)
  for (let at = 0; at < scan; at++) {
    const line = newMiddle[at]!
    const total = counts.get(line)
    if (total !== undefined) {
      const used = seen.get(line) ?? 0
      if (used < total) {
        seen.set(line, used + 1)
        matched += 1
      }
    }
    // Every remaining line can match at most once; if even that leaves more than the budget, stop.
    const remaining = m - at - 1
    if (n + m - 2 * (matched + remaining) > MAX_EDIT_DISTANCE) return true
  }
  return false
}

/** Myers' forward frontier with no trace, returning the shortest distance within `maxDistance`. */
function editDistanceWithin(
  a: readonly string[],
  b: readonly string[],
  maxDistance: number
): number | undefined {
  const n = a.length
  const m = b.length
  const limit = Math.min(n + m, maxDistance)
  const offset = limit + 1
  const v = new Int32Array(2 * limit + 3)
  for (let d = 0; d <= limit; d++) {
    for (let k = -d; k <= d; k += 2) {
      let x =
        k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)
          ? v[offset + k + 1]!
          : v[offset + k - 1]! + 1
      let y = x - k
      while (x < n && y < m && a[x] === b[y]) {
        x += 1
        y += 1
      }
      v[offset + k] = x
      if (x >= n && y >= m) return d
    }
  }
  return undefined
}

/**
 * The gutter marks for `current` against `base`, one per line, in line order. Removed lines mark
 * the line above the gap (the first line when the gap is at the top).
 */
export function diffLineChanges(base: readonly string[], current: readonly string[]): LineChange[] {
  const { start, script } = changedMiddle(base, current)
  const changes: LineChange[] = []
  let line = start
  let at = 0
  while (at < script.length) {
    if (script[at] === '=') {
      line += 1
      at += 1
      continue
    }
    let deleted = 0
    let inserted = 0
    while (at < script.length && script[at] !== '=') {
      if (script[at] === '-') deleted += 1
      else inserted += 1
      at += 1
    }
    if (inserted === 0) {
      changes.push({ line: Math.max(0, line - 1), kind: 'deleted' })
      continue
    }
    // Lines that took a removed line's place changed; any beyond those are new.
    for (let offset = 0; offset < inserted; offset++)
      changes.push({ line: line + offset, kind: offset < deleted ? 'modified' : 'added' })
    line += inserted
  }
  return changes
}

type EditOp = '=' | '-' | '+'

/** Myers' shortest edit script, or undefined past MAX_EDIT_DISTANCE. */
function editScript(a: readonly string[], b: readonly string[]): EditOp[] | undefined {
  const n = a.length
  const m = b.length
  const limit = Math.min(n + m, MAX_EDIT_DISTANCE)
  const offset = limit + 1
  const v = new Int32Array(2 * limit + 3)
  // trace[d] holds v for diagonals -d..d before step d runs.
  const trace: Int32Array[] = []
  for (let d = 0; d <= limit; d++) {
    trace.push(v.slice(offset - d, offset + d + 1))
    for (let k = -d; k <= d; k += 2) {
      let x =
        k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)
          ? v[offset + k + 1]!
          : v[offset + k - 1]! + 1
      let y = x - k
      while (x < n && y < m && a[x] === b[y]) {
        x += 1
        y += 1
      }
      v[offset + k] = x
      if (x >= n && y >= m) return backtrack(trace, n, m)
    }
  }
  return undefined
}

function backtrack(trace: readonly Int32Array[], n: number, m: number): EditOp[] {
  const ops: EditOp[] = []
  let x = n
  let y = m
  for (let d = trace.length - 1; d >= 0; d--) {
    const row = trace[d]!
    const at = (k: number) => row[k + d]!
    const k = x - y
    const previousK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1
    const previousX = d === 0 ? 0 : at(previousK)
    const previousY = d === 0 ? 0 : previousX - previousK
    while (x > previousX && y > previousY) {
      ops.push('=')
      x -= 1
      y -= 1
    }
    if (d > 0) ops.push(x === previousX ? '+' : '-')
    x = previousX
    y = previousY
  }
  return ops.toReversed()
}
