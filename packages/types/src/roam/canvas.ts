/** Shared boards, as the bridge's `canvas.*` operations carry them (plugins roam-bridge/ops/canvas.ts). */

export type BoardColor = 'ink' | 'gray' | 'red' | 'orange' | 'yellow' | 'green' | 'blue' | 'violet'
export type BoardStroke = 'thin' | 'medium' | 'thick'
export type BoardFill = 'none' | 'tint' | 'solid'

export type BoardPoint = Readonly<{ x: number; y: number }>
export type BoardRect = Readonly<{ x: number; y: number; w: number; h: number }>
export type BoardStyle = Readonly<{ color: BoardColor; stroke: BoardStroke; fill: BoardFill }>

/** Points and line ends are fractions of the item's box, from 0 to 1. */
export type BoardBody =
  | Readonly<{ kind: 'pencil'; points: readonly number[] }>
  | Readonly<{ kind: 'rect' }>
  | Readonly<{ kind: 'ellipse' }>
  | Readonly<{
      kind: 'line'
      x1: number
      y1: number
      x2: number
      y2: number
      arrow: 'none' | 'end' | 'both'
    }>
  | Readonly<{ kind: 'text'; text: string; size: number }>

export type RoamCaller =
  | Readonly<{ kind: 'person'; person: string }>
  | Readonly<{ kind: 'agent'; session: string }>
  | Readonly<{ kind: 'server' }>

export type BoardNewItem = BoardRect &
  Readonly<{ id: string; rotation: number; style: BoardStyle; body: BoardBody }>
export type BoardItem = BoardNewItem & Readonly<{ z: number; author: RoamCaller }>

/** Only the fields named change. */
export type BoardItemChange = Readonly<
  { item: string } & Partial<{
    x: number
    y: number
    w: number
    h: number
    rotation: number
    color: BoardColor
    stroke: BoardStroke
    fill: BoardFill
    text: string
  }>
>

export type BoardPlacement = BoardRect & Readonly<{ item: string; rotation: number }>

/** What a person draws or drags, shown to the others as it happens and never stored. */
export type BoardSketch =
  | Readonly<{ kind: 'stroke'; item: string; style: BoardStyle; points: readonly number[] }>
  | Readonly<{ kind: 'shape'; item: BoardNewItem }>
  | Readonly<{ kind: 'end'; item: string }>
  | Readonly<{ kind: 'cancel'; item: string }>
  | Readonly<{ kind: 'transform'; placements: readonly BoardPlacement[] }>

export type BoardMotion = ((Readonly<{ kind: 'cursor' }> & BoardPoint) | BoardSketch) &
  Readonly<{ who: RoamCaller }>

/** One open view of a board. An agent's `name` is empty. */
export type BoardViewer = Readonly<{
  tab: string
  by: RoamCaller
  name: string
  viewport: BoardRect
  cursor: BoardPoint | null
  since: number
}>

export type BoardEvent =
  /** `reset` starts the board over; `more` says that another part of the same change follows. */
  | Readonly<{
      kind: 'items'
      reset?: true
      put: readonly BoardItem[]
      gone: readonly string[]
      more: boolean
    }>
  | Readonly<{ kind: 'here'; here: readonly BoardViewer[] }>
  | Readonly<{ kind: 'motion'; motion: BoardMotion }>
  /** `live` is false while Roam is away: what is shown is the last known board. */
  | Readonly<{ kind: 'access'; live: boolean; draw: boolean; clear: boolean }>

export type BoardRow = Readonly<{ board: string; name: string; from: string | null }>

type Board = { workspace: string; board: string }

export interface RoamCanvasOps {
  'canvas.watchBoards': { mode: 'watch'; input: { workspace: string }; event: readonly BoardRow[] }
  'canvas.watchBoard': { mode: 'watch'; input: Board & { tab: string }; event: BoardEvent }
  'canvas.create': {
    mode: 'call'
    input: { workspace: string; name: string }
    output: { board: string }
  }
  'canvas.look': {
    mode: 'call'
    input: Board & { tab: string; viewport: BoardRect; cursor: BoardPoint | null }
    output: null
  }
  'canvas.point': { mode: 'call'; input: Board & { at: BoardPoint }; output: null }
  'canvas.sketch': { mode: 'call'; input: Board & { sketch: BoardSketch }; output: null }
  /** Each answers the ids it applied. */
  'canvas.add': {
    mode: 'call'
    input: Board & { items: readonly BoardNewItem[] }
    output: readonly string[]
  }
  'canvas.change': {
    mode: 'call'
    input: Board & { changes: readonly BoardItemChange[] }
    output: readonly string[]
  }
  'canvas.erase': {
    mode: 'call'
    input: Board & { items: readonly string[] }
    output: readonly string[]
  }
  'canvas.restore': {
    mode: 'call'
    input: Board & { items: readonly string[] }
    output: readonly string[]
  }
  'canvas.clear': { mode: 'call'; input: Board; output: null }
  /** Starts an agent run: refused unless the person's own account pays. */
  'canvas.send': {
    mode: 'call'
    input: Board & { region: BoardRect; note?: string; requestId: string }
    output: null
  }
}
