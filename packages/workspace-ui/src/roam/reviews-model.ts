import type { DiffAnchor, DiffRow } from '@adea-ai/dev-view/diff-view'
import type {
  RoamReviewAnchor,
  RoamReviewComment,
  RoamReviewRange,
  RoamStack,
} from '@adea-ai/types/roam/reviews'

/** The longest line Roam keeps of a comment's quote. */
const QUOTE_MAX = 4000
/** A diff longer than this opens cut, so one generated file cannot freeze the view. */
export const DIFF_ROWS_SHOWN = 2000
/** With more files than this they start closed, and none is read before it is opened. */
export const FILES_OPEN_MAX = 20

export type RoamReviewThread = Readonly<{
  id: string
  start: RoamReviewComment
  replies: readonly RoamReviewComment[]
}>

export function groupBy<T>(
  items: readonly T[],
  keyOf: (item: T) => string
): ReadonlyMap<string, readonly T[]> {
  const groups = new Map<string, T[]>()
  for (const item of items) {
    const group = groups.get(keyOf(item))
    if (group) group.push(item)
    else groups.set(keyOf(item), [item])
  }
  return groups
}

export function threadsOf(comments: readonly RoamReviewComment[]): readonly RoamReviewThread[] {
  const replies = groupBy(
    comments.filter((comment) => comment.parent !== ''),
    (comment) => comment.parent
  )
  return comments
    .filter((comment) => comment.parent === '')
    .map((start) => ({ id: start.comment, start, replies: replies.get(start.comment) ?? [] }))
}

export type RangeChoice = Readonly<{ value: string; label: string; range: RoamReviewRange }>

/** What a review can show: everything since the base, the uncommitted changes, or one commit. */
export function rangeChoices(stack: RoamStack): readonly RangeChoice[] {
  const newest = stack.revisions[0]
  const oldest = stack.revisions.at(-1)
  if (!newest || !oldest) return []
  const all: RangeChoice = {
    value: 'all',
    label: stack.base ? `All changes since ${stack.base.name}` : 'All changes',
    range: { from: oldest.revision, to: newest.revision },
  }
  return [
    all,
    ...stack.revisions.map((entry) => ({
      value: entry.revision,
      label: entry.kind === 'working' ? 'Uncommitted changes' : `${entry.short} ${entry.title}`,
      range: { from: entry.revision, to: entry.revision },
    })),
  ]
}

/** The hunks of git's patch, without the file header above them. */
export function hunksOf(patch: string): string {
  const at = patch.startsWith('@@') ? 0 : patch.indexOf('\n@@')
  return at < 0 ? '' : patch.slice(at === 0 ? 0 : at + 1)
}

const quoteOf = (text: string) => text.slice(0, QUOTE_MAX)
const sideLine = (row: DiffRow, side: 'old' | 'new') => (side === 'old' ? row.oldLine : row.newLine)

export function anchorFor(
  path: string,
  at: DiffAnchor,
  rows: readonly DiffRow[],
  range: RoamReviewRange
): RoamReviewAnchor | undefined {
  const side = at.side === 'left' ? 'old' : 'new'
  const row = rows.find((each) => sideLine(each, side) === at.line)
  if (!row) return undefined
  return { path, side, line: at.line, endLine: at.line, quote: [quoteOf(row.text)], range }
}

const matches = (row: DiffRow | undefined, text: string | undefined) =>
  row !== undefined && (text === undefined || quoteOf(row.text) === text)

/**
 * The diff line a comment sits under: its own number while that line still reads the same, else
 * wherever its lines now stand together. Undefined when they are gone, which makes it outdated.
 */
export function placeOf(
  anchor: RoamReviewAnchor,
  rows: readonly DiffRow[]
): DiffAnchor | undefined {
  const onSide = rows.filter((row) => sideLine(row, anchor.side) !== undefined)
  const last = anchor.quote.at(-1)
  let found = onSide.find(
    (row) => sideLine(row, anchor.side) === anchor.endLine && matches(row, last)
  )
  if (!found && last !== undefined) {
    const start = onSide.findIndex((_, index) =>
      anchor.quote.every((text, offset) => matches(onSide[index + offset], text))
    )
    if (start >= 0) found = onSide[start + anchor.quote.length - 1]
  }
  if (!found) return undefined
  // A context line carries its comments on the new side, where its number is a button.
  return found.kind === 'delete'
    ? { side: 'left', line: found.oldLine! }
    : { side: 'right', line: found.newLine! }
}

export function linesLabel(anchor: RoamReviewAnchor): string {
  const side = anchor.side === 'old' ? 'Old line' : 'Line'
  return anchor.line === anchor.endLine
    ? `${side} ${anchor.line}`
    : `${side}s ${anchor.line} to ${anchor.endLine}`
}

/** Runs at most `max` reads at once, the rest in turn, so opening many files does not flood Roam. */
export function createReadQueue(max: number): <T>(read: () => Promise<T>) => Promise<T> {
  let running = 0
  const waiting: (() => void)[] = []
  return async (read) => {
    if (running >= max) await new Promise<void>((resolve) => waiting.push(resolve))
    else running += 1
    try {
      return await read()
    } finally {
      const next = waiting.shift()
      if (next) next()
      else running -= 1
    }
  }
}
