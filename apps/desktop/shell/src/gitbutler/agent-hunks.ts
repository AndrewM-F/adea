// The agent's own hunks of a file that already had changes when its turn started (adea#405).
// GitButler commits whole files (`but commit -- <paths>`), so a file the person had edited before
// the agent touched it would land on the session's branch with the person's lines in it (Andrew,
// Dec 18: a line he appended to math.js went into the next "Session work" commit). The turn's
// own change is what it did to the file: its content when the turn started against its content
// at the end. That change, replayed line by line on the committed file, is what the
// session's branch gets; the person's lines stay uncommitted.
import { execFile } from 'node:child_process'
import {
  closeSync,
  constants,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { isAbsolute, join, sep } from 'node:path'

import { gitExecutable } from '../dev-runtime/worktrees/git-run'
import { withTelemetryOptOut } from '../telemetry-opt-out'

/** Larger files are not snapshotted: their turn's change cannot be told apart, so they wait. */
const SNAPSHOT_MAX_BYTES = 1024 * 1024
/** At most this many already-changed files are snapshotted when a turn starts. */
export const SNAPSHOT_MAX_FILES = 256

/**
 * Text here is one character per byte (latin1), so a file in any encoding is compared and written
 * back as it was: decoding a Latin-1 file as UTF-8 would replace its accented letters for good.
 */
export type SessionFiles = Readonly<{
  /** The file's text now; undefined when it is missing, null when it cannot be compared (too
   *  large, not text, not readable, or not a regular file of the repository: a link, or below a
   *  linked folder). */
  read(repoRoot: string, path: string): Promise<string | null | undefined>
  /** The file's committed text (`HEAD:<path>`), as a checkout writes it or as stored; undefined
   *  when HEAD has no such file. */
  committed(repoRoot: string, path: string, stored?: boolean): Promise<string | undefined>
  /** The path is a link, or below a linked folder. */
  linked?(repoRoot: string, path: string): boolean
  write(repoRoot: string, path: string, content: string): Promise<void>
}>

/** Past this many changed lines two texts are not compared; the file stays uncommitted. */
const MAX_EDITS = 4000

/**
 * The index pairs of equal lines in a shortest edit script from `a` to `b` (Myers), or undefined
 * when more than MAX_EDITS lines differ.
 */
function matchedLines(
  a: readonly string[],
  b: readonly string[]
): Array<readonly [number, number]> | undefined {
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--
    endB--
  }
  const n = endA - start
  const m = endB - start
  const max = n + m
  const offset = max + 1
  const v = new Int32Array(2 * max + 3)
  const trace: Int32Array[] = []
  let done = false
  for (let d = 0; d <= max && !done; d++) {
    if (d > MAX_EDITS) return undefined
    trace.push(v.slice())
    for (let k = -d; k <= d; k += 2) {
      let x =
        k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)
          ? v[offset + k + 1]!
          : v[offset + k - 1]! + 1
      let y = x - k
      while (x < n && y < m && a[start + x] === b[start + y]) {
        x++
        y++
      }
      v[offset + k] = x
      if (x >= n && y >= m) {
        done = true
        break
      }
    }
  }
  const middle: Array<readonly [number, number]> = []
  let x = n
  let y = m
  for (let d = trace.length - 1; d >= 0; d--) {
    const row = trace[d]!
    const k = x - y
    const previousK =
      k === -d || (k !== d && row[offset + k - 1]! < row[offset + k + 1]!) ? k + 1 : k - 1
    const previousX = row[offset + previousK]!
    const previousY = previousX - previousK
    while (x > previousX && y > previousY) {
      x--
      y--
      middle.push([start + x, start + y])
    }
    if (d > 0) {
      x = previousX
      y = previousY
    }
  }
  const pairs: Array<readonly [number, number]> = []
  for (let i = 0; i < start; i++) pairs.push([i, i])
  pairs.push(...middle.toReversed())
  for (let i = 0; i < a.length - endA; i++) pairs.push([endA + i, endB + i])
  return pairs
}

const lines = (text: string) => (text === '' ? [] : text.split(/(?<=\n)/))

/**
 * `committed` with the change from `before` to `after` replayed on it: each hunk the turn made
 * lands where its lines sit in `committed`. Undefined when a hunk touches lines that differ
 * between `before` and `committed` (the person changed them too), or the texts are too far apart.
 */
export function replayChange(before: string, after: string, committed: string): string | undefined {
  const b = lines(before)
  const a = lines(after)
  const c = lines(committed)
  const turn = matchedLines(b, a)
  const kept = matchedLines(b, c)
  if (!turn || !kept) return undefined
  const at = new Int32Array(b.length).fill(-1)
  for (const [i, j] of kept) at[i] = j
  const edits: { from: number; to: number; text: readonly string[] }[] = []
  let previous: readonly [number, number] = [-1, -1]
  for (const pair of [...turn, [b.length, a.length] as const]) {
    const s = previous[0] + 1
    const e = pair[0]
    const text = a.slice(previous[1] + 1, pair[1])
    previous = pair
    if (e === s && text.length === 0) continue
    if (e > s) {
      for (let i = s; i < e; i++) if (at[i] === -1 || at[i] !== at[s]! + (i - s)) return undefined
      edits.push({ from: at[s]!, to: at[e - 1]! + 1, text })
      continue
    }
    // An insertion goes after the line before it, else before the line after it.
    const position =
      s === 0 ? 0 : at[s - 1] !== -1 ? at[s - 1]! + 1 : s < b.length && at[s] !== -1 ? at[s]! : -1
    if (position < 0) return undefined
    edits.push({ from: position, to: position, text })
  }
  const out = [...c]
  for (const edit of edits.toReversed()) out.splice(edit.from, edit.to - edit.from, ...edit.text)
  return out.join('')
}

const isText = (text: string) => !text.includes('\0')

function committedText(
  repoRoot: string,
  path: string,
  stored = false
): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(
      gitExecutable(),
      ['cat-file', stored ? 'blob' : '--filters', `HEAD:${path}`],
      {
        cwd: repoRoot,
        env: withTelemetryOptOut({ ...process.env }),
        encoding: 'latin1',
        maxBuffer: SNAPSHOT_MAX_BYTES * 4,
        timeout: 30_000,
      },
      (error, stdout) => resolve(error || !isText(stdout) ? undefined : stdout)
    )
  })
}

class NotOwnFileError extends Error {}

/** The path of a regular file of the repository; throws when it, or a folder above it, is a link. */
function ownFile(repoRoot: string, path: string): string {
  const refuse = () => new NotOwnFileError(`${path} is not a regular file of the repository`)
  const parts = path.split(sep === '/' ? '/' : /[\\/]/)
  if (isAbsolute(path) || parts.includes('..')) throw refuse()
  let full = realpathSync(repoRoot)
  for (const part of parts) {
    full = join(full, part)
    if (lstatSync(full).isSymbolicLink()) throw refuse()
  }
  if (!lstatSync(full).isFile()) throw refuse()
  return full
}

export const nodeSessionFiles: SessionFiles = {
  async read(repoRoot, path) {
    try {
      const full = ownFile(repoRoot, path)
      if (lstatSync(full).size > SNAPSHOT_MAX_BYTES) return null
      const text = readFileSync(full, 'latin1')
      return isText(text) ? text : null
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : null
    }
  },
  committed: committedText,
  linked(repoRoot, path) {
    try {
      ownFile(repoRoot, path)
      return false
    } catch (error) {
      return error instanceof NotOwnFileError
    }
  },
  async write(repoRoot, path, content) {
    const flags = constants.O_WRONLY | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0)
    const file = openSync(ownFile(repoRoot, path), flags)
    try {
      writeFileSync(file, content, 'latin1')
    } finally {
      closeSync(file)
    }
  },
}

export type TurnShare =
  | Readonly<{ kind: 'whole' }>
  | Readonly<{ kind: 'split'; after: string; agentOnly: string }>
  | Readonly<{ kind: 'none' }>

/**
 * What the session's branch gets of a file that had changes before the turn: `split`, the
 * committed text with the turn's change replayed on it; `none` when the turn's change cannot be
 * told from the person's (a text that cannot be compared, a file HEAD lacks, a hunk over the
 * person's lines, a path that is or was not a regular file of the repository) or the turn changed
 * nothing; `whole` when there is nothing to tell apart: the file was or is gone, or the turn's
 * write came before the starting state was read (`late`: a harness log that arrives in one flush,
 * as Pi's does).
 */
export async function turnShare(
  files: SessionFiles,
  repoRoot: string,
  path: string,
  before: string | null | undefined,
  /** The starting text may be from after the turn's write. */
  late = true
): Promise<TurnShare> {
  if (before === null || files.linked?.(repoRoot, path)) return { kind: 'none' }
  if (before === undefined) return { kind: 'whole' }
  const after = await files.read(repoRoot, path)
  if (after === null) return { kind: 'none' }
  if (after === undefined) return { kind: 'whole' }
  if (after === before) return { kind: late ? 'whole' : 'none' }
  const committed = await files.committed(repoRoot, path)
  if (committed === undefined) return { kind: 'none' }
  let agentOnly = replayChange(before, after, committed)
  if (agentOnly === undefined) {
    // With `autocrlf` a checkout writes CRLF, but an agent or an editor can have written the file
    // with the line endings git stores.
    const stored = await files.committed(repoRoot, path, true)
    if (stored !== undefined && stored !== committed)
      agentOnly = replayChange(before, after, stored)
  }
  if (agentOnly === undefined || agentOnly === committed) return { kind: 'none' }
  return agentOnly === after ? { kind: 'whole' } : { kind: 'split', after, agentOnly }
}
