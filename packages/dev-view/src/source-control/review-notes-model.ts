/*
 * Local review notes on an agent's uncommitted diff (#395). The Source Control
 * pane's diff dock lets a person anchor notes to one line, a range of lines or a
 * whole file, collect them in a pending review, and send them as ONE bounded
 * follow-up to the session that owns the worktree. Everything here is pure so
 * the rules are tested without a pane:
 *
 * - An anchor records what the note was written against: the diff mode, the
 *   path (and the old path of a rename), the side and line range, the HEAD and
 *   index the status read reported, the exact selected diff lines (count, first
 *   line and a content digest) and a short excerpt for display and for the
 *   message.
 * - Revalidation looks for those exact lines in the current diff. Found where
 *   they were: `current`. Found once somewhere else (lines moved, the hunk was
 *   staged, the file was renamed): `reanchored`, and the UI says so. Not found,
 *   or found more than once: `stale`. A stale note is never attached to another
 *   line and is never sent; the person edits, detaches or removes it.
 * - The message is bounded by the host follow-up limit; drafts clear only when
 *   the host acknowledged the exact note revisions that were sent.
 *
 * Orca's annotate-diff workflow (stablyai/orca, docs/review/annotate-ai-diff and
 * diff-comment-line-range.ts at b0b4b139) was the design reference; no source
 * was copied, see docs/research/dev-view-donor-audit.md.
 */
import type { DiffHunk, Scope } from '@adea-ai/types/dev-runtime'
import { FOLLOW_UP_TEXT_MAX_BYTES } from '@adea-ai/types/dev-runtime-follow-ups'

export type ReviewDiffMode = 'worktree' | 'staged'
export type ReviewSide = 'old' | 'new'
type ReviewLineKind = 'context' | 'add' | 'delete'

/** Notes one worktree may hold; a review larger than this is several reviews. */
export const REVIEW_NOTES_MAX = 50
/** A note's own text. */
export const REVIEW_NOTE_BODY_MAX = 4_000
/** Lines one note may span. */
export const REVIEW_RANGE_MAX_LINES = 200
/** Excerpt lines kept per note, and characters per excerpt line. */
const EXCERPT_LINES = 8
const EXCERPT_LINE_CHARS = 200
/** Drafts older than this are dropped when the pane next loads them. */
export const REVIEW_DRAFT_TTL_MS = 14 * 24 * 60 * 60 * 1000
/** The stored drafts of one worktree, serialized. */
const REVIEW_STORAGE_MAX_CHARS = 256 * 1024

/** One diff line with the line numbers it has on each side. */
export type NumberedDiffLine = Readonly<{
  kind: ReviewLineKind
  text: string
  oldLine?: number
  newLine?: number
}>

/** Numbers a hunk's lines: context lines have both sides, additions only the
 *  new side, deletions only the old side. */
export function numberHunkLines(hunk: Pick<DiffHunk, 'oldStart' | 'newStart' | 'lines'>) {
  const numbered: NumberedDiffLine[] = []
  let oldLine = hunk.oldStart
  let newLine = hunk.newStart
  for (const line of hunk.lines) {
    if (line.kind === 'context')
      numbered.push({
        kind: line.kind,
        text: line.text,
        oldLine: oldLine++,
        newLine: newLine++,
      })
    else if (line.kind === 'add')
      numbered.push({ kind: line.kind, text: line.text, newLine: newLine++ })
    else numbered.push({ kind: line.kind, text: line.text, oldLine: oldLine++ })
  }
  return numbered as readonly NumberedDiffLine[]
}

export type ReviewRange = Readonly<{
  side: ReviewSide
  start: number
  end: number
}>

/** The side and range a run of selected lines covers: the new side whenever
 *  any line exists there, the old side for a run of deletions only. */
export function rangeOfLines(lines: readonly NumberedDiffLine[]): ReviewRange | undefined {
  if (lines.length === 0) return undefined
  const side: ReviewSide = lines.some((line) => line.newLine !== undefined) ? 'new' : 'old'
  const numbers = lines
    .map((line) => (side === 'new' ? line.newLine : line.oldLine))
    .filter((value): value is number => value !== undefined)
  return { side, start: Math.min(...numbers), end: Math.max(...numbers) }
}

export function rangeLabel(range: ReviewRange | undefined): string {
  if (!range) return 'File'
  const where =
    range.start === range.end ? `Line ${range.start}` : `Lines ${range.start}–${range.end}`
  return range.side === 'old' ? `${where} (removed)` : where
}

function linePrefix(kind: ReviewLineKind): string {
  return kind === 'add' ? '+' : kind === 'delete' ? '-' : ' '
}

/** The canonical text of a selected run: one prefixed line per diff line. */
function runText(lines: readonly NumberedDiffLine[]): string {
  return lines.map((line) => `${linePrefix(line.kind)}${line.text}`).join('\n')
}

/** FNV-1a over UTF-16 code units, as 8 hex digits. Equality evidence for a
 *  run of diff lines, not a security digest: a match is still confirmed by the
 *  run's length and first line. */
export function contentDigest(text: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

/** U+FFFD, written as a code point so no tool can fold the escape. */
const REPLACEMENT_CHARACTER = String.fromCodePoint(0xfffd)

/** True for a C0 control or DEL. */
function isControl(code: number): boolean {
  return code < 0x20 || code === 0x7f
}

/** Replaces every control (tab aside) so an excerpt of a file with odd bytes
 *  still fits a message the follow-up queue accepts. */
function printable(text: string): string {
  let out = ''
  for (const char of text) {
    const code = char.charCodeAt(0)
    out += isControl(code) && code !== 0x09 ? REPLACEMENT_CHARACTER : char
  }
  return out
}

/** A note body keeps its line breaks; other controls (tab aside) become spaces. */
function printableBody(text: string): string {
  let out = ''
  for (const char of text.replaceAll('\r\n', '\n').replaceAll('\r', '\n')) {
    const code = char.charCodeAt(0)
    out += isControl(code) && code !== 0x09 && code !== 0x0a ? ' ' : char
  }
  return out
}

function excerptOf(lines: readonly NumberedDiffLine[]): readonly string[] {
  return lines.slice(0, EXCERPT_LINES).map((line) => {
    const text = printable(`${linePrefix(line.kind)}${line.text}`)
    return text.length > EXCERPT_LINE_CHARS ? `${text.slice(0, EXCERPT_LINE_CHARS - 1)}…` : text
  })
}

export type ReviewAnchor = Readonly<{
  mode: ReviewDiffMode
  path: string
  /** A renamed file's previous path. */
  oldPath?: string
  /** Absent for a note about the whole file. */
  range?: ReviewRange
  /** The selected run of diff lines: how many, the first one, and a digest of all. */
  lineCount?: number
  firstLine?: string
  digest?: string
  excerpt: readonly string[]
  /** What the status read reported when the note was written. */
  headSha?: string
  indexSha?: string
}>

export type ReviewNote = Readonly<{
  id: string
  /** Bumped by every edit; acknowledgement clears only the revision that was sent. */
  revision: number
  body: string
  anchor: ReviewAnchor
  createdAt: string
  updatedAt: string
}>

export type AnchorRevision = Readonly<{ headSha?: string; indexSha?: string }>

/** Anchors a run of lines from ONE hunk. Refuses an empty or oversized run. */
export function anchorLines(input: {
  mode: ReviewDiffMode
  hunk: Pick<DiffHunk, 'path' | 'oldPath'>
  lines: readonly NumberedDiffLine[]
  revision?: AnchorRevision
}): ReviewAnchor | undefined {
  const range = rangeOfLines(input.lines)
  if (!range || input.lines.length > REVIEW_RANGE_MAX_LINES) return undefined
  const oldPath = input.hunk.oldPath?.relativePath
  return {
    mode: input.mode,
    path: input.hunk.path.relativePath,
    ...(oldPath && oldPath !== input.hunk.path.relativePath ? { oldPath } : {}),
    range,
    lineCount: input.lines.length,
    firstLine: runText(input.lines.slice(0, 1)),
    digest: contentDigest(runText(input.lines)),
    excerpt: excerptOf(input.lines),
    ...(input.revision?.headSha ? { headSha: input.revision.headSha } : {}),
    ...(input.revision?.indexSha ? { indexSha: input.revision.indexSha } : {}),
  }
}

/** A note about a whole file: no lines, so it only needs the file in the diff. */
export function anchorFile(input: {
  mode: ReviewDiffMode
  path: string
  oldPath?: string
  revision?: AnchorRevision
}): ReviewAnchor {
  return {
    mode: input.mode,
    path: input.path,
    ...(input.oldPath && input.oldPath !== input.path ? { oldPath: input.oldPath } : {}),
    excerpt: [],
    ...(input.revision?.headSha ? { headSha: input.revision.headSha } : {}),
    ...(input.revision?.indexSha ? { indexSha: input.revision.indexSha } : {}),
  }
}

// ─── Revalidation ──────────────────────────────────────────────────────────

/** The current diff of each mode, as fetched. An absent mode was not read; a
 *  `partial` mode is a first page only, so a file missing from it is unknown,
 *  not gone. */
export type ReviewDiffSnapshot = Readonly<
  Partial<Record<ReviewDiffMode, readonly DiffHunk[]>> & {
    partial?: Readonly<Partial<Record<ReviewDiffMode, boolean>>>
  }
>

export type ReviewNoteState =
  | Readonly<{ kind: 'current' }>
  | Readonly<{
      kind: 'reanchored'
      anchor: ReviewAnchor
      why: 'moved' | 'mode' | 'renamed'
    }>
  | Readonly<{
      kind: 'stale'
      why: 'lines_changed' | 'ambiguous' | 'file_gone'
    }>
  | Readonly<{ kind: 'unchecked' }>

type Match = Readonly<{
  mode: ReviewDiffMode
  hunk: DiffHunk
  range: ReviewRange
}>

/** Every place a note's exact run of lines appears in one mode's hunks of a path. */
function findRuns(
  anchor: ReviewAnchor,
  mode: ReviewDiffMode,
  hunks: readonly DiffHunk[],
  path: string
): Match[] {
  const matches: Match[] = []
  const count = anchor.lineCount ?? 0
  if (count < 1 || !anchor.firstLine || !anchor.digest) return matches
  for (const hunk of hunks) {
    if (hunk.path.relativePath !== path) continue
    const lines = numberHunkLines(hunk)
    for (let start = 0; start + count <= lines.length; start += 1) {
      const first = lines[start]!
      if (`${linePrefix(first.kind)}${first.text}` !== anchor.firstLine) continue
      const run = lines.slice(start, start + count)
      if (contentDigest(runText(run)) !== anchor.digest) continue
      const range = rangeOfLines(run)
      if (range) matches.push({ mode, hunk, range })
    }
  }
  return matches
}

function sameRange(left: ReviewRange | undefined, right: ReviewRange | undefined): boolean {
  return left?.side === right?.side && left?.start === right?.start && left?.end === right?.end
}

/** Where the note's file is now: its own path, or the new path of a rename
 *  that started from it. Undefined when the mode's diff no longer has it. */
function pathIn(
  hunks: readonly DiffHunk[],
  anchor: ReviewAnchor
): { path: string; oldPath?: string } | undefined {
  const own = hunks.find((hunk) => hunk.path.relativePath === anchor.path)
  if (own)
    return {
      path: anchor.path,
      ...(own.oldPath ? { oldPath: own.oldPath.relativePath } : {}),
    }
  const renamed = hunks.find((hunk) => hunk.oldPath?.relativePath === anchor.path)
  return renamed ? { path: renamed.path.relativePath, oldPath: anchor.path } : undefined
}

/**
 * Checks one note against the current diff. The note's own mode is searched
 * first, then the other mode (a staged or unstaged hunk moves between them).
 * Exactly one match elsewhere re-anchors; none or several is stale.
 */
export function revalidateNote(note: ReviewNote, diff: ReviewDiffSnapshot): ReviewNoteState {
  const modes: ReviewDiffMode[] = [
    note.anchor.mode,
    note.anchor.mode === 'worktree' ? 'staged' : 'worktree',
  ]
  const read = modes.filter((mode) => diff[mode] !== undefined)
  if (!read.includes(note.anchor.mode)) return { kind: 'unchecked' }
  const anchor = note.anchor
  // A file missing from a first page may be on a later one: unknown, not gone.
  let unknown = false
  const locate = (mode: ReviewDiffMode) => {
    const where = pathIn(diff[mode]!, anchor)
    if (!where && diff.partial?.[mode]) unknown = true
    return where
  }
  if (!anchor.range) {
    for (const mode of read) {
      const where = locate(mode)
      if (!where) continue
      if (mode === anchor.mode && where.path === anchor.path) return { kind: 'current' }
      return {
        kind: 'reanchored',
        why: where.path !== anchor.path ? 'renamed' : 'mode',
        anchor: {
          ...anchor,
          mode,
          path: where.path,
          ...(where.oldPath ? { oldPath: where.oldPath } : {}),
        },
      }
    }
    return unknown ? { kind: 'unchecked' } : { kind: 'stale', why: 'file_gone' }
  }
  let sawFile = false
  for (const mode of read) {
    const where = locate(mode)
    if (!where) continue
    sawFile = true
    const matches = findRuns(anchor, mode, diff[mode]!, where.path)
    if (
      mode === anchor.mode &&
      where.path === anchor.path &&
      matches.some((match) => sameRange(match.range, anchor.range))
    )
      return { kind: 'current' }
    if (matches.length > 1) return { kind: 'stale', why: 'ambiguous' }
    const [match] = matches
    if (match) {
      const oldPath = match.hunk.oldPath?.relativePath
      return {
        kind: 'reanchored',
        why: where.path !== anchor.path ? 'renamed' : mode !== anchor.mode ? 'mode' : 'moved',
        anchor: {
          ...anchor,
          mode,
          path: where.path,
          ...(oldPath && oldPath !== where.path ? { oldPath } : {}),
          range: match.range,
        },
      }
    }
  }
  if (unknown && !sawFile) return { kind: 'unchecked' }
  return { kind: 'stale', why: sawFile ? 'lines_changed' : 'file_gone' }
}

export function noteStateLabel(state: ReviewNoteState): string | undefined {
  switch (state.kind) {
    case 'reanchored':
      return state.why === 'renamed'
        ? `Moved to ${state.anchor.path}`
        : state.why === 'mode'
          ? `Now in ${state.anchor.mode === 'staged' ? 'Staged' : 'Working tree'}`
          : `Moved to ${rangeLabel(state.anchor.range).toLowerCase()}`
    case 'stale':
      return state.why === 'file_gone'
        ? 'File no longer changed'
        : state.why === 'ambiguous'
          ? 'Lines appear more than once'
          : 'Lines changed'
    default:
      return undefined
  }
}

/** The anchor a note is shown and sent with: a re-anchored note uses its new place. */
export function effectiveAnchor(
  note: ReviewNote,
  state: ReviewNoteState | undefined
): ReviewAnchor {
  return state?.kind === 'reanchored' ? state.anchor : note.anchor
}

// ─── Drafts ────────────────────────────────────────────────────────────────

function clampBody(body: string): string {
  return body.trim().slice(0, REVIEW_NOTE_BODY_MAX)
}

export function addNote(
  notes: readonly ReviewNote[],
  input: { id: string; body: string; anchor: ReviewAnchor; now: Date }
): readonly ReviewNote[] | undefined {
  const body = clampBody(input.body)
  if (body.length === 0 || notes.length >= REVIEW_NOTES_MAX) return undefined
  const at = input.now.toISOString()
  return [
    ...notes,
    {
      id: input.id,
      revision: 1,
      body,
      anchor: input.anchor,
      createdAt: at,
      updatedAt: at,
    },
  ]
}

export function editNote(
  notes: readonly ReviewNote[],
  id: string,
  body: string,
  now: Date
): readonly ReviewNote[] {
  const text = clampBody(body)
  if (text.length === 0) return notes
  return notes.map((note) =>
    note.id === id && note.body !== text
      ? {
          ...note,
          body: text,
          revision: note.revision + 1,
          updatedAt: now.toISOString(),
        }
      : note
  )
}

/** Moves a re-anchored note to where it was found, or detaches a stale one to a file note. */
export function replaceAnchor(
  notes: readonly ReviewNote[],
  id: string,
  anchor: ReviewAnchor,
  now: Date
) {
  return notes.map((note) =>
    note.id === id
      ? {
          ...note,
          anchor,
          revision: note.revision + 1,
          updatedAt: now.toISOString(),
        }
      : note
  ) as readonly ReviewNote[]
}

export function removeNote(notes: readonly ReviewNote[], id: string): readonly ReviewNote[] {
  return notes.filter((note) => note.id !== id)
}

export type SentNote = Readonly<{ id: string; revision: number }>

/** Clears exactly the notes the host acknowledged, at the revision that was
 *  sent. A note added or edited while the send was in flight stays. */
export function acknowledgeNotes(
  notes: readonly ReviewNote[],
  sent: readonly SentNote[]
): readonly ReviewNote[] {
  const acknowledged = new Map(sent.map((entry) => [entry.id, entry.revision]))
  return notes.filter((note) => acknowledged.get(note.id) !== note.revision)
}

// ─── Persistence ───────────────────────────────────────────────────────────

type ReviewStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

export function reviewNotesStorageKey(scope: Scope, worktreeId: string): string {
  return `adea.dev-review-notes.v1:${[
    scope.accountId,
    scope.workspaceId,
    scope.runtimeNodeId,
    worktreeId,
  ]
    .map(encodeURIComponent)
    .join(':')}`
}

function isString(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length <= max
}

function isLine(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function decodeAnchor(value: unknown): ReviewAnchor | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const raw = value as Record<string, unknown>
  if (raw.mode !== 'worktree' && raw.mode !== 'staged') return undefined
  if (!isString(raw.path, 4_096) || raw.path.length === 0) return undefined
  if (raw.oldPath !== undefined && !isString(raw.oldPath, 4_096)) return undefined
  if (!Array.isArray(raw.excerpt) || raw.excerpt.length > EXCERPT_LINES) return undefined
  if (!raw.excerpt.every((line) => isString(line, EXCERPT_LINE_CHARS))) return undefined
  for (const key of ['headSha', 'indexSha'] as const)
    if (raw[key] !== undefined && !isString(raw[key], 128)) return undefined
  let range: ReviewRange | undefined
  if (raw.range !== undefined) {
    const candidate = raw.range as Record<string, unknown>
    if (typeof candidate !== 'object' || candidate === null) return undefined
    if (candidate.side !== 'old' && candidate.side !== 'new') return undefined
    if (!isLine(candidate.start) || !isLine(candidate.end) || candidate.end < candidate.start)
      return undefined
    range = {
      side: candidate.side,
      start: candidate.start,
      end: candidate.end,
    }
    if (!isLine(raw.lineCount) || raw.lineCount < 1 || raw.lineCount > REVIEW_RANGE_MAX_LINES)
      return undefined
    if (!isString(raw.firstLine, 100_000) || !isString(raw.digest, 16)) return undefined
  }
  return {
    mode: raw.mode,
    path: raw.path,
    ...(typeof raw.oldPath === 'string' ? { oldPath: raw.oldPath } : {}),
    ...(range
      ? {
          range,
          lineCount: raw.lineCount as number,
          firstLine: raw.firstLine as string,
          digest: raw.digest as string,
        }
      : {}),
    excerpt: raw.excerpt as string[],
    ...(typeof raw.headSha === 'string' ? { headSha: raw.headSha } : {}),
    ...(typeof raw.indexSha === 'string' ? { indexSha: raw.indexSha } : {}),
  }
}

function decodeNote(value: unknown): ReviewNote | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const raw = value as Record<string, unknown>
  if (!isString(raw.id, 128) || raw.id.length === 0) return undefined
  if (!isLine(raw.revision) || raw.revision < 1) return undefined
  if (!isString(raw.body, REVIEW_NOTE_BODY_MAX) || raw.body.trim().length === 0) return undefined
  if (!isString(raw.createdAt, 64) || !isString(raw.updatedAt, 64)) return undefined
  if (Number.isNaN(Date.parse(raw.updatedAt))) return undefined
  const anchor = decodeAnchor(raw.anchor)
  if (!anchor) return undefined
  return {
    id: raw.id,
    revision: raw.revision,
    body: raw.body,
    anchor,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  }
}

/** Reads one worktree's drafts. Damaged entries are dropped one by one, expired
 *  drafts are dropped, and a store that cannot be read yields none. */
export function loadReviewNotes(
  storage: ReviewStorage | undefined,
  key: string,
  now: Date
): readonly ReviewNote[] {
  let raw: string | null = null
  try {
    raw = storage?.getItem(key) ?? null
  } catch {
    return []
  }
  if (!raw || raw.length > REVIEW_STORAGE_MAX_CHARS) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }
  const record = parsed as { version?: unknown; notes?: unknown }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    record.version !== 1 ||
    !Array.isArray(record.notes)
  )
    return []
  const notes: ReviewNote[] = []
  const seen = new Set<string>()
  for (const entry of record.notes.slice(0, REVIEW_NOTES_MAX)) {
    const note = decodeNote(entry)
    if (!note || seen.has(note.id)) continue
    if (now.getTime() - Date.parse(note.updatedAt) > REVIEW_DRAFT_TTL_MS) continue
    seen.add(note.id)
    notes.push(note)
  }
  return notes
}

/** Whether the stored drafts hold something `loadReviewNotes` cannot give back. */
function damagedDrafts(raw: string): boolean {
  try {
    const record = JSON.parse(raw) as { version?: unknown; notes?: unknown } | null
    return (
      raw.length > REVIEW_STORAGE_MAX_CHARS ||
      record?.version !== 1 ||
      !Array.isArray(record.notes) ||
      record.notes.length > REVIEW_NOTES_MAX ||
      !record.notes.every(decodeNote)
    )
  } catch {
    return true
  }
}

/**
 * Applies `change` to the drafts as they are stored now, so a note written in another window or
 * pane on this worktree stays. `shown` is what this pane holds: it is the base only while the
 * store refused its last write (`unsaved`) or does not answer.
 */
export function changeReviewNotes(
  storage: ReviewStorage | undefined,
  key: string,
  held: Readonly<{ shown: readonly ReviewNote[]; unsaved: boolean }>,
  now: Date,
  change: (notes: readonly ReviewNote[]) => readonly ReviewNote[]
): Readonly<{ shown: readonly ReviewNote[]; unsaved: boolean }> {
  let base = held.shown
  try {
    if (!held.unsaved && storage) {
      storage.getItem(key)
      base = loadReviewNotes(storage, key, now)
    }
  } catch {
    // The store does not answer: this pane's copy stands.
  }
  const shown = change(base)
  return { shown, unsaved: !saveReviewNotes(storage, key, shown) }
}

/** Writes one worktree's drafts; an empty review removes the entry. Returns
 *  false when the store refused the write (the drafts stay in memory). */
export function saveReviewNotes(
  storage: ReviewStorage | undefined,
  key: string,
  notes: readonly ReviewNote[]
): boolean {
  if (!storage) return false
  try {
    // Drafts that do not read whole are kept beside the ones that replace them.
    const raw = storage.getItem(key)
    if (raw && damagedDrafts(raw)) storage.setItem(`${key}:quarantine:v1`, raw)
    if (notes.length === 0) {
      storage.removeItem(key)
      return true
    }
    const text = JSON.stringify({ version: 1, notes })
    if (text.length > REVIEW_STORAGE_MAX_CHARS) return false
    storage.setItem(key, text)
    return true
  } catch {
    return false
  }
}

// ─── Target session ────────────────────────────────────────────────────────

/** A session that may own the worktree under review. */
export type ReviewSessionCandidate = Readonly<{
  id: string
  title: string
  generation?: number
  state: string
  worktreeId?: string
}>

export type ReviewTarget = Readonly<{
  runtimeSessionId: string
  generation: number
  title: string
}>

export type ReviewTargetResolution =
  | Readonly<{
      kind: 'resolved'
      target: ReviewTarget
      by: 'identity' | 'choice'
    }>
  | Readonly<{ kind: 'ambiguous'; candidates: readonly ReviewTarget[] }>
  | Readonly<{ kind: 'none' }>

const ENDED = new Set(['completed', 'failed', 'cancelled', 'archived'])

/** The sessions on this worktree that can still take a follow-up. */
export function liveReviewTargets(
  candidates: readonly ReviewSessionCandidate[],
  worktreeId: string | undefined
): readonly ReviewTarget[] {
  if (!worktreeId) return []
  return candidates
    .filter(
      (candidate) =>
        candidate.worktreeId === worktreeId &&
        !ENDED.has(candidate.state) &&
        Number.isSafeInteger(candidate.generation) &&
        (candidate.generation ?? 0) >= 1
    )
    .map((candidate) => ({
      runtimeSessionId: candidate.id,
      generation: candidate.generation!,
      title: candidate.title,
    }))
}

/**
 * The session a review goes to. The only live session on the worktree owns it
 * by identity. With several, the person must choose; a choice that is no
 * longer live (ended, or a new generation) resolves to nothing rather than to
 * a neighbour.
 */
export function resolveReviewTarget(
  targets: readonly ReviewTarget[],
  chosen?: Readonly<{ runtimeSessionId: string; generation: number }>
): ReviewTargetResolution {
  if (chosen) {
    const match = targets.find(
      (target) =>
        target.runtimeSessionId === chosen.runtimeSessionId &&
        target.generation === chosen.generation
    )
    if (match) return { kind: 'resolved', target: match, by: 'choice' }
  }
  if (targets.length === 1) return { kind: 'resolved', target: targets[0]!, by: 'identity' }
  if (targets.length > 1) return { kind: 'ambiguous', candidates: targets }
  return { kind: 'none' }
}

// ─── The message ───────────────────────────────────────────────────────────

export type ComposedReview =
  | Readonly<{
      ok: true
      text: string
      bytes: number
      sent: readonly SentNote[]
      /** Notes left out because their lines are stale or not yet checked. */
      skipped: number
      /** Notes sent without their excerpt so the message fits. */
      excerptsDropped: number
    }>
  | Readonly<{ ok: false; reason: 'empty' | 'too_long' }>

function byteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength
}

function sideWords(anchor: ReviewAnchor): string {
  const where = anchor.mode === 'staged' ? 'staged diff' : 'working-tree diff'
  if (!anchor.range) return `whole file, ${where}`
  return `${rangeLabel(anchor.range).toLowerCase().replace(' (removed)', '')}, ${anchor.range.side === 'old' ? 'removed side' : 'new side'}, ${where}`
}

function noteBlock(
  index: number,
  note: ReviewNote,
  anchor: ReviewAnchor,
  withExcerpt: boolean
): string {
  const renamed = anchor.oldPath ? ` (renamed from ${anchor.oldPath})` : ''
  const lines = [`${index}. ${anchor.path}${renamed} (${sideWords(anchor)})`]
  if (withExcerpt && anchor.excerpt.length > 0) {
    const more =
      (anchor.lineCount ?? 0) > anchor.excerpt.length
        ? `\n   … ${anchor.lineCount! - anchor.excerpt.length} more lines`
        : ''
    lines.push(
      `   \`\`\`diff\n${anchor.excerpt.map((line) => `   ${line}`).join('\n')}${more}\n   \`\`\``
    )
  }
  lines.push(
    ...printableBody(note.body)
      .split('\n')
      .map((line) => `   ${line}`)
  )
  return lines.join('\n')
}

/**
 * One actionable message for the agent: what the notes are about, then each
 * note with its path, side, range and a short excerpt. Only current and
 * re-anchored notes are sent (with their current place). It fits the host's
 * follow-up limit by dropping excerpts from the last note backwards; if the
 * notes alone do not fit, it refuses rather than cutting a note.
 */
export function composeReview(input: {
  notes: readonly ReviewNote[]
  states: ReadonlyMap<string, ReviewNoteState>
  branch?: string
  headSha?: string
  maxBytes?: number
}): ComposedReview {
  const maxBytes = input.maxBytes ?? FOLLOW_UP_TEXT_MAX_BYTES
  const ready = input.notes.filter((note) => {
    const state = input.states.get(note.id)
    return state?.kind === 'current' || state?.kind === 'reanchored'
  })
  if (ready.length === 0) return { ok: false, reason: 'empty' }
  const where = [
    input.branch ? `branch ${input.branch}` : undefined,
    input.headSha ? `HEAD ${input.headSha.slice(0, 12)}` : undefined,
  ]
    .filter(Boolean)
    .join(', ')
  const header = [
    `Review feedback on your uncommitted changes${where ? ` (${where})` : ''}: ${ready.length} ${ready.length === 1 ? 'note' : 'notes'}.`,
    'Revise the code to address each note. Paths are relative to the worktree root and line numbers are from the diff named on each note. When you are done, reply with a short summary of what you changed for each note.',
  ].join('\n')
  const anchors = ready.map((note) => effectiveAnchor(note, input.states.get(note.id)))
  const withExcerpt = ready.map(() => true)
  const build = () =>
    `${header}\n\n${ready.map((note, index) => noteBlock(index + 1, note, anchors[index]!, withExcerpt[index]!)).join('\n\n')}\n`
  let text = build()
  let dropped = 0
  for (let index = ready.length - 1; index >= 0 && byteLength(text) > maxBytes; index -= 1) {
    if (anchors[index]!.excerpt.length === 0) continue
    withExcerpt[index] = false
    dropped += 1
    text = build()
  }
  const bytes = byteLength(text)
  if (bytes > maxBytes) return { ok: false, reason: 'too_long' }
  return {
    ok: true,
    text,
    bytes,
    sent: ready.map((note) => ({ id: note.id, revision: note.revision })),
    skipped: input.notes.length - ready.length,
    excerptsDropped: dropped,
  }
}
