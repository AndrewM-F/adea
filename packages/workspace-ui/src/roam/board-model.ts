/** The parts of a shared board that need no view: what is on it, the person's own undo, and shapes. */
import type {
  BoardBody,
  BoardColor,
  BoardEvent,
  BoardItem,
  BoardItemChange,
  BoardNewItem,
  BoardPoint,
  BoardRect,
  BoardSketch,
  BoardStroke,
  BoardStyle,
  RoamCaller,
} from '@adea-ai/types/roam/canvas'

export type BoardTool = 'select' | 'pencil' | 'rect' | 'ellipse' | 'line' | 'text' | 'eraser'

/** Roam's own limits (`pi.canvas.board` version 1). */
export const STROKE_POINTS_MAX = 2000
export const ITEMS_PER_CALL = 500
export const TEXT_MAX = 2000
const REACH = 1_000_000

export const STROKE_WIDTH: Record<BoardStroke, number> = { thin: 2, medium: 4, thick: 8 }
const UNDO_MAX = 100

/** The items after an event, lowest first. The same array when nothing on the board changed. */
export function boardItems(
  before: readonly BoardItem[],
  event: Extract<BoardEvent, { kind: 'items' }>
): readonly BoardItem[] {
  if (!event.reset && event.put.length === 0 && event.gone.length === 0) return before
  const items = new Map(event.reset ? [] : before.map((item) => [item.id, item]))
  for (const id of event.gone) items.delete(id)
  for (const item of event.put) items.set(item.id, item)
  return [...items.values()].toSorted((a, b) => a.z - b.z)
}

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value))
const reach = (value: number) => clamp(value, -REACH, REACH)

export function boxOf(from: BoardPoint, to: BoardPoint): BoardRect {
  const x = reach(Math.min(from.x, to.x))
  const y = reach(Math.min(from.y, to.y))
  return {
    x,
    y,
    w: Math.abs(reach(to.x) - reach(from.x)),
    h: Math.abs(reach(to.y) - reach(from.y)),
  }
}

/** A drawn stroke as items: one, or several when it has more points than an item holds. */
export function strokeItems(
  points: readonly BoardPoint[],
  style: BoardStyle,
  newId: () => string
): BoardNewItem[] {
  const items: BoardNewItem[] = []
  for (let at = 0; at < points.length - 1; at += STROKE_POINTS_MAX - 1) {
    const part = points.slice(at, at + STROKE_POINTS_MAX)
    const xs = part.map((point) => reach(point.x))
    const ys = part.map((point) => reach(point.y))
    const x = Math.min(...xs)
    const y = Math.min(...ys)
    const w = Math.max(...xs) - x
    const h = Math.max(...ys) - y
    const unit = (value: number, start: number, size: number) =>
      size === 0 ? 0 : clamp((value - start) / size, 0, 1)
    items.push({
      id: newId(),
      x,
      y,
      w,
      h,
      rotation: 0,
      style: { ...style, fill: 'none' },
      body: {
        kind: 'pencil',
        points: xs.flatMap((px, index) => [unit(px, x, w), unit(ys[index]!, y, h)]),
      },
    })
  }
  return items
}

/** A dragged rectangle, ellipse or arrow; nothing for a drag too short to see. */
export function shapeItem(
  kind: 'rect' | 'ellipse' | 'line',
  from: BoardPoint,
  to: BoardPoint,
  style: BoardStyle,
  id: string
): BoardNewItem | undefined {
  const box = boxOf(from, to)
  if (Math.max(box.w, box.h) < 3) return undefined
  const body: BoardBody =
    kind === 'line'
      ? {
          kind,
          x1: from.x <= to.x ? 0 : 1,
          y1: from.y <= to.y ? 0 : 1,
          x2: from.x <= to.x ? 1 : 0,
          y2: from.y <= to.y ? 1 : 0,
          arrow: 'end',
        }
      : { kind }
  return {
    id,
    ...box,
    rotation: 0,
    style: kind === 'line' ? { ...style, fill: 'none' } : style,
    body,
  }
}

const TEXT_SIZE = 20
export const TEXT_LINE = 1.3

/** Text as lines: Roam wraps at the box, SVG does not, so both views break it by the same rule. */
export function textLines(text: string, size: number, width: number): string[] {
  const perLine = Math.max(1, Math.floor(width / (size * 0.55)))
  return text.split('\n').flatMap((paragraph) => {
    const lines: string[] = []
    let line = ''
    for (const word of paragraph.split(' ')) {
      const next = line === '' ? word : `${line} ${word}`
      if (next.length <= perLine) {
        line = next
        continue
      }
      if (line !== '') lines.push(line)
      line = word
      while (line.length > perLine) {
        lines.push(line.slice(0, perLine))
        line = line.slice(perLine)
      }
    }
    lines.push(line)
    return lines
  })
}

export function textItem(
  at: BoardPoint,
  text: string,
  style: BoardStyle,
  id: string
): BoardNewItem {
  const longest = Math.max(...text.split('\n').map((line) => line.length))
  const w = clamp(Math.ceil((longest + 1) * TEXT_SIZE * 0.55), 40, 480)
  const h = textLines(text, TEXT_SIZE, w).length * TEXT_SIZE * TEXT_LINE
  return {
    id,
    x: reach(at.x),
    y: reach(at.y),
    w,
    h,
    rotation: 0,
    style: { ...style, fill: 'none' },
    body: { kind: 'text', text, size: TEXT_SIZE },
  }
}

/** A point turned back by the item's rotation, so its box can be read as upright. */
function upright(item: BoardNewItem, point: BoardPoint): BoardPoint {
  if (item.rotation === 0) return point
  const cx = item.x + item.w / 2
  const cy = item.y + item.h / 2
  const cos = Math.cos(-item.rotation)
  const sin = Math.sin(-item.rotation)
  const dx = point.x - cx
  const dy = point.y - cy
  return { x: cx + dx * cos - dy * sin, y: cy + dx * sin + dy * cos }
}

function segmentDistance(p: BoardPoint, a: BoardPoint, b: BoardPoint): number {
  const dx = b.x - a.x
  const dy = b.y - a.y
  const length = dx * dx + dy * dy
  const t = length === 0 ? 0 : clamp(((p.x - a.x) * dx + (p.y - a.y) * dy) / length, 0, 1)
  return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy)
}

/** The topmost item under a point, within `slack` board units. */
export function itemAt(
  items: readonly BoardItem[],
  at: BoardPoint,
  slack: number
): BoardItem | undefined {
  return items.findLast((item) => {
    const p = upright(item, at)
    const near = slack + STROKE_WIDTH[item.style.stroke] / 2
    if (
      p.x < item.x - near ||
      p.y < item.y - near ||
      p.x > item.x + item.w + near ||
      p.y > item.y + item.h + near
    )
      return false
    const { body } = item
    const on = (x: number, y: number) => ({ x: item.x + x * item.w, y: item.y + y * item.h })
    if (body.kind === 'line')
      return segmentDistance(p, on(body.x1, body.y1), on(body.x2, body.y2)) <= near
    if (body.kind !== 'pencil') return true
    for (let index = 0; index + 3 < body.points.length; index += 2) {
      const [x1, y1, x2, y2] = body.points.slice(index, index + 4) as [
        number,
        number,
        number,
        number,
      ]
      if (segmentDistance(p, on(x1, y1), on(x2, y2)) <= near) return true
    }
    return false
  })
}

/** What an item is, in words: the board for someone who cannot see it. */
export function describeItem(item: BoardNewItem): string {
  const { body, style } = item
  const color = style.color === 'ink' ? '' : `${style.color} `
  const words = {
    pencil: `${color}drawing`,
    rect: `${color}rectangle`,
    ellipse: `${color}ellipse`,
    line: `${color}${body.kind === 'line' && body.arrow !== 'none' ? 'arrow' : 'line'}`,
    text: body.kind === 'text' ? body.text : '',
  }[body.kind]
  return words.charAt(0).toUpperCase() + words.slice(1)
}

/** Everything on the board and a margin, for "Fit". */
export function boundsOf(items: readonly BoardNewItem[]): BoardRect | undefined {
  if (items.length === 0) return undefined
  const x = Math.min(...items.map((item) => item.x))
  const y = Math.min(...items.map((item) => item.y))
  const right = Math.max(...items.map((item) => item.x + item.w))
  const bottom = Math.max(...items.map((item) => item.y + item.h))
  return { x: x - 40, y: y - 40, w: right - x + 80, h: bottom - y + 80 }
}

export type BoardCall =
  | Readonly<{ kind: 'erase' | 'restore'; items: readonly string[] }>
  | Readonly<{ kind: 'change'; changes: readonly BoardItemChange[] }>

type Entry =
  | Readonly<{ kind: 'add' | 'erase'; items: readonly string[] }>
  | Readonly<{
      kind: 'change'
      before: readonly BoardItemChange[]
      after: readonly BoardItemChange[]
    }>

const fieldOf = (item: BoardItem, field: string): unknown => {
  if (field === 'text') return item.body.kind === 'text' ? item.body.text : undefined
  if (field === 'color' || field === 'stroke' || field === 'fill') return item.style[field]
  return item[field as 'x' | 'y' | 'w' | 'h' | 'rotation']
}

/** The fields a change is about, as the board has them now: what undoing it writes back. */
export function changeBefore(
  items: readonly BoardItem[],
  changes: readonly BoardItemChange[]
): BoardItemChange[] {
  return changes.flatMap((change) => {
    const item = items.find(({ id }) => id === change.item)
    if (!item) return []
    const before: Record<string, unknown> = { item: change.item }
    for (const field of Object.keys(change))
      if (field !== 'item') before[field] = fieldOf(item, field)
    return [before as BoardItemChange]
  })
}

/**
 * One person's own edits, to undo and redo. Nobody undoes another person's work: an add is undone
 * by erasing it and an erase by restoring it, which Roam refuses for an item someone put back
 * meanwhile, and a change only writes back the fields that still hold what this person wrote.
 */
export class BoardHistory {
  #done: Entry[] = []
  #undone: Entry[] = []

  get canUndo(): boolean {
    return this.#done.length > 0
  }
  get canRedo(): boolean {
    return this.#undone.length > 0
  }
  did(entry: Entry): void {
    this.#done = [...this.#done, entry].slice(-UNDO_MAX)
    this.#undone = []
  }
  forget(): void {
    this.#done = []
    this.#undone = []
  }
  undo(items: readonly BoardItem[]): BoardCall | undefined {
    const entry = this.#done.pop()
    if (!entry) return undefined
    this.#undone.push(entry)
    if (entry.kind === 'change')
      return { kind: 'change', changes: stillMine(items, entry.after, entry.before) }
    return { kind: entry.kind === 'add' ? 'erase' : 'restore', items: entry.items }
  }
  redo(items: readonly BoardItem[]): BoardCall | undefined {
    const entry = this.#undone.pop()
    if (!entry) return undefined
    this.#done.push(entry)
    if (entry.kind === 'change')
      return { kind: 'change', changes: stillMine(items, entry.before, entry.after) }
    return { kind: entry.kind === 'add' ? 'restore' : 'erase', items: entry.items }
  }
}

function stillMine(
  items: readonly BoardItem[],
  wrote: readonly BoardItemChange[],
  back: readonly BoardItemChange[]
): BoardItemChange[] {
  return back.flatMap((change) => {
    const item = items.find(({ id }) => id === change.item)
    const mine = wrote.find((one) => one.item === change.item) as
      | Record<string, unknown>
      | undefined
    if (!item || !mine) return []
    const kept: Record<string, unknown> = { item: change.item }
    for (const [field, value] of Object.entries(change))
      if (field !== 'item' && fieldOf(item, field) === mine[field]) kept[field] = value
    return Object.keys(kept).length > 1 ? [kept as BoardItemChange] : []
  })
}

/** Someone else's stroke or shape while it is drawn, before its item exists. */
export type LiveSketch = Readonly<{
  item: string
  who: RoamCaller
  color: BoardColor
  stroke: BoardStroke
  points?: readonly number[]
  shape?: BoardNewItem
}>

/** What others are drawing after one more sketch of theirs. */
export function liveSketches(
  before: readonly LiveSketch[],
  sketch: BoardSketch,
  who: RoamCaller
): readonly LiveSketch[] {
  if (sketch.kind === 'transform') return before
  if (sketch.kind === 'end' || sketch.kind === 'cancel')
    return before.filter((one) => one.item !== sketch.item)
  if (sketch.kind === 'shape') {
    const { item } = sketch
    const next = {
      item: item.id,
      who,
      color: item.style.color,
      stroke: item.style.stroke,
      shape: item,
    }
    return [...before.filter((one) => one.item !== item.id), next]
  }
  const had = before.find((one) => one.item === sketch.item)
  const points = [...(had?.points ?? []), ...sketch.points].slice(-2 * STROKE_POINTS_MAX)
  const { color, stroke } = sketch.style
  return [
    ...before.filter((one) => one.item !== sketch.item),
    { item: sketch.item, who, color, stroke, points },
  ]
}

export const sameCaller = (a: RoamCaller, b: RoamCaller): boolean =>
  a.kind === b.kind &&
  (a.kind !== 'person' || a.person === (b as { person?: string }).person) &&
  (a.kind !== 'agent' || a.session === (b as { session?: string }).session)
