/*
 * Off-main-thread diff render protocol (#677, the #399 residue box "diff
 * parsing/rendering runs off the main thread"). The messages carry compact
 * primitive arrays instead of a `DiffHunk` object for every hunk and line, so
 * the structured clone in both directions stays proportional to the text, not
 * to tens of thousands of nested objects. `DiffHunk` pages go in as one
 * prefixed body string per hunk and rendered bodies come back the same way;
 * the pure model on each side expands them to the pane's exact payload.
 */
import type { DiffHunk } from '@adea-ai/types/dev-runtime'
import type { RenderedDiffLine } from './source-control-model'

/** One hunk's rendered body (the pane draws its own hunk bar, so the meta
 *  header line is intentionally not part of the payload). */
type RenderedHunk = Readonly<{
  /** The hunk's index in the flat diff page the request carried. */
  index: number
  lines: readonly RenderedDiffLine[]
  /** The hunk hit the render budget and its tail was cut. */
  truncated: boolean
}>

export type RenderedFileGroup = Readonly<{
  path: string
  hunks: readonly RenderedHunk[]
}>

/** What the main thread posts to the worker: unique paths, one path index and
 *  line count per hunk, and each hunk's `+`/`-`/` ` prefixed lines joined by
 *  newlines (diff lines are line-split text, so they never contain one). */
export type DiffRenderRequest = Readonly<{
  id: number
  budgetLines: number
  paths: readonly string[]
  hunkPaths: readonly number[]
  hunkLineCounts: readonly number[]
  bodies: readonly string[]
}>

type DiffRenderSuccess = Readonly<{
  id: number
  ok: true
  paths: readonly string[]
  hunkCounts: readonly number[]
  indices: readonly number[]
  truncated: readonly boolean[]
  bodies: readonly string[]
}>

type DiffRenderFailure = Readonly<{
  id: number
  ok: false
}>

export type DiffRenderReply = DiffRenderSuccess | DiffRenderFailure

const isStringArray = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string')
const isNumberArray = (value: unknown): value is readonly number[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'number')
const isBooleanArray = (value: unknown): value is readonly boolean[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'boolean')

/** Structural reply validation: a malformed frame is refused, never trusted. */
export function isDiffRenderReply(value: unknown): value is DiffRenderReply {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Record<string, unknown>
  if (typeof candidate.id !== 'number' || typeof candidate.ok !== 'boolean') return false
  if (!candidate.ok) return true
  if (
    !isStringArray(candidate.paths) ||
    !isNumberArray(candidate.hunkCounts) ||
    !isNumberArray(candidate.indices) ||
    !isBooleanArray(candidate.truncated) ||
    !isStringArray(candidate.bodies)
  )
    return false
  const hunkCounts = candidate.hunkCounts
  const paths = candidate.paths
  if (paths.length !== hunkCounts.length) return false
  let hunks = 0
  for (const count of hunkCounts) {
    if (!Number.isSafeInteger(count) || count < 0) return false
    hunks += count
  }
  return (
    candidate.indices.length === hunks &&
    candidate.truncated.length === hunks &&
    candidate.bodies.length === hunks
  )
}

/** Encodes a fetched page for the worker without cloning one object per hunk
 *  and line. Every line is read once and prefixed here. */
export function encodeDiffRenderRequest(
  id: number,
  hunks: readonly DiffHunk[],
  budgetLines: number
): DiffRenderRequest {
  const pathIds = new Map<string, number>()
  const paths: string[] = []
  const hunkPaths: number[] = []
  const hunkLineCounts: number[] = []
  const bodies: string[] = []
  for (const hunk of hunks) {
    const path = hunk.path.relativePath
    let pathId = pathIds.get(path)
    if (pathId === undefined) {
      pathId = paths.length
      pathIds.set(path, pathId)
      paths.push(path)
    }
    hunkPaths.push(pathId)
    const lines = hunk.lines
    const count = lines.length
    hunkLineCounts.push(count)
    if (count === 0) {
      bodies.push('')
      continue
    }
    let body = ''
    for (let at = 0; at < count; at += 1) {
      const line = lines[at]!
      const prefixed = `${line.kind === 'add' ? '+' : line.kind === 'delete' ? '-' : ' '}${line.text}`
      body = at === 0 ? prefixed : `${body}\n${prefixed}`
    }
    bodies.push(body)
  }
  return { id, budgetLines, paths, hunkPaths, hunkLineCounts, bodies }
}
